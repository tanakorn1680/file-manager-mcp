'use strict';
// restore_file: put a file (or folder) back from another branch, tag or commit of the SAME repository, entirely on the server.
// Same effect as:  git checkout <from_ref> -- <path> && git add <path> && git commit && git push
// No file content passes through the AI: the new commit points at the blob that already exists in the repository,
// so the file size does not matter (no ~4 MB request limit, nothing can be cut off).
// Own file, nothing existing is touched. tools_ext.js loads it in try/catch, so a problem here cannot take the server down.

const { GhError, assertRepo, cleanPath } = require('./gh');

const MAX_OUT = 100000;
const text = s => ({ content: [{ type: 'text', text: String(s).length > MAX_OUT ? String(s).slice(0, MAX_OUT) + '\n…[output cut]' : String(s) }] });
const S = d => ({ type: 'string', description: d });
const enc = encodeURIComponent;
const encPath = p => String(p).split('/').map(enc).join('/');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SHA40 = /^[0-9a-f]{40}$/i;
const SHA_SHORT = /^[0-9a-f]{4,39}$/i;
const size = n => (typeof n !== 'number' ? '?' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B');

/** A commit's sha and tree sha. */
async function commitInfo(c, repo, sha) {
  try {
    const cm = await c.request(`/repos/${repo}/git/commits/${sha}`);
    return { sha: cm.sha, tree: cm.tree.sha };
  } catch (e) {
    if (e.status === 404 || e.status === 422) throw new GhError(`commit ${String(sha).slice(0, 12)} not found in ${repo}`, 404);
    throw e;
  }
}

/** from_ref (branch, tag, full or short commit sha) -> { sha, tree } */
async function resolveRef(c, repo, ref) {
  const r = String(ref === undefined || ref === null ? '' : ref).trim();
  if (!r) throw new GhError('from_ref is required (a branch, tag or commit sha)', 400);
  if (SHA40.test(r)) return commitInfo(c, repo, r.toLowerCase());
  for (const kind of ['heads', 'tags']) {
    let o;
    try {
      o = (await c.request(`/repos/${repo}/git/ref/${kind}/${encPath(r)}`)).object;
    } catch (e) {
      if (e.status === 404) continue;
      throw e;
    }
    for (let i = 0; o && o.type === 'tag' && i < 3; i++) o = (await c.request(`/repos/${repo}/git/tags/${o.sha}`)).object;   // annotated tag -> the commit
    if (o && o.type === 'commit') return commitInfo(c, repo, o.sha);
  }
  if (SHA_SHORT.test(r)) {
    try {
      const cm = await c.request(`/repos/${repo}/commits/${r}`);
      return { sha: cm.sha, tree: cm.commit.tree.sha };
    } catch (e) {
      if (e.status !== 404 && e.status !== 422) throw e;
    }
  }
  throw new GhError(`from_ref "${r}" is not a branch, tag or commit of ${repo}`, 404);
}

/**
 * The file or folder at path inside a tree, as Map(relative path -> {mode, sha, size}). A file has the single key ''.
 * null when the path does not exist. Walks the tree one folder at a time, so a big repository is no problem.
 */
async function entriesAt(c, repo, rootTree, path) {
  const segs = path.split('/');
  let sha = rootTree;
  for (let i = 0; i < segs.length; i++) {
    const t = await c.request(`/repos/${repo}/git/trees/${sha}`);
    const e = (t.tree || []).find(x => x.path === segs[i]);
    if (!e) return null;
    if (i < segs.length - 1) {
      if (e.type !== 'tree') return null;
      sha = e.sha;
      continue;
    }
    if (e.type === 'blob') return new Map([['', { mode: e.mode, sha: e.sha, size: e.size }]]);
    if (e.type !== 'tree') throw new GhError(`"${path}" is a ${e.type}; only files and folders can be restored`, 400);
    const sub = await c.request(`/repos/${repo}/git/trees/${e.sha}?recursive=1`, { noEtag: true });
    if (sub.truncated) throw new GhError(`folder "${path}" has too many files for one call; restore smaller folders or single files`, 413);
    const m = new Map();
    for (const x of sub.tree || []) if (x.type === 'blob') m.set(x.path, { mode: x.mode, sha: x.sha, size: x.size });
    return m;
  }
  return null;
}

const restoreFile = {
  name: 'restore_file',
  description: 'Put a file or folder back from another branch, tag or commit of the same repository, on the server: like git checkout <from_ref> -- <path>, commit and push in ONE call. ' +
    'No file content goes through the chat, so the size does not matter (use it to recover a big file that an upload left cut or broken). ' +
    'Find the good version first: list_commits path=<file> and pass that commit sha as from_ref, or name a branch or tag. ' +
    'to_path copies it to another path instead; dry_run=true only shows what would change. Nothing is committed when the file is already identical. ' +
    'Adds one normal commit on branch (default: the default branch); never a force push.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: S('Repository as "owner/name".'),
      path: S('File or folder to restore, e.g. "engine.py".'),
      from_ref: S('Where the good version is: a branch, a tag or a commit sha (full or short).'),
      branch: S('Branch to commit the restored file to. Default: the repository default branch.'),
      to_path: S('Optional: write it to this path instead of the same path.'),
      dry_run: { type: 'boolean', description: 'true: only show what would change, commit nothing (default false).' },
      message: S('Commit message.'),
      account: S('GitHub account name (see list_accounts). Optional; the first account is used when omitted.'),
    },
    required: ['repo', 'path', 'from_ref'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  run: async (c, a) => {
    const repo = assertRepo(a.repo);
    const path = cleanPath(a.path, 'path');
    if (!path) throw new GhError('path is required: a file or a folder (the whole repository cannot be restored with this tool)', 400);
    const dest = a.to_path === undefined || a.to_path === null || a.to_path === '' ? path : cleanPath(a.to_path, 'to_path');
    if (!dest) throw new GhError('to_path must not be the repository root', 400);
    if (dest !== path && (dest.startsWith(path + '/') || path.startsWith(dest + '/'))) throw new GhError('path and to_path must not be inside each other', 400);
    const branch = a.branch ? cleanPath(a.branch, 'branch') : await c.defaultBranch(repo);

    const src = await resolveRef(c, repo, a.from_ref);
    const want = await entriesAt(c, repo, src.tree, path);
    if (!want || !want.size) {
      throw new GhError(`"${path}" does not exist in ${a.from_ref} (${src.sha.slice(0, 7)}). Find the last good commit with list_commits path=${path}, or check the name with list_files.`, 404);
    }

    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) await sleep(300 * attempt);
      let headSha;
      try {
        headSha = (await c.request(`/repos/${repo}/git/ref/heads/${encPath(branch)}`)).object.sha;
      } catch (e) {
        if (e.status === 404) throw new GhError(`Branch "${branch}" not found in ${repo}`, 404);
        throw e;
      }
      const head = await commitInfo(c, repo, headSha);
      const have = await entriesAt(c, repo, head.tree, dest);

      if (have && have.size && have.has('') !== want.has('')) {
        throw new GhError(`"${dest}" is a ${have.has('') ? 'file' : 'folder'} on ${branch} but a ${want.has('') ? 'file' : 'folder'} in ${a.from_ref}; delete it first or choose another to_path`, 409);
      }

      const entries = [];
      const rows = [];
      for (const [rel, w] of want) {
        const h = have && have.get(rel);
        if (h && h.sha === w.sha && h.mode === w.mode) continue;
        const p = rel ? `${dest}/${rel}` : dest;
        entries.push({ path: p, mode: w.mode, type: 'blob', sha: w.sha });
        rows.push(`${h ? 'restore' : 'add'} ${p} (${size(w.size)}) ${h ? h.sha.slice(0, 7) + ' -> ' : ''}${w.sha.slice(0, 7)}`);
      }
      const list = rows.slice(0, 40).join('\n') + (rows.length > 40 ? `\n… and ${rows.length - 40} more` : '');

      if (!entries.length) return text(`No change: ${dest} on ${repo}@${branch} is already identical to ${a.from_ref} (${src.sha.slice(0, 7)}). Nothing was committed.`);
      if (a.dry_run) return text(`Dry run, nothing committed. On ${repo}@${branch} this would change ${entries.length} file(s):\n${list}`);

      try {
        const tree = await c.request(`/repos/${repo}/git/trees`, { method: 'POST', body: { base_tree: head.tree, tree: entries } });
        const message = a.message || `Restore ${dest} from ${a.from_ref} (${src.sha.slice(0, 7)})`;
        const commit = await c.request(`/repos/${repo}/git/commits`, { method: 'POST', body: { message, tree: tree.sha, parents: [headSha] } });
        await c.request(`/repos/${repo}/git/refs/heads/${encPath(branch)}`, { method: 'PATCH', body: { sha: commit.sha } });
        return text(`Restored ${dest} on ${repo}@${branch} from ${a.from_ref} (${src.sha.slice(0, 7)}): ${entries.length} file(s), one commit\n${list}\nhttps://github.com/${repo}/commit/${commit.sha}`);
      } catch (e) {
        const stale = /reference cannot be updated|not a fast forward/i.test((e && e.message) || '');
        if (!stale || attempt >= 4) throw e;   // somebody pushed in between: read the new head and try again
      }
    }
  },
};

// delete_branch, set_repo_private, merge_branch: own file lib/tools_admin.js, loaded in try/catch like this file is loaded by tools_ext.js
let admin = { TOOLS: [] };
try { admin = require('./tools_admin'); } catch (e) { console.error('[tools_admin]', e && e.message); }

module.exports = { TOOLS: [restoreFile, ...admin.TOOLS] };
