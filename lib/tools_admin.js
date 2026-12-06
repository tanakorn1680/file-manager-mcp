'use strict';
// Repository-admin tools the connector lacked: delete_branch, set_repo_private, merge_branch, rename_repo.
// Own file, nothing existing is touched. tools_git.js loads it in try/catch, so a problem here cannot take the server down.

const { GhError, assertRepo, cleanPath } = require('./gh');

const MAX_OUT = 100000;
const text = s => ({ content: [{ type: 'text', text: String(s).length > MAX_OUT ? String(s).slice(0, MAX_OUT) + '\n…[output cut]' : String(s) }] });
const S = d => ({ type: 'string', description: d });
const ACCOUNT = S('GitHub account name (see list_accounts). Optional; the first account is used when omitted.');
const enc = encodeURIComponent;
const encPath = p => String(p).split('/').map(enc).join('/');
const PROTECTED = new Set(['agents-data']);   // holds agents.enc: the AI agents' encrypted API keys

const deleteBranch = {
  name: 'delete_branch',
  description: 'Delete one or more branches (like git push origin --delete). Never deletes the default branch or "agents-data" (the AI agent store). ' +
    'Each deleted branch is reported with its last commit sha, so create_branch from=<sha> brings it back. dry_run=true only checks.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: S('Repository as "owner/name".'),
      branch: S('Branch to delete.'),
      branches: { type: 'array', items: { type: 'string' }, description: 'Several branches (max 20) in one call, instead of or together with branch.' },
      dry_run: { type: 'boolean', description: 'true: only show what would be deleted (default false).' },
      account: ACCOUNT,
    },
    required: ['repo'],
  },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  run: async (c, a) => {
    const repo = assertRepo(a.repo);
    const given = [...(Array.isArray(a.branches) ? a.branches : []), ...(a.branch ? [a.branch] : [])];
    const names = [...new Set(given.map(x => cleanPath(x, 'branch')).filter(Boolean))];
    if (!names.length) throw new GhError('branch (or branches) is required', 400);
    if (names.length > 20) throw new GhError('at most 20 branches per call', 400);
    const def = await c.defaultBranch(repo);
    const rows = [];
    let ok = 0;
    for (const b of names) {
      if (b === def) { rows.push(`skipped ${b}: it is the default branch`); continue; }
      if (PROTECTED.has(b)) { rows.push(`skipped ${b}: it holds the AI agents' encrypted keys; delete it on GitHub yourself if you really want it gone`); continue; }
      let sha;
      try {
        sha = (await c.request(`/repos/${repo}/git/ref/heads/${encPath(b)}`, { noEtag: true })).object.sha;
      } catch (e) {
        if (e && e.status === 404) { rows.push(`not found: ${b}`); continue; }
        throw e;
      }
      if (a.dry_run) { rows.push(`would delete ${b} (${sha.slice(0, 7)})`); ok++; continue; }
      try {
        await c.request(`/repos/${repo}/git/refs/heads/${encPath(b)}`, { method: 'DELETE' });
        rows.push(`deleted ${b} (was ${sha.slice(0, 7)}; restore with create_branch branch=${b} from=${sha})`);
        ok++;
      } catch (e) {
        if (!(e instanceof GhError)) throw e;
        rows.push(`failed ${b}: ${e.message}`);
      }
    }
    if (!ok) throw new GhError(`${repo}: nothing deleted\n${rows.join('\n')}`, 400);
    return text(`${a.dry_run ? 'Dry run, nothing deleted.\n' : ''}${repo}\n${rows.join('\n')}`);
  },
};

