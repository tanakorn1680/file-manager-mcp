'use strict';
// Thin GitHub REST client. One instance per token. Everything that changes files goes through the Git Data API so
// a whole batch is ONE commit (and one build), and works for any branch without needing file SHAs.

const API = 'https://api.github.com';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

class GhError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const enc = encodeURIComponent;
const encPath = p => String(p).split('/').map(enc).join('/');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── caches that live as long as the serverless instance stays warm (every key starts with a hash of the token, so accounts never share) ──
// Quota: an unchanged GET answered with 304 does not count against GitHub's rate limit; trees, commits and blobs are addressed by sha, so they never go stale.
const crypto = require('crypto');
const zlib = require('zlib');
const tokenKey = t => crypto.createHash('sha256').update(String(t)).digest('hex').slice(0, 10);
const branchMem = new Map();   // key -> { v, t }   default branch of a repo (10 minutes)
const commitMem = new Map();   // key -> treeSha    a commit's tree never changes
const treeMem = new Map();     // key -> { tree, truncated }   recursive trees (small LRU)
const etagMem = new Map();     // key -> { etag, data }        small GET answers (LRU)
const blobMem = new Map();     // key -> Buffer                file contents by sha (LRU by bytes)
const rateMem = new Map();     // token key -> { remaining, limit, reset }
let blobBytes = 0;
let tarMem = { k: null, buf: null };   // the last unpacked repository archive: { token:repo:commit, tar }  (one entry only, to bound memory)
const TAR_KEEP_BYTES = 64 * 1024 * 1024;
const BLOB_BUDGET = 48 * 1024 * 1024;
const BRANCH_TTL = 10 * 60 * 1000;
function lruGet(m, k) { if (!m.has(k)) return undefined; const v = m.get(k); m.delete(k); m.set(k, v); return v; }
function lruSet(m, k, v, max) { m.delete(k); m.set(k, v); while (m.size > max) m.delete(m.keys().next().value); }
function blobPut(k, buf) {
  if (buf.length > BLOB_BUDGET / 4) return;
  if (blobMem.has(k)) { blobBytes -= blobMem.get(k).length; blobMem.delete(k); }
  blobMem.set(k, buf); blobBytes += buf.length;
  while (blobBytes > BLOB_BUDGET && blobMem.size) { const f = blobMem.keys().next().value; blobBytes -= blobMem.get(f).length; blobMem.delete(f); }
}

function assertRepo(r) {
  const v = typeof r === 'string' ? r.trim() : '';
  if (!REPO_RE.test(v)) throw new GhError('repo must look like "owner/name"', 400);
  return v;
}

/** Normalises a repo-relative path; '' means the repository root. */
function cleanPath(p, what) {
  if (p === undefined || p === null) return '';
  if (typeof p !== 'string') throw new GhError(`${what || 'path'} must be a string`, 400);
  const s = p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (s && s.split('/').some(seg => seg === '' || seg === '.' || seg === '..')) {
    throw new GhError(`invalid ${what || 'path'}: "${p}"`, 400);
  }
  return s;
}

