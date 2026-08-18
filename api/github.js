// GitHub File Manager — Single Serverless Function
// Routes: /api/github?action=...

const GITHUB_API = 'https://api.github.com';

function getToken() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN not configured');
  return token;
}

async function gh(path, options = {}) {
  const token = getToken();
  const url = path.startsWith('http') ? path : `${GITHUB_API}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });

  if (!res.ok) {
    let msg = `GitHub API error: ${res.status}`;
    try { const j = await res.json(); msg = j.message || msg; } catch {}
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }

  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// GET /api/github?action=repos
async function listRepos() {
  const data = await gh('/user/repos?per_page=100&sort=updated&type=all');
  return data.map(r => ({
    id: r.id,
    name: r.full_name,
    private: r.private,
    description: r.description,
    updatedAt: r.updated_at,
    defaultBranch: r.default_branch,
  }));
}

// GET /api/github?action=tree&repo=owner/repo&path=&branch=main
async function getTree(repo, path = '', branch = 'main') {
  const apiPath = path
    ? `/repos/${repo}/contents/${path}?ref=${branch}`
    : `/repos/${repo}/contents?ref=${branch}`;
  const data = await gh(apiPath);
  const items = Array.isArray(data) ? data : [data];
  return items.map(i => ({
    name: i.name,
    path: i.path,
    type: i.type, // 'file' | 'dir'
    size: i.size,
    sha: i.sha,
  })).sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

// GET /api/github?action=file&repo=owner/repo&path=file.txt&branch=main
async function getFile(repo, path, branch = 'main') {
  const data = await gh(`/repos/${repo}/contents/${path}?ref=${branch}`);
  const content = Buffer.from(data.content, 'base64').toString('utf8');
  return { content, sha: data.sha, size: data.size, encoding: data.encoding };
}

// GET /api/github?action=branches&repo=owner/repo
async function getBranches(repo) {
  const data = await gh(`/repos/${repo}/branches?per_page=100`);
  return data.map(b => b.name);
}

// POST /api/github  body: { action:'upload', repo, branch, files:[{path,content(base64)}], message }
async function uploadFiles(repo, branch, files, message = 'Upload files') {
  // Use Git Trees API for atomic multi-file commit
  // 1. Get current commit SHA
  const refData = await gh(`/repos/${repo}/git/ref/heads/${branch}`);
  const commitSha = refData.object.sha;

  // 2. Get base tree SHA
  const commitData = await gh(`/repos/${repo}/git/commits/${commitSha}`);
  const baseTreeSha = commitData.tree.sha;

  // 3. Create blobs
  const treeItems = await Promise.all(files.map(async f => {
    const blob = await gh(`/repos/${repo}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: f.content, encoding: 'base64' }),
    });
    return { path: f.path, mode: '100644', type: 'blob', sha: blob.sha };
  }));

  // 4. Create tree
  const tree = await gh(`/repos/${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({ base_tree: baseTreeSha, tree: treeItems }),
  });

  // 5. Create commit
  const commit = await gh(`/repos/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({ message, tree: tree.sha, parents: [commitSha] }),
  });

  // 6. Update ref
  await gh(`/repos/${repo}/git/refs/heads/${branch}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.sha }),
  });

  return { commitSha: commit.sha };
}

// POST /api/github  body: { action:'delete', repo, branch, files:[{path,sha}], message }
async function deleteFiles(repo, branch, files, message = 'Delete files') {
  if (files.length === 1) {
    // Single file — use Contents API directly
    const f = files[0];
    await gh(`/repos/${repo}/contents/${f.path}`, {
      method: 'DELETE',
      body: JSON.stringify({ message, sha: f.sha, branch }),
    });
    return { deleted: 1 };
  }

  // Multi-file via Tree API (delete = null sha)
  const refData = await gh(`/repos/${repo}/git/ref/heads/${branch}`);
  const commitSha = refData.object.sha;
  const commitData = await gh(`/repos/${repo}/git/commits/${commitSha}`);
  const baseTreeSha = commitData.tree.sha;

  const treeItems = files.map(f => ({
    path: f.path, mode: '100644', type: 'blob', sha: null,
  }));

  const tree = await gh(`/repos/${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({ base_tree: baseTreeSha, tree: treeItems }),
  });

  const commit = await gh(`/repos/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({ message, tree: tree.sha, parents: [commitSha] }),
  });

  await gh(`/repos/${repo}/git/refs/heads/${branch}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.sha }),
  });

  return { deleted: files.length };
}