const setRepoPrivate = {
  name: 'set_repo_private',
  description: 'Make a repository private. Only private (this tool never makes a repository public). Needs admin rights on the repository: ' +
    'classic token "repo" scope, or a fine-grained token with Administration = Read and write. ' +
    'Making a public repository private removes its stars and watchers and detaches public forks, so check that is fine first.',
  inputSchema: {
    type: 'object',
    properties: { repo: S('Repository as "owner/name".'), account: ACCOUNT },
    required: ['repo'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (c, a) => {
    const repo = assertRepo(a.repo);
    const before = await c.request(`/repos/${repo}`, { noEtag: true });
    if (before.private) return text(`${repo} is already private. Nothing changed.`);
    try {
      await c.request(`/repos/${repo}`, { method: 'PATCH', body: { private: true } });
    } catch (e) {
      if (e instanceof GhError && [403, 404, 422].includes(e.status)) {
        throw new GhError(`${e.message}. Making ${repo} private needs admin rights on it: use a classic token with the "repo" scope, or a fine-grained token with Administration = Read and write (and use the account that owns the repository).`, e.status);
      }
      throw e;
    }
    const after = await c.request(`/repos/${repo}`, { noEtag: true });
    if (!after.private) throw new GhError(`GitHub accepted the request but ${repo} still shows as public; check it on GitHub (Settings > General > Danger Zone).`, 409);
    return text(`${repo} is now private.\nhttps://github.com/${repo}`);
  },
};

const mergeBranch = {
  name: 'merge_branch',
  description: 'Merge branch head into base on the server (like git checkout base && git merge head && git push); base defaults to the default branch. ' +
    'Reports "nothing to merge" when base already contains head, and stops with the conflict message if the two cannot be merged automatically. ' +
    'dry_run=true only shows how far apart they are. Adds one commit on base; never a force push.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: S('Repository as "owner/name".'),
      head: S('Branch (or commit sha) to merge in.'),
      base: S('Branch to merge into. Default: the repository default branch.'),
      message: S('Merge commit message. Optional.'),
      dry_run: { type: 'boolean', description: 'true: only compare, merge nothing (default false).' },
      account: ACCOUNT,
    },
    required: ['repo', 'head'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  run: async (c, a) => {
    const repo = assertRepo(a.repo);
    const head = cleanPath(a.head, 'head');
    if (!head) throw new GhError('head is required', 400);
    const base = a.base ? cleanPath(a.base, 'base') : await c.defaultBranch(repo);
    if (head === base) throw new GhError('head and base are the same branch', 400);
    const cmp = await c.request(`/repos/${repo}/compare/${encPath(base)}...${encPath(head)}`, { noEtag: true });
    const summary = `${head} is ${cmp.ahead_by} commit(s) ahead of and ${cmp.behind_by} behind ${base}`;
    if (!cmp.ahead_by) return text(`Nothing to merge: ${base} already contains ${head} (${summary}).`);
    if (a.dry_run) return text(`Dry run, nothing merged: ${summary}. A merge would add ${cmp.ahead_by} commit(s) to ${base}.`);
    let r;
    try {
      r = await c.request(`/repos/${repo}/merges`, { method: 'POST', body: { base, head, ...(a.message ? { commit_message: String(a.message) } : {}) } });
    } catch (e) {
      if (e instanceof GhError && e.status === 409) throw new GhError(`Merge conflict: ${head} cannot be merged into ${base} automatically (${e.message}). Resolve it by editing the files, then merge again.`, 409);
      throw e;
    }
    if (!r) return text(`Nothing to merge: ${base} already contains ${head}.`);
    return text(`Merged ${head} into ${repo}@${base} (${summary}).\nhttps://github.com/${repo}/commit/${r.sha}`);
  },
};

const renameRepo = {
  name: 'rename_repo',
  description: 'Rename a repository (the owner stays the same). Needs admin rights on it: classic token "repo" scope, or a fine-grained token with Administration = Read and write. ' +
    'GitHub redirects the old name, but anything that stores "owner/old-name" (the Vercel Git link, AGENTS_STORE, clones, bookmarks) should be updated afterwards. ' +
    'If the repository is the one this connector is deployed from or keeps the AI agents in, confirm=true is required. dry_run=true only checks.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: S('Repository as "owner/name".'),
      new_name: S('New repository name only (no owner): letters, digits, ".", "_", "-"; max 100 characters.'),
      dry_run: { type: 'boolean', description: 'true: only check, rename nothing (default false).' },
      confirm: { type: 'boolean', description: 'true: allow renaming the repository this connector is deployed from or stores agents in.' },
      account: ACCOUNT,
    },
    required: ['repo', 'new_name'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  run: async (c, a) => {
    const repo = assertRepo(a.repo);
    const newName = String(a.new_name == null ? '' : a.new_name).trim();
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(newName) || newName === '.' || newName === '..' || /\.git$/i.test(newName)) {
      throw new GhError('new_name must be 1-100 characters from letters, digits, ".", "_", "-" (no owner, no spaces, not ".", ".." or ending in .git)', 400);
    }
    const slash = repo.indexOf('/');
    const owner = repo.slice(0, slash);
    const oldName = repo.slice(slash + 1);
    if (newName === oldName) return text(`${repo} already has that name. Nothing changed.`);
    const target = `${owner}/${newName}`;
    if (newName.toLowerCase() !== oldName.toLowerCase()) {
      let taken = false;
      try { await c.request(`/repos/${target}`, { noEtag: true }); taken = true; } catch (e) { if (!(e && e.status === 404)) throw e; }
      if (taken) throw new GhError(`${target} already exists; choose another name`, 409);
    }
    const inUse = [process.env.AGENTS_STORE, process.env.VERCEL_GIT_REPO_OWNER && process.env.VERCEL_GIT_REPO_SLUG ? `${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}` : '']
      .filter(Boolean).some(x => String(x).toLowerCase() === repo.toLowerCase());
    const warn = inUse ? `\nNote: ${repo} is the repository this connector is deployed from or stores agents.enc in. After renaming, update AGENTS_STORE (if set) in Vercel and check the Vercel Git link, then redeploy.` : '';
    if (a.dry_run) return text(`Dry run, nothing renamed: ${repo} -> ${target} is possible.${warn}`);
    if (inUse && !a.confirm) throw new GhError(`${repo} is the repository this connector is deployed from or stores agents.enc in. Renaming it can break the deployment and the agent store until AGENTS_STORE and the Vercel Git link are updated. Call again with confirm=true if you want that.`, 409);
    try {
      await c.request(`/repos/${repo}`, { method: 'PATCH', body: { name: newName } });
    } catch (e) {
      if (e instanceof GhError && [403, 404, 422].includes(e.status)) {
        throw new GhError(`${e.message}. Renaming ${repo} needs admin rights on it: use a classic token with the "repo" scope, or a fine-grained token with Administration = Read and write (and use the account that owns the repository).`, e.status);
      }
      throw e;
    }
    const after = await c.request(`/repos/${target}`, { noEtag: true });
    return text(`Renamed ${repo} -> ${after.full_name || target}.\nhttps://github.com/${after.full_name || target}\nGitHub redirects the old name; update clones and links when convenient.${warn}`);
  },
};

// transfer_repo: own file lib/tools_transfer.js, loaded in try/catch so a problem there only removes that one tool
let transfer = { TOOLS: [] };
try { transfer = require('./tools_transfer'); } catch (e) { console.error('[tools_transfer]', e && e.message); }

module.exports = { TOOLS: [deleteBranch, setRepoPrivate, mergeBranch, renameRepo, ...transfer.TOOLS] };