function createClient(token) {
  const tk = tokenKey(token);
  function noteRate(res) {
    const rem = res.headers.get('x-ratelimit-remaining');
    if (rem === null) return;
    const lim = res.headers.get('x-ratelimit-limit'), rst = res.headers.get('x-ratelimit-reset'), prev = rateMem.get(tk) || {};
    rateMem.set(tk, { remaining: +rem, limit: lim !== null ? +lim : prev.limit || 0, reset: rst !== null ? +rst : prev.reset || 0 });
  }

  async function rawRequest(path, o = {}) {
    const res = await fetch(path.startsWith('http') ? path : API + path, {
      method: o.method || 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: o.accept || 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'github-file-manager-mcp',
        ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(o.etag ? { 'If-None-Match': o.etag } : {}),
      },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
    noteRate(res);
    if (res.status === 304 && o.etag) return { notModified: true };
    if (!res.ok) {
      let msg = `GitHub ${res.status}`;
      try {
        const j = await res.json();
        if (j && j.message) msg = j.message + (j.errors ? ' ' + JSON.stringify(j.errors) : '');
      } catch { /* keep default */ }
      if (res.status === 401) msg = `GitHub token is invalid or expired (${msg})`;
      const err = new GhError(msg, res.status);
      err.retryAfter = parseInt(res.headers.get('retry-after'), 10) || 0;
      err.remaining = res.headers.get('x-ratelimit-remaining');
      err.reset = parseInt(res.headers.get('x-ratelimit-reset'), 10) || 0;
      throw err;
    }
    if (o.as === 'buffer') return { buf: Buffer.from(await res.arrayBuffer()) };
    if (o.as === 'text') return res.text();
    if (o.as === 'full') {
      const t = await res.text();
      return { data: t ? JSON.parse(t) : null, headers: res.headers };
    }
    const t = await res.text();
    const data = t ? JSON.parse(t) : null;
    if (o.wantEtag) return { data, etag: t.length < 400000 ? res.headers.get('etag') : null };
    return data;
  }

  /** rawRequest + (GET answers: If-None-Match, a 304 is free) + (retry after a secondary rate limit / 429, and on 502-504 for GET). */
  async function request(path, o = {}) {
    const plainGet = !o.as && (o.method || 'GET') === 'GET' && o.body === undefined && !o.noEtag;
    const ek = plainGet ? `${tk}:${o.accept || ''}:${path}` : null;
    const hit = ek ? lruGet(etagMem, ek) : undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        if (!plainGet) return await rawRequest(path, o);
        const r = await rawRequest(path, { ...o, etag: hit && hit.etag, wantEtag: true });
        if (r && r.notModified) return hit.data;
        if (r.etag) lruSet(etagMem, ek, { etag: r.etag, data: r.data }, 150);
        return r.data;
      } catch (e) {
        if (!(e instanceof GhError) || attempt >= 2) throw e;
        if (e.status === 403 && e.remaining === '0' && !e.retryAfter) {
          throw new GhError(`GitHub API quota used up; it resets at ${e.reset ? new Date(e.reset * 1000).toISOString().slice(11, 16) + ' UTC' : 'the top of the hour'}. ${e.message}`, 403);
        }
        const limited = e.status === 429 || (e.status === 403 && (e.retryAfter || /secondary rate limit|abuse/i.test(e.message)));
        const transient = (e.status === 502 || e.status === 503 || e.status === 504) && (o.method || 'GET') === 'GET';
        if (!limited && !transient) throw e;
        await sleep(Math.min((e.retryAfter || 1) * 1000, 6000) + 300 * attempt);
      }
    }
  }

  async function defaultBranch(repo) {
    const k = `${tk}:${repo}`;
    const c = branchMem.get(k);
    if (c && Date.now() - c.t < BRANCH_TTL) return c.v;
    const r = await request(`/repos/${repo}`);
    branchMem.set(k, { v: r.default_branch, t: Date.now() });
    return r.default_branch;
  }

  async function headOf(repo, branch) {
    let ref;
    try {
      ref = await request(`/repos/${repo}/git/ref/heads/${encPath(branch)}`);
    } catch (e) {
      if (e.status === 404) throw new GhError(`Branch "${branch}" not found in ${repo}`, 404);
      if (e.status === 409) throw new GhError('Repository is empty (no commits yet). Create it with auto_init or add a first file on GitHub.', 409);
      throw e;
    }
    const ck = `${tk}:${repo}:${ref.object.sha}`;
    let treeSha = commitMem.get(ck);
    if (!treeSha) {
      const commit = await request(`/repos/${repo}/git/commits/${ref.object.sha}`);
      treeSha = commit.tree.sha;
      commitMem.set(ck, treeSha);
      if (commitMem.size > 400) commitMem.delete(commitMem.keys().next().value);
    }
    return { commitSha: ref.object.sha, treeSha };
  }

  async function recursiveTree(repo, treeSha) {
    const k = `${tk}:${repo}:${treeSha}`;
    const hit = lruGet(treeMem, k);
    if (hit) return hit;
    const t = await request(`/repos/${repo}/git/trees/${treeSha}?recursive=1`, { noEtag: true });
    const out = { tree: t.tree || [], truncated: !!t.truncated };
    lruSet(treeMem, k, out, 4);
    return out;
  }

  /**
   * Builds a new commit on top of the branch head and moves the branch to it. makeEntries(treeSha) runs against the
   * head that was just read, so a retry after a stale-head rejection recomputes everything against the fresh head.
   */
  async function commitTree(repo, branch, message, makeEntries) {
    const MAX = 4;
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) await sleep(300 * attempt);
      const { commitSha, treeSha } = await headOf(repo, branch);
      const entries = await makeEntries(treeSha);
      if (!entries.length) throw new GhError('Nothing to change', 400);
      try {
        const tree = await request(`/repos/${repo}/git/trees`, { method: 'POST', body: { base_tree: treeSha, tree: entries } });
        const commit = await request(`/repos/${repo}/git/commits`, { method: 'POST', body: { message, tree: tree.sha, parents: [commitSha] } });
        await request(`/repos/${repo}/git/refs/heads/${encPath(branch)}`, { method: 'PATCH', body: { sha: commit.sha } });
        return commit.sha;
      } catch (e) {
        const retryable = /reference cannot be updated|not a fast forward/i.test(e.message || '');
        if (!retryable || attempt >= MAX) throw e;
      }
    }
  }

  // ── account / repos ────────────────────────────────────────────────────
  async function whoami() {
    const { data, headers } = await request('/user', { as: 'full' });
    return { login: data.login, scopes: headers.get('x-oauth-scopes') };
  }

  async function listRepos({ query, limit } = {}) {
    const max = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
    const all = [];
    for (let page = 1; page <= 5; page++) {
      const part = await request(`/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`);
      all.push(...part);
      if (part.length < 100) break;
      if (!query && all.length >= max) break;
    }
    const q = query ? String(query).toLowerCase() : '';
    const rows = q ? all.filter(r => r.full_name.toLowerCase().includes(q) || (r.description || '').toLowerCase().includes(q)) : all;
    return { scanned: all.length, repos: rows.slice(0, max) };
  }

  async function createRepo({ name, description, isPrivate, autoInit }) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(name)) {
      throw new GhError('Invalid repository name. Use letters, numbers, hyphens, underscores or dots.', 400);
    }
    return request('/user/repos', {
      method: 'POST',
      body: { name, description: description || '', private: isPrivate !== false, auto_init: autoInit !== false },
    });
  }

  // ── branches ───────────────────────────────────────────────────────────
  async function listBranches(repo) {
    const def = await defaultBranch(repo);
    const data = await request(`/repos/${repo}/branches?per_page=100`);
    return { default: def, branches: data.map(b => b.name) };
  }

  async function createBranch(repo, branch, from) {
    const name = cleanPath(branch, 'branch');
    if (!name) throw new GhError('branch is required', 400);
    const base = from || (await defaultBranch(repo));
    let sha = base;
    if (!/^[0-9a-f]{40}$/i.test(base)) {
      const ref = await request(`/repos/${repo}/git/ref/heads/${encPath(base)}`);
      sha = ref.object.sha;
    }
    await request(`/repos/${repo}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${name}`, sha } });
    return { branch: name, from: base, sha };
  }

  // ── files ──────────────────────────────────────────────────────────────
  async function listFiles(repo, path, branch, recursive) {
    path = cleanPath(path, 'path');
    branch = branch || (await defaultBranch(repo));
    if (recursive) {
      const { treeSha } = await headOf(repo, branch);
      const { tree, truncated } = await recursiveTree(repo, treeSha);
      const prefix = path ? path + '/' : '';
      const entries = tree
        .filter(e => e.type === 'blob' && (!path || e.path === path || e.path.startsWith(prefix)))
        .map(e => ({ path: e.path, size: e.size }));
      return { branch, recursive: true, truncated, entries };
    }
    const data = await request(`/repos/${repo}/contents${path ? '/' + encPath(path) : ''}?ref=${enc(branch)}`);
    if (!Array.isArray(data)) return { branch, single: { path: data.path, type: data.type, size: data.size } };
    const items = data
      .map(i => ({ name: i.name, path: i.path, type: i.type, size: i.size }))
      .sort((a, b) => (a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name)));
    return { branch, items };
  }

  async function readFile(repo, path, branch) {
    path = cleanPath(path, 'path');
    if (!path) throw new GhError('path is required', 400);
    branch = branch || (await defaultBranch(repo));
    const url = `/repos/${repo}/contents/${encPath(path)}?ref=${enc(branch)}`;
    const meta = await request(url);
    if (Array.isArray(meta)) throw new GhError(`"${path}" is a folder. Use list_files.`, 400);
    if (meta.type !== 'file') throw new GhError(`"${path}" is a ${meta.type}, not a regular file.`, 400);
    let buf;
    if (meta.encoding === 'base64' && typeof meta.content === 'string' && meta.content.length) {
      buf = Buffer.from(meta.content, 'base64');
    } else {
      buf = (await request(url, { accept: 'application/vnd.github.raw+json', as: 'buffer' })).buf;
    }
    return { buf, branch, path };
  }

  async function writeFiles(repo, branch, files, message) {
    if (!Array.isArray(files) || !files.length) throw new GhError('files must be a non-empty array of {path, content}', 400);
    const seen = new Set();
    const items = [];
    for (const f of files) {
      const p = cleanPath(f && f.path, 'path');
      if (!p) throw new GhError('every file needs a path', 400);
      if (typeof f.content !== 'string' && typeof f.base64 !== 'string') throw new GhError(`content (text) or base64 for "${p}" must be a string`, 400);
      if (typeof f.content === 'string' && typeof f.base64 === 'string') throw new GhError(`give content or base64 for "${p}", not both`, 400);
      let b64 = null;
      if (typeof f.base64 === 'string') {
        b64 = f.base64.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
        if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 === 1) throw new GhError(`base64 for "${p}" is empty or not valid base64`, 400);
      }
      if (seen.has(p)) throw new GhError(`duplicate path "${p}"`, 400);
      seen.add(p);
      items.push({ path: p, content: f.content, b64 });
    }
    branch = branch || (await defaultBranch(repo));
    const sha = await commitTree(repo, branch, message || `Update ${items.length} file(s)`, async () => {
      const out = [];
      for (const it of items) {
        if (it.b64) {
          const b = await request(`/repos/${repo}/git/blobs`, { method: 'POST', body: { content: it.b64, encoding: 'base64' } });
          out.push({ path: it.path, mode: '100644', type: 'blob', sha: b.sha });
        } else if (it.content === '') {
          const b = await request(`/repos/${repo}/git/blobs`, { method: 'POST', body: { content: '', encoding: 'utf-8' } });
          out.push({ path: it.path, mode: '100644', type: 'blob', sha: b.sha });
        } else {
          out.push({ path: it.path, mode: '100644', type: 'blob', content: it.content });
        }
      }
      return out;
    });
    return { sha, branch, count: items.length };
  }

  async function deleteFiles(repo, branch, paths, message) {
    if (!Array.isArray(paths) || !paths.length) throw new GhError('paths must be a non-empty array', 400);
    const targets = paths.map(p => {
      const c = cleanPath(p, 'path');
      if (!c) throw new GhError('refusing to delete the repository root', 400);
      return c;
    });
    branch = branch || (await defaultBranch(repo));
    let deleted = 0;
    const sha = await commitTree(repo, branch, message || (targets.length === 1 ? `Delete ${targets[0]}` : `Delete ${targets.length} items`), async treeSha => {
      const { tree, truncated } = await recursiveTree(repo, treeSha);
      if (truncated) throw new GhError('Repository is too large to scan in one go. Delete smaller folders or exact file paths.', 413);
      const hit = new Map();
      const missing = [];
      for (const t of targets) {
        let found = false;
        for (const e of tree) {
          if (e.type === 'blob' && (e.path === t || e.path.startsWith(t + '/'))) {
            hit.set(e.path, e);
            found = true;
          }
        }
        if (!found) missing.push(t);
      }
      if (missing.length) throw new GhError(`Not found (nothing was deleted): ${missing.join(', ')}`, 404);
      deleted = hit.size;
      return [...hit.values()].map(e => ({ path: e.path, mode: e.mode, type: 'blob', sha: null }));
    });
    return { sha, branch, deleted };
  }

  async function moveFile(repo, branch, from, to, message) {
    from = cleanPath(from, 'from');
    to = cleanPath(to, 'to');
    if (!from || !to) throw new GhError('from and to are required', 400);
    if (from === to) throw new GhError('from and to are the same', 400);
    if (to.startsWith(from + '/') || from.startsWith(to + '/')) throw new GhError('one path is inside the other', 400);
    branch = branch || (await defaultBranch(repo));
    let moved = 0;
    const sha = await commitTree(repo, branch, message || `Move ${from} to ${to}`, async treeSha => {
      const { tree, truncated } = await recursiveTree(repo, treeSha);
      if (truncated) throw new GhError('Repository is too large to scan in one go.', 413);
      const src = tree.filter(e => e.type === 'blob' && (e.path === from || e.path.startsWith(from + '/')));
      if (!src.length) throw new GhError(`Not found: ${from}`, 404);
      if (tree.some(e => e.path === to || e.path.startsWith(to + '/'))) throw new GhError(`Destination already exists: ${to}`, 409);
      moved = src.length;
      const out = [];
      for (const e of src) {
        out.push({ path: to + e.path.slice(from.length), mode: e.mode, type: 'blob', sha: e.sha });
        out.push({ path: e.path, mode: e.mode, type: 'blob', sha: null });
      }
      return out;
    });
    return { sha, branch, moved };
  }

  // ── releases ───────────────────────────────────────────────────────────
  async function listReleases(repo, limit) {
    const n = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    return request(`/repos/${repo}/releases?per_page=${n}`);
  }

  async function createRelease(repo, o) {
    if (!o.tag) throw new GhError('tag is required', 400);
    const body = { tag_name: o.tag, name: o.name || o.tag, body: o.body || '', draft: !!o.draft, prerelease: !!o.prerelease };
    if (o.target) body.target_commitish = o.target;
    return request(`/repos/${repo}/releases`, { method: 'POST', body });
  }

  // ── Actions ────────────────────────────────────────────────────────────
  async function listRuns(repo, { branch, status, limit } = {}) {
    const n = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 50);
    let q = `per_page=${n}`;
    if (branch) q += `&branch=${enc(branch)}`;
    if (status) q += `&status=${enc(status)}`;
    const r = await request(`/repos/${repo}/actions/runs?${q}`);
    return r.workflow_runs || [];
  }

  const clean = s => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/gm, '');
  const ERR_RE = /(^e: |\berror\b|\bFAILED\b|FAILURE|Exception|Unresolved reference|cannot find symbol|No such file)/i;

  /** Everything needed to see why a build failed, in one call: run info, failed jobs/steps, error lines, log tail. */
  async function runReport(repo, { runId, branch, tail, failedOnly } = {}) {
    const tailN = Math.min(Math.max(parseInt(tail, 10) || 150, 20), 600);
    let run;
    if (runId) {
      run = await request(`/repos/${repo}/actions/runs/${encodeURIComponent(runId)}`);
    } else {
      const l = await listRuns(repo, { branch, limit: 1 });
      run = l[0];
      if (!run) throw new GhError('No workflow runs found', 404);
    }
    const jr = await request(`/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`);
    const jobs = jr.jobs || [];
    const bad = jobs.filter(j => ['failure', 'timed_out', 'cancelled', 'startup_failure'].includes(j.conclusion));
    const chosen = (failedOnly === false ? jobs : bad).slice(0, 3);

    const out = [];
    out.push(`Run #${run.run_number} (id ${run.id}) — ${run.status}${run.conclusion ? '/' + run.conclusion : ''} — ${run.name} — branch ${run.head_branch} — ${String(run.head_sha).slice(0, 7)} — ${run.event}`);
    out.push(run.html_url);
    out.push('Jobs: ' + (jobs.map(j => `${j.name}: ${j.conclusion || j.status}`).join(' | ') || '(none yet)'));
    if (!chosen.length) {
      out.push(run.status !== 'completed' ? 'Run has not finished and no job has failed yet.' : 'No failed jobs in this run.');
      return out.join('\n');
    }
    for (const j of chosen) {
      out.push('');
      out.push(`### ${j.name} — ${j.conclusion || j.status}`);
      const steps = (j.steps || []).filter(s => s.conclusion === 'failure').map(s => s.name);
      if (steps.length) out.push('Failed step: ' + steps.join(', '));
      let log;
      try {
        log = clean(await request(`/repos/${repo}/actions/jobs/${j.id}/logs`, { as: 'text' }));
      } catch (e) {
        out.push(`(log not available: ${e.message})`);
        continue;
      }
      const lines = log.split(/\r?\n/);
      const errs = [];
      const seenLine = new Set();
      for (const ln of lines) {
        if (/^\s+at\s/.test(ln) || !ERR_RE.test(ln)) continue;
        const t = ln.trim().slice(0, 300);
        if (seenLine.has(t)) continue;
        seenLine.add(t);
        errs.push(t);
        if (errs.length >= 60) break;
      }
      if (errs.length) out.push('--- error lines ---\n' + errs.join('\n'));
      let tailTxt = lines.slice(-tailN).join('\n');
      if (tailTxt.length > 12000) tailTxt = '…' + tailTxt.slice(-12000);
      out.push(`--- last ${tailN} lines ---\n${tailTxt}`);
    }
    return out.join('\n');
  }

  /** Every file of a branch with its size and blob sha, for tools that scan many files (search_code). */
  async function treeFiles(repo, branch) {
    branch = branch || (await defaultBranch(repo));
    const { commitSha, treeSha } = await headOf(repo, branch);
    const { tree, truncated } = await recursiveTree(repo, treeSha);
    return { branch, commitSha, truncated, files: tree.filter(e => e.type === 'blob').map(e => ({ path: e.path, size: e.size || 0, sha: e.sha })) };
  }

  async function blobBuffer(repo, sha) {
    if (!/^[0-9a-f]{40}$/i.test(String(sha))) throw new GhError('invalid blob sha', 400);
    const k = `${tk}:${repo}:${String(sha).toLowerCase()}`;
    const hit = blobMem.get(k);
    if (hit) { blobMem.delete(k); blobMem.set(k, hit); return hit; }
    const buf = (await request(`/repos/${repo}/git/blobs/${sha}`, { accept: 'application/vnd.github.raw+json', as: 'buffer' })).buf;
    blobPut(k, buf);
    return buf;
  }

  /** The whole repository at one commit as a .tar.gz in ONE API call (the download itself is served by codeload, not the REST API). null when it takes too long. */
  async function tarball(repo, commitSha, timeoutMs) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs || 15000);
    try {
      const res = await fetch(`${API}/repos/${repo}/tarball/${commitSha}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'github-file-manager-mcp' },
        signal: ctl.signal,
      });
      noteRate(res);
      if (!res.ok) throw new GhError(`GitHub ${res.status} while downloading the repository archive`, res.status);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (e && e.name === 'AbortError') return null;
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** tarball() + gunzip. The last unpacked archive is kept (key: token + repo + commit; a commit never changes), so a second search on the same commit needs no download and no gunzip.
   *  Null when the download is too slow; gunzip errors (e.g. over maxBytes) are thrown. */
  async function tarballUnpacked(repo, commitSha, timeoutMs, maxBytes) {
    const k = `${tk}:${repo}:${String(commitSha).toLowerCase()}`;
    if (tarMem.k === k && tarMem.buf) return tarMem.buf;
    const gz = await tarball(repo, commitSha, timeoutMs);
    if (!gz) return null;
    const buf = zlib.gunzipSync(gz, { maxOutputLength: maxBytes || 256 * 1048576 });
    tarMem = buf.length <= TAR_KEEP_BYTES ? { k, buf } : { k: null, buf: null };
    return buf;
  }

  /** A file download (run artifact .zip, release asset, blob) as a Buffer. The size is checked before and while reading, so a huge file is refused early; files up to 12 MB are cached under cacheKey. */
  async function download(path, o = {}) {
    const max = o.maxBytes || 100 * 1048576;
    const secs = Math.round((o.timeoutMs || 20000) / 1000);
    const ck = o.cacheKey ? `${tk}:${o.cacheKey}` : null;
    if (ck) {
      const hit = blobMem.get(ck);
      if (hit) { blobMem.delete(ck); blobMem.set(ck, hit); return hit; }
    }
    for (let attempt = 0; ; attempt++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), o.timeoutMs || 20000);
      try {
        const res = await fetch(path.startsWith('http') ? path : API + path, {
          headers: { Authorization: `Bearer ${token}`, Accept: o.accept || 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'github-file-manager-mcp' },
          redirect: 'follow',   // artifacts and release assets answer 302 to a signed URL; fetch drops the token on that other host
          signal: ctl.signal,
        });
        noteRate(res);
        if (!res.ok) {
          let msg = `GitHub ${res.status} while downloading`;
          try { const j = await res.json(); if (j && j.message) msg = j.message; } catch { /* keep default */ }
          if ((res.status === 429 || (res.status >= 502 && res.status <= 504)) && attempt < 2) { await sleep(1000 * (attempt + 1)); continue; }
          throw new GhError(msg, res.status);
        }
        const len = parseInt(res.headers.get('content-length'), 10);
        if (len > max) throw new GhError(`the file is ${(len / 1048576).toFixed(1)} MB, over the ${Math.round(max / 1048576)} MB limit`, 413);
        const chunks = [];
        let n = 0;
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          n += value.length;
          if (n > max) { ctl.abort(); throw new GhError(`the file is over the ${Math.round(max / 1048576)} MB limit`, 413); }
          chunks.push(value);
        }
        const buf = Buffer.concat(chunks, n);
        if (ck) blobPut(ck, buf);
        return buf;
      } catch (e) {
        if (e && e.name === 'AbortError') throw new GhError(`the download took longer than ${secs} s (the file is too big for one call)`, 504);
        throw e;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  return {
    request, download, defaultBranch, whoami, listRepos, createRepo, listBranches, createBranch, listFiles, readFile, writeFiles, deleteFiles, moveFile,
    listReleases, createRelease, listRuns, runReport, treeFiles, blobBuffer, tarball, tarballUnpacked, rate: () => rateMem.get(tk),
  };
}

module.exports = { createClient, GhError, assertRepo, cleanPath };
