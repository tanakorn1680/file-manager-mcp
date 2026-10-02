// GitHub File Manager — Serverless Function (CommonJS)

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

async function getTree(repo, path, branch) {
  const apiPath = path
    ? `/repos/${repo}/contents/${path}?ref=${branch}`
    : `/repos/${repo}/contents?ref=${branch}`;
  const data = await gh(apiPath);
  const items = Array.isArray(data) ? data : [data];
  return items.map(i => ({
    name: i.name,
    path: i.path,
    type: i.type,
    size: i.size,
    sha: i.sha,
  })).sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

async function getFile(repo, path, branch) {
  const data = await gh(`/repos/${repo}/contents/${path}?ref=${branch}`);
  const content = Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8');
  return { content, sha: data.sha, size: data.size };
}

async function getBranches(repo) {
  const data = await gh(`/repos/${repo}/branches?per_page=100`);
  return data.map(b => b.name);
}

// The Git Trees API accepts file `content` directly on each tree entry —
// GitHub creates the underlying blob itself server-side from that content
// and uses its SHA for the entry ("Create a tree" in the GitHub REST API
// docs: "Use either tree.sha or content... GitHub will write this blob out
// and use that SHA for this entry"). That means most uploads never need a
// separate POST /git/blobs per file, which is what used to blow through
// GitHub's secondary rate limit (100 concurrent requests / ~80
// content-creating requests per minute) on batches of 100+ files.
//
// BUT: the tree `content` field is UTF-8 text only — there is no base64
// mode for it. Feeding it decoded bytes from a binary file (image, zip,
// font, compiled asset, etc.) would either throw on invalid UTF-8 or,
// worse, silently corrupt the file by lossily re-encoding it. So each
// file's decoded bytes are checked: if they round-trip through UTF-8
// without loss, it's safe to inline as `content`; otherwise it's treated
// as binary and still goes through the classic POST /git/blobs +
// base64 path — just for that file, not all of them.
function isSafeUtf8Text(buf) {
  // A NUL byte is a strong binary signal and never valid in normal text.
  if (buf.includes(0)) return false;
  // Decoding with the fatal flag throws on any byte sequence that isn't
  // valid UTF-8, which is exactly the "would corrupt on round-trip" case.
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

// Small delay helper for the retry loop below.
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function uploadFiles(repo, branch, files, message) {
  const textEntries = [];
  const binaryFiles = [];
  for (const f of files) {
    const buf = Buffer.from(f.content, 'base64');
    if (isSafeUtf8Text(buf)) {
      textEntries.push({ path: f.path, mode: '100644', type: 'blob', content: buf.toString('utf8') });
    } else {
      binaryFiles.push(f);
    }
  }

  // Binary files still need individual blobs, but real-world uploads are
  // mostly text (code, config, markup) with a minority of binary assets —
  // so this list, and therefore the request count, is usually small. Kept
  // sequential (not Promise.all) so a batch with an unusually high share
  // of binary files still can't burst past GitHub's concurrent-request or
  // per-minute content-creation caps.
  const binaryEntries = [];
  for (const f of binaryFiles) {
    const blob = await gh(`/repos/${repo}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: f.content, encoding: 'base64' }),
    });
    binaryEntries.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
  }

  const treeItems = [...textEntries, ...binaryEntries];

  // Rapid back-to-back batches (a ZIP with 100+ files becomes many
  // sequential 'upload' calls) can hit GitHub's ref-update endpoint faster
  // than its own read-after-write consistency catches up: this batch reads
  // HEAD, but that read can still reflect the *previous* batch's commit as
  // not-yet-visible even though its PATCH already returned success. The
  // resulting commit's parent is then stale, so GitHub's fast-forward-only
  // check rejects the PATCH with "Reference cannot be updated" (422) even
  // though nothing actually conflicted. Retrying with a fresh HEAD read —
  // not a fresh user request — resolves it, since the lag is measured in
  // a few hundred ms. A small backoff on each attempt gives that
  // consistency window time to close instead of hammering the same stale
  // read again immediately.
  const MAX_REF_RETRIES = 4;
  let lastErr;
  for (let attempt = 0; attempt <= MAX_REF_RETRIES; attempt++) {
    if (attempt > 0) await sleep(300 * attempt);
    try {
      const { commitSha, treeSha: baseTreeSha } = await getBranchTree(repo, branch);

      const tree = await gh(`/repos/${repo}/git/trees`, {
        method: 'POST',
        body: JSON.stringify({ base_tree: baseTreeSha, tree: treeItems }),
      });

      const commit = await gh(`/repos/${repo}/git/commits`, {
        method: 'POST',
        body: JSON.stringify({ message: message || 'Upload files', tree: tree.sha, parents: [commitSha] }),
      });

      await gh(`/repos/${repo}/git/refs/heads/${branch}`, {
        method: 'PATCH',
        body: JSON.stringify({ sha: commit.sha }),
      });

      return { commitSha: commit.sha };
    } catch (err) {
      lastErr = err;
      const retryable = /reference cannot be updated/i.test(err.message || '') ||
        /update is not a fast forward/i.test(err.message || '');
      if (!retryable || attempt === MAX_REF_RETRIES) throw err;
      // else: loop again with a fresh HEAD read after the backoff above.
    }
  }
  throw lastErr;
}

// Fetch the current commit + root tree SHA for a branch (shared helper)
async function getBranchTree(repo, branch) {
  const refData = await gh(`/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
  const commitSha = refData.object.sha;
  const commitData = await gh(`/repos/${repo}/git/commits/${commitSha}`);
  return { commitSha, treeSha: commitData.tree.sha };
}

// Recursively list ALL blobs inside a folder path using Contents API (no truncation risk).
async function listFolderContents(repo, branch, folderPath) {
  const blobs = [];
  // Contents API returns array of {name, path, type, sha, size}
  const items = await gh(`/repos/${repo}/contents/${folderPath}?ref=${encodeURIComponent(branch)}`);
  const arr = Array.isArray(items) ? items : [items];

  for (const item of arr) {
    if (item.type === 'file') {
      blobs.push({ path: item.path, sha: item.sha });
    } else if (item.type === 'dir') {
      // Recurse into subdirectory
      const sub = await listFolderContents(repo, branch, item.path);
      blobs.push(...sub);
    }
  }
  return blobs;
}

// Expand folders into their constituent file blobs using Contents API.
async function expandFolders(repo, branch, items) {
  const filePaths = [];

  for (const item of items) {
    const isDir = item.type === 'dir' || item.type === 'tree';

    if (isDir) {
      const blobs = await listFolderContents(repo, branch, item.path);
      filePaths.push(...blobs);
    } else {
      filePaths.push({ path: item.path, sha: item.sha });
    }
  }
  return filePaths;
}

async function deleteFiles(repo, branch, files, message) {
  // Get branch HEAD once
  const { commitSha, treeSha } = await getBranchTree(repo, branch);

  // Expand any folders into their constituent file blobs
  const allFiles = await expandFolders(repo, branch, files);

  if (!allFiles.length) throw new Error('No files found to delete');

  // Build a tree that nulls every blob (deletion)
  const treeItems = allFiles.map(f => ({ path: f.path, mode: '100644', type: 'blob', sha: null }));

  const tree = await gh(`/repos/${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({ base_tree: treeSha, tree: treeItems }),
  });

  const defaultMsg = files.length === 1
    ? `Delete ${files[0].path}`
    : `Delete ${files.length} items`;

  const commit = await gh(`/repos/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({ message: message || defaultMsg, tree: tree.sha, parents: [commitSha] }),
  });

  await gh(`/repos/${repo}/git/refs/heads/${branch}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.sha }),
  });

  return { deleted: allFiles.length };
}

async function renameFile(repo, branch, oldPath, newPath) {
  const old = await gh(`/repos/${repo}/contents/${oldPath}?ref=${branch}`);

  await gh(`/repos/${repo}/contents/${newPath}`, {
    method: 'PUT',
    body: JSON.stringify({
      message: `Rename ${oldPath} to ${newPath}`,
      content: old.content.replace(/\n/g, ''),
      branch,
    }),
  });

  await gh(`/repos/${repo}/contents/${oldPath}`, {
    method: 'DELETE',
    body: JSON.stringify({ message: `Rename ${oldPath} to ${newPath}`, sha: old.sha, branch }),
  });

  return { renamed: true };
}

async function createFile(repo, branch, path, content, message) {
  const b64 = content || Buffer.from('').toString('base64');
  await gh(`/repos/${repo}/contents/${path}`, {
    method: 'PUT',
    body: JSON.stringify({ message: message || `Create ${path}`, content: b64, branch }),
  });
  return { created: true };
}

async function saveFile(repo, branch, path, content, sha, message) {
  await gh(`/repos/${repo}/contents/${path}`, {
    method: 'PUT',
    body: JSON.stringify({ message: message || `Update ${path}`, content, sha, branch }),
  });
  return { saved: true };
}

async function downloadFiles(repo, branch, files) {
  const results = await Promise.all(files.map(async f => {
    const data = await gh(`/repos/${repo}/contents/${f.path}?ref=${branch}`);
    return { path: f.path, content: data.content.replace(/\n/g, '') };
  }));
  return { files: results };
}

async function setVisibility(repo, isPrivate) {
  const data = await gh(`/repos/${repo}`, {
    method: 'PATCH',
    body: JSON.stringify({ private: isPrivate }),
  });
  return { private: data.private, name: data.full_name };
}

async function createRepo(name, description, isPrivate, autoInit) {
  if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) {
    throw new Error('Invalid repository name. Use letters, numbers, hyphens, underscores, or dots.');
  }
  const data = await gh('/user/repos', {
    method: 'POST',
    body: JSON.stringify({
      name: name.trim(),
      description: description ? description.trim() : '',
      private: !!isPrivate,
      auto_init: !!autoInit,
    }),
  });
  return {
    id: data.id,
    name: data.full_name,
    private: data.private,
    description: data.description,
    updatedAt: data.updated_at,
    defaultBranch: data.default_branch,
    htmlUrl: data.html_url,
  };
}

async function deleteRepo(repo) {
  // GitHub DELETE /repos/:owner/:repo returns 204 No Content
  await gh(`/repos/${repo}`, { method: 'DELETE' });
  return { deleted: true };
}

// ── Releases ─────────────────────────────────────────────────────────────
//
// Deliberately separate from uploadFiles() above: releases are NOT part
// of the git tree/commit history, they're binary attachments served from
// GitHub's release-assets storage. That matters here because it's the
// only path that supports files past the ~100MB git-blob ceiling (up to
// 2GB per asset) with a plain, unauthenticated download URL — exactly
// what large game assets loaded at runtime need, and what motivated
// adding this section (see the app.js upload flow below, which uploads
// the asset bytes straight from the browser to GitHub rather than
// through this function).

async function listReleases(repo) {
  const data = await gh(`/repos/${repo}/releases?per_page=50`);
  return data.map(r => ({
    id: r.id,
    tagName: r.tag_name,
    name: r.name,
    body: r.body,
    draft: r.draft,
    prerelease: r.prerelease,
    createdAt: r.created_at,
    publishedAt: r.published_at,
    htmlUrl: r.html_url,
    assets: (r.assets || []).map(a => ({
      id: a.id,
      name: a.name,
      size: a.size,
      downloadCount: a.download_count,
      browserDownloadUrl: a.browser_download_url,
      contentType: a.content_type,
      state: a.state,
    })),
  }));
}

async function createRelease(repo, tagName, name, body, draft, prerelease) {
  const r = await gh(`/repos/${repo}/releases`, {
    method: 'POST',
    body: JSON.stringify({
      tag_name: tagName,
      name: name || tagName,
      body: body || '',
      draft: !!draft,
      prerelease: !!prerelease,
    }),
  });
  return { id: r.id, tagName: r.tag_name, uploadUrl: r.upload_url, htmlUrl: r.html_url };
}

async function deleteRelease(repo, releaseId) {
  await gh(`/repos/${repo}/releases/${releaseId}`, { method: 'DELETE' });
  return { deleted: true };
}

async function deleteReleaseAsset(repo, assetId) {
  await gh(`/repos/${repo}/releases/assets/${assetId}`, { method: 'DELETE' });
  return { deleted: true };
}

// Release asset uploads go through uploads.github.com — a different host
// from api.github.com — and take the raw file as the request body with a
// binary Content-Type, not a JSON envelope. gh() always sends
// 'application/json', so it can't be reused here; this is a separate thin
// wrapper for that one differently-shaped request.
async function uploadReleaseAsset(repo, releaseId, filename, contentBase64, contentType) {
  const token = getToken();
  const buf = Buffer.from(contentBase64, 'base64');
  const url = `https://uploads.github.com/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(filename)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': contentType || 'application/octet-stream',
    },
    body: buf,
  });
  if (!res.ok) {
    let msg = `GitHub API error: ${res.status}`;
    try { const j = await res.json(); msg = j.message || msg; } catch {}
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  const asset = await res.json();
  return { id: asset.id, name: asset.name, size: asset.size, browserDownloadUrl: asset.browser_download_url };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    const action = req.method === 'GET' ? req.query.action : req.body?.action;

    switch (action) {
      case 'repos':
        return res.json({ ok: true, data: await listRepos() });

      case 'tree': {
        const { repo, path = '', branch = 'main' } = req.query;
        return res.json({ ok: true, data: await getTree(repo, path, branch) });
      }

      case 'file': {
        const { repo, path, branch = 'main' } = req.query;
        return res.json({ ok: true, data: await getFile(repo, path, branch) });
      }

      case 'branches': {
        const { repo } = req.query;
        return res.json({ ok: true, data: await getBranches(repo) });
      }

      case 'upload': {
        const { repo, branch, files, message } = req.body;
        return res.json({ ok: true, data: await uploadFiles(repo, branch, files, message) });
      }

      case 'delete': {
        const { repo, branch, files, message } = req.body;
        return res.json({ ok: true, data: await deleteFiles(repo, branch, files, message) });
      }

      case 'rename': {
        const { repo, branch, oldPath, newPath } = req.body;
        return res.json({ ok: true, data: await renameFile(repo, branch, oldPath, newPath) });
      }

      case 'create': {
        const { repo, branch, path, content, message } = req.body;
        return res.json({ ok: true, data: await createFile(repo, branch, path, content, message) });
      }

      case 'save': {
        const { repo, branch, path, content, sha, message } = req.body;
        return res.json({ ok: true, data: await saveFile(repo, branch, path, content, sha, message) });
      }

      case 'download': {
        const { repo, branch, files } = req.body;
        return res.json({ ok: true, data: await downloadFiles(repo, branch, files) });
      }

      case 'setVisibility': {
        const { repo, private: isPrivate } = req.body;
        return res.json({ ok: true, data: await setVisibility(repo, isPrivate) });
      }

      case 'createRepo': {
        const { name, description, private: isPrivate, autoInit } = req.body;
        return res.json({ ok: true, data: await createRepo(name, description, isPrivate, autoInit) });
      }

      case 'deleteRepo': {
        const { repo } = req.body;
        return res.json({ ok: true, data: await deleteRepo(repo) });
      }

      case 'releases': {
        const { repo } = req.query;
        return res.json({ ok: true, data: await listReleases(repo) });
      }

      case 'createRelease': {
        const { repo, tagName, name, body, draft, prerelease } = req.body;
        return res.json({ ok: true, data: await createRelease(repo, tagName, name, body, draft, prerelease) });
      }

      case 'deleteRelease': {
        const { repo, releaseId } = req.body;
        return res.json({ ok: true, data: await deleteRelease(repo, releaseId) });
      }

      case 'deleteReleaseAsset': {
        const { repo, assetId } = req.body;
        return res.json({ ok: true, data: await deleteReleaseAsset(repo, assetId) });
      }

      case 'uploadReleaseAsset': {
        const { repo, releaseId, filename, content, contentType } = req.body;
        return res.json({ ok: true, data: await uploadReleaseAsset(repo, releaseId, filename, content, contentType) });
      }

      default:
        return res.status(400).json({ ok: false, error: 'Unknown action' });
    }
  } catch (err) {
    console.error('[github]', err);
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }
};