// POST /api/github  body: { action:'rename', repo, branch, oldPath, newPath, sha, message }
async function renameFile(repo, branch, oldPath, newPath, sha, message) {
  // Read old file
  const old = await gh(`/repos/${repo}/contents/${oldPath}?ref=${branch}`);

  // Create new file with same content
  await gh(`/repos/${repo}/contents/${newPath}`, {
    method: 'PUT',
    body: JSON.stringify({
      message: message || `Rename ${oldPath} to ${newPath}`,
      content: old.content.replace(/\n/g, ''),
      branch,
    }),
  });

  // Delete old file
  await gh(`/repos/${repo}/contents/${oldPath}`, {
    method: 'DELETE',
    body: JSON.stringify({ message: `Rename ${oldPath} to ${newPath}`, sha: old.sha, branch }),
  });

  return { renamed: true };
}

// POST /api/github  body: { action:'create', repo, branch, path, content(base64 or ''), message }
async function createFile(repo, branch, path, content = '', message) {
  const b64 = content ? content : Buffer.from('').toString('base64');
  await gh(`/repos/${repo}/contents/${path}`, {
    method: 'PUT',
    body: JSON.stringify({
      message: message || `Create ${path}`,
      content: b64,
      branch,
    }),
  });
  return { created: true };
}

// POST /api/github  body: { action:'save', repo, branch, path, content(base64), sha, message }
async function saveFile(repo, branch, path, content, sha, message) {
  await gh(`/repos/${repo}/contents/${path}`, {
    method: 'PUT',
    body: JSON.stringify({
      message: message || `Update ${path}`,
      content,
      sha,
      branch,
    }),
  });
  return { saved: true };
}

// POST /api/github  body: { action:'download', repo, branch, files:[{path}] }
// Returns file contents for client-side ZIP creation
async function downloadFiles(repo, branch, files) {
  const results = await Promise.all(files.map(async f => {
    const data = await gh(`/repos/${repo}/contents/${f.path}?ref=${branch}`);
    return { path: f.path, content: data.content.replace(/\n/g, '') };
  }));
  return { files: results };
}

// ── Main Handler ──────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    const action = req.method === 'GET'
      ? req.query.action
      : (req.body?.action);

    switch (action) {
      // ── GET actions ──
      case 'repos': {
        const data = await listRepos();
        return res.json({ ok: true, data });
      }
      case 'tree': {
        const { repo, path = '', branch = 'main' } = req.query;
        const data = await getTree(repo, path, branch);
        return res.json({ ok: true, data });
      }
      case 'file': {
        const { repo, path, branch = 'main' } = req.query;
        const data = await getFile(repo, path, branch);
        return res.json({ ok: true, data });
      }
      case 'branches': {
        const { repo } = req.query;
        const data = await getBranches(repo);
        return res.json({ ok: true, data });
      }

      // ── POST actions ──
      case 'upload': {
        const { repo, branch, files, message } = req.body;
        const data = await uploadFiles(repo, branch, files, message);
        return res.json({ ok: true, data });
      }
      case 'delete': {
        const { repo, branch, files, message } = req.body;
        const data = await deleteFiles(repo, branch, files, message);
        return res.json({ ok: true, data });
      }
      case 'rename': {
        const { repo, branch, oldPath, newPath, sha, message } = req.body;
        const data = await renameFile(repo, branch, oldPath, newPath, sha, message);
        return res.json({ ok: true, data });
      }
      case 'create': {
        const { repo, branch, path, content, message } = req.body;
        const data = await createFile(repo, branch, path, content, message);
        return res.json({ ok: true, data });
      }
      case 'save': {
        const { repo, branch, path, content, sha, message } = req.body;
        const data = await saveFile(repo, branch, path, content, sha, message);
        return res.json({ ok: true, data });
      }
      case 'download': {
        const { repo, branch, files } = req.body;
        const data = await downloadFiles(repo, branch, files);
        return res.json({ ok: true, data });
      }

      default:
        return res.status(400).json({ ok: false, error: 'Unknown action' });
    }
  } catch (err) {
    console.error('[github]', err);
    const status = err.status || 500;
    return res.status(status).json({ ok: false, error: err.message });
  }
}
