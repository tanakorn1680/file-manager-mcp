'use strict';
// Build-side tools (own file; lib/tools_ext.js loads it, and does without it if it cannot be loaded):
//   list_artifacts: what the Actions runs saved (id, name, size, run, expiry).
//   archive:        list / read / search the files inside a run artifact, a release asset or a .zip/.tar.gz in the repo, without downloading it into the chat.
//   run_workflow:   start a workflow by hand (workflow_dispatch); without a workflow name it lists them.
//   rerun_run:      run a finished run again (by default only its failed jobs).

const { GhError, assertRepo, cleanPath } = require('./gh');
const { globMatcher } = require('./tools_more');
const { openArchive } = require('./archive');

const MAX_OUT = 100000;
const text = s => ({ content: [{ type: 'text', text: String(s).length > MAX_OUT ? String(s).slice(0, MAX_OUT) + '\n…[output cut]' : String(s) }] });
const kb = n => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B');
const S = d => ({ type: 'string', description: d });
const I = d => ({ type: 'integer', description: d });
const B = d => ({ type: 'boolean', description: d });
const REPO = { repo: S('Repository as "owner/name".') };
const BRANCH = { branch: S('Branch name. Optional; the repository default branch is used when omitted.') };
const ACCOUNT = { account: S('GitHub account name (see list_accounts). Optional; the first account is used when omitted.') };
const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const WR = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const tool = (name, description, props, required, annotations, run) => ({
  name, description, inputSchema: { type: 'object', properties: { ...props, ...ACCOUNT }, required }, annotations, run,
});
const clamp = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : d; };
const cut = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const enc = encodeURIComponent;
const when = s => String(s || '').replace('T', ' ').slice(0, 16);
const BIN_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|zip|gz|tgz|7z|rar|tar|jar|aar|apk|so|a|o|obj|dll|exe|bin|dat|pb|ttf|otf|woff2?|mp3|ogg|wav|mp4|webm|pdf|class|dex|keystore|jks|vp6|big|idx)$/i;
const ARCHIVE_EXT = /\.(zip|tar|tgz|tar\.gz|gz)$/i;

const ARCHIVE_MAX_BYTES = 100 * 1048576;   // a bigger download is refused (the function has 30 s and limited memory)
const ENTRY_MAX = 32 * 1048576;            // one file read out of an archive
const DL_TIMEOUT = 20000;
const BUDGET_MS = 26000;                   // the whole call must end before the 30 s limit
const ID_RE = /^\d{1,20}$/;

// ── matching and printing (same output shape as search_code) ──
function compile(q, a) {
  if (typeof q !== 'string' || !q) throw new GhError('every query must be a non-empty string', 400);
  if (q.length > 300) throw new GhError('query is too long (max 300 characters)', 400);
  try { return new RegExp(a.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), a.case_sensitive ? '' : 'i'); } catch (e) { throw new GhError('bad regular expression: ' + e.message, 400); }
}

function render(results, head, o) {
  const out = [head];
  if (!results.length) return out;
  if (o.filesOnly) { for (const r of results) out.push(`${r.path} (${r.found.length})`); return out; }
  const total = results.reduce((n, r) => n + r.found.length, 0);
  let shown = 0;
  for (const r of results) {
    if (shown >= o.maxRes) break;
    const take = r.found.slice(0, o.maxRes - shown);
    shown += take.length;
    const hit = new Set(take);
    const ranges = [];
    for (const i of take) {
      const lo = Math.max(0, i - o.ctx), hi = Math.min(r.lines.length - 1, i + o.ctx);
      const last = ranges[ranges.length - 1];
      if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi); else ranges.push([lo, hi]);
    }
    ranges.forEach(([lo, hi], k) => {
      if (o.ctx && (k > 0 || out.length > 1)) out.push('--');
      for (let i = lo; i <= hi; i++) out.push(`${r.path}${hit.has(i) ? ':' : '-'}${i + 1}${hit.has(i) ? ': ' : '- '}${cut(r.lines[i], 240)}`);
    });
  }
  if (total > shown) out.push(`… ${total - shown} more match(es) not shown (max_results ${o.maxRes}); narrow with path/glob or a more specific query.`);
  return out;
}

/** A folder listing rolled up by depth so it fits `limit` lines (the same idea as list_files). files: [{ rel, size }] */
function rollup(files, limit, maxDepth) {
  const draw = d => {
    const lines = [], seen = new Map();
    for (const f of files) {
      const parts = f.rel.split('/');
      if (!d || parts.length <= d) { lines.push(`${f.rel} (${kb(f.size)})`); continue; }
      const key = parts.slice(0, d).join('/');
      let g = seen.get(key);
      if (!g) { g = { n: 0, size: 0, i: lines.length }; seen.set(key, g); lines.push(''); }
      g.n++; g.size += f.size; lines[g.i] = `${key}/ (${g.n} files, ${kb(g.size)})`;
    }
    return lines;
  };
  let depth = maxDepth ? clamp(maxDepth, 1, 50, 0) : 0, lines = draw(depth), auto = false;
  if (!depth && lines.length > limit) {
    auto = true;
    depth = 1; lines = draw(1);
    for (let d = 2; d <= 20; d++) { const l = draw(d); if (l.length > limit) break; depth = d; lines = l; }
  }
  return { depth, auto, lines };
}

// ── artifacts ──
async function fetchArtifacts(c, repo, o, per) {
  if (o.run_id !== undefined && o.run_id !== null && o.run_id !== '' && !ID_RE.test(String(o.run_id))) throw new GhError('run_id must be a number (see list_runs)', 400);
  const q = `per_page=${per}` + (o.name ? `&name=${enc(o.name)}` : '');
  const hasRun = o.run_id !== undefined && o.run_id !== null && o.run_id !== '';
  const r = await c.request(hasRun ? `/repos/${repo}/actions/runs/${o.run_id}/artifacts?${q}` : `/repos/${repo}/actions/artifacts?${q}`);
  const list = (r && r.artifacts ? r.artifacts : []).slice().sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at));
  return { total: r ? r.total_count : 0, list };
}

const artLine = x => {
  const wr = x.workflow_run || {};
  return `id:${x.id}  ${x.name}  ${kb(x.size_in_bytes || 0)}  ${x.expired ? 'EXPIRED  ' : ''}run:${wr.id || '?'} ${wr.head_branch || ''} ${String(wr.head_sha || '').slice(0, 7)}  ${when(x.created_at)}` +
    (x.expired ? '' : `  expires ${String(x.expires_at || '').slice(0, 10)}`);
};

const listArtifacts = tool('list_artifacts',
  'List the artifacts that GitHub Actions runs saved (newest first): id, name, size, run, branch and expiry. Filter by run_id or name. Open one with archive (artifact_id, or artifact_name for the newest with that name).',
  {
    ...REPO, run_id: S('Only the artifacts of this run (id from list_runs).'), name: S('Only artifacts with exactly this name.'),
    limit: I('Default 20, max 100.'), include_expired: B('Also list expired artifacts (default false; they can no longer be downloaded).'),
  }, ['repo'], RO,
  async (c, a) => {
    const repo = assertRepo(a.repo);
    const n = clamp(a.limit, 1, 100, 20);
    const r = await fetchArtifacts(c, repo, { run_id: a.run_id, name: a.name }, a.include_expired ? n : Math.min(100, n * 3));
    const rows = (a.include_expired ? r.list : r.list.filter(x => !x.expired)).slice(0, n);
    if (!rows.length) return text(r.list.length ? 'Every matching artifact has expired.' : 'No artifacts found.');
    return text(`${rows.length} artifact(s) (${r.total} in total)\n` + rows.map(artLine).join('\n') + '\nOpen one with archive (artifact_id=… or artifact_name=…): action list, read or search.');
  });

async function resolveArtifact(c, repo, a) {
  let art;
  if (a.artifact_id !== undefined && a.artifact_id !== null && a.artifact_id !== '') {
    const id = String(a.artifact_id);
    if (!ID_RE.test(id)) throw new GhError('artifact_id must be a number (see list_artifacts)', 400);
    art = await c.request(`/repos/${repo}/actions/artifacts/${id}`);
  } else {
    const { list } = await fetchArtifacts(c, repo, { run_id: a.run_id, name: a.artifact_name }, 100);
    const live = list.filter(x => !x.expired);
    if (!live.length) throw new GhError(list.length ? 'every matching artifact has expired' : `no artifact found${a.artifact_name ? ` named "${a.artifact_name}"` : ''}${a.run_id ? ` in run ${a.run_id}` : ''} (see list_artifacts)`, 404);
    if (!a.artifact_name && live.length > 1) throw new GhError(`run ${a.run_id} has ${live.length} artifacts; pass artifact_name: ${live.map(x => x.name).join(', ')}`, 400);
    art = live[0];                                   // newest first
  }
  if (art.expired) throw new GhError(`artifact "${art.name}" (id ${art.id}) has expired and can no longer be downloaded; run the workflow again (run_workflow / rerun_run)`, 410);
  return art;
}

async function resolveAsset(c, repo, a) {
  const tag = String(a.release_tag);
  const rel = await c.request(tag === 'latest' ? `/repos/${repo}/releases/latest` : `/repos/${repo}/releases/tags/${enc(tag)}`);
  const assets = rel.assets || [];
  if (!assets.length) throw new GhError(`release ${rel.tag_name} has no assets`, 404);
  let asset;
  if (a.asset) {
    asset = assets.find(x => x.name === a.asset);
    if (!asset) {
      const like = assets.filter(x => x.name.toLowerCase().includes(String(a.asset).toLowerCase()));
      if (like.length === 1) asset = like[0];
      else throw new GhError(`no asset "${a.asset}" in release ${rel.tag_name}; it has: ${assets.map(x => x.name).join(', ')}`, 404);
    }
  } else if (assets.length === 1) asset = assets[0];
  else throw new GhError(`release ${rel.tag_name} has ${assets.length} assets; pass asset: ${assets.map(x => `${x.name} (${kb(x.size)})`).join(', ')}`, 400);
  return { rel, asset };
}

/** Finds the archive named by the source arguments, downloads it (cached while the instance is warm) and opens it. */
async function loadArchive(c, repo, a) {
  const hasArt = (a.artifact_id !== undefined && a.artifact_id !== null && a.artifact_id !== '') || !!a.artifact_name || (a.run_id !== undefined && a.run_id !== null && a.run_id !== '');
  const kinds = [hasArt && 'artifact', a.release_tag && 'release', a.repo_file && 'file'].filter(Boolean);
  if (kinds.length !== 1) throw new GhError('name exactly one source: artifact_id, or artifact_name (+ run_id) | release_tag (+ asset) | repo_file (a .zip/.tar.gz in the repository)', 400);
  let label, size, dl;
  if (kinds[0] === 'artifact') {
    const art = await resolveArtifact(c, repo, a);
    label = `artifact "${art.name}" (id ${art.id}${art.workflow_run && art.workflow_run.id ? ', run ' + art.workflow_run.id : ''})`;
    size = art.size_in_bytes || 0;
    dl = { path: `/repos/${repo}/actions/artifacts/${art.id}/zip`, accept: 'application/vnd.github+json', cacheKey: `art:${repo}:${art.id}`, name: art.name + '.zip' };
  } else if (kinds[0] === 'release') {
    const { rel, asset } = await resolveAsset(c, repo, a);
    label = `release ${rel.tag_name} › ${asset.name}`;
    size = asset.size || 0;
    dl = { path: `/repos/${repo}/releases/assets/${asset.id}`, accept: 'application/octet-stream', cacheKey: `asset:${repo}:${asset.id}`, name: asset.name };
  } else {
    const p = cleanPath(a.repo_file, 'repo_file');
    const t = await c.treeFiles(repo, a.branch);
    const f = t.files.find(x => x.path === p);
    if (!f) throw new GhError(`${p} is not in ${repo}@${t.branch}`, 404);
    label = `${p} (${repo}@${t.branch})`;
    size = f.size;
    dl = { path: `/repos/${repo}/git/blobs/${f.sha}`, accept: 'application/vnd.github.raw+json', cacheKey: `blob:${repo}:${f.sha}`, name: p.slice(p.lastIndexOf('/') + 1) };
  }
  if (size > ARCHIVE_MAX_BYTES) throw new GhError(`${label} is ${kb(size)}, over the ${kb(ARCHIVE_MAX_BYTES)} this tool opens in one call; use the usual way (download it on your side)`, 413);
  const buf = await c.download(dl.path, { accept: dl.accept, maxBytes: ARCHIVE_MAX_BYTES, timeoutMs: DL_TIMEOUT, cacheKey: dl.cacheKey });
  let arc = openArchive(buf, dl.name);
  if (a.inner) {
    const e = findEntry(arc, a.inner);
    arc = openArchive(readEntry(arc, e, ARCHIVE_MAX_BYTES), e.path);
    label += ` › ${e.path}`;
  }
  return { label, arc, size: buf.length };
}

function readEntry(arc, e, max) {
  try {
    return arc.read(e, max);
  } catch (err) {
    if (err instanceof GhError) throw err;
    throw new GhError(`cannot unpack ${e.path}: ${err && err.message}`, 400);
  }
}

/** An entry by its path; a unique ending ("main.c" for "src/main.c") or file name is accepted too. */
function findEntry(arc, want) {
  const w = cleanPath(want, 'file');
  const exact = arc.entries.find(x => x.path === w);
  if (exact) return exact;
  const tail = arc.entries.filter(x => x.path.endsWith('/' + w));
  if (tail.length === 1) return tail[0];
  const base = w.slice(w.lastIndexOf('/') + 1).toLowerCase();
  const same = arc.entries.filter(x => x.path.slice(x.path.lastIndexOf('/') + 1).toLowerCase() === base);
  if (!tail.length && same.length === 1) return same[0];
  const cands = (tail.length ? tail : same).slice(0, 8);
  throw new GhError(`"${w}" is not in the archive` + (cands.length ? `; did you mean: ${cands.map(x => x.path).join(', ')}` : ' (use action list to see the files)'), 404);
}

/** One file of an archive as text: the numbered line range, or a character window. */
function showEntry(arc, e, a, budget) {
  const buf = readEntry(arc, e, ENTRY_MAX);
  if (buf.subarray(0, 8000).includes(0)) return `${e.path} is a binary file (${kb(buf.length)}); it cannot be shown as text.`;
  const all = buf.toString('utf8');
  if (a.start_line !== undefined || a.end_line !== undefined) {
    const lines = all.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const s = clamp(a.start_line, 1, Math.max(lines.length, 1), 1);
    const en = clamp(a.end_line, s, Math.max(lines.length, s), Math.min(s + 199, lines.length));
    const num = a.numbered !== false;
    let body = lines.slice(s - 1, en).map((l, i) => (num ? `${s + i}\t${l}` : l)).join('\n');
    let last = en;
    if (body.length > budget) { const at = body.lastIndexOf('\n', budget); body = body.slice(0, at > 0 ? at : budget); last = s + body.split('\n').length - 1; }
    return `[${e.path} lines ${s}-${Math.max(last, s)} of ${lines.length}]\n${body}` + (last < lines.length ? `\n[more: call again with start_line=${last + 1}]` : '');
  }
  const off = Math.max(parseInt(a.offset, 10) || 0, 0);
  const part = all.slice(off, off + budget);
  const end = off + part.length;
  return part + (end < all.length ? `\n\n[showing characters ${off}-${end} of ${all.length}; call again with offset=${end} for the rest]` : '');
}

const archive = tool('archive',
  'Look inside an archive on GitHub without downloading it into the chat: a build artifact of an Actions run (e.g. the lifted source of a run), a release asset, or a .zip/.tar.gz inside the repository. ' +
  'Name one source: artifact_id (from list_artifacts) or artifact_name (newest one with that name, optionally of run_id) | release_tag (+ asset) | repo_file. ' +
  'action "list" shows the files (rolled up by folder when there are many), "read" returns one or more files (file/files, with start_line/end_line), "search" greps inside it (query/queries, like search_code). ' +
  'inner opens an archive that sits inside the archive. Supports zip (also zip64), tar, tar.gz, gz up to 100 MB; a bigger one is refused.',
  {
    ...REPO, action: S('"list" (default), "read" or "search". Inferred from file(s)/query when omitted.'),
    artifact_id: S('Artifact id (see list_artifacts).'), artifact_name: S('Artifact name: the newest one that has not expired.'), run_id: S('Run id: with artifact_name picks that run\'s artifact; alone works when the run has one artifact.'),
    release_tag: S('Release tag, or "latest".'), asset: S('Asset name (or part of it; optional when the release has one asset).'),
    repo_file: S('Path of a .zip/.tar.gz file in the repository.'), ...BRANCH,
    inner: S('Path of an archive inside the archive, to open that one instead.'),
    path: S('Only files under this folder of the archive.'), glob: S('Only file names matching, comma separated, e.g. "*.c,*.h".'),
    max_depth: I('list: folder depth to show (1 = top level); deeper folders are summed up. Default: the deepest that fits limit.'), limit: I('list: max lines (default 300, max 3000).'),
    file: S('read: path of one file in the archive (a unique ending or file name is enough).'), files: { type: 'array', items: { type: 'string' }, description: 'read: several files in one call (up to 10).' },
    start_line: I('read: first line (1-based).'), end_line: I('read: last line (default start_line + 199).'), numbered: B('read: prefix each line with its number (default true with start_line/end_line).'),
    offset: I('read: character offset to start from.'), max_chars: I('read: max characters (default 60000, max 200000).'),
    query: S('search: text to find (or a JavaScript regular expression when regex is true).'), queries: { type: 'array', items: { type: 'string' }, description: 'search: several texts in one call (at most 8).' },
    regex: B('search: treat query as a regular expression.'), case_sensitive: B('search: default false.'), context: I('search: lines of context (0-5, default 0).'),
    max_results: I('search: max matching lines per query (default 40, max 200).'), files_only: B('search: only list the files that match.'), max_file_kb: I('search: skip files bigger than this (default 400).'),
  }, ['repo'], RO,
  async (c, a) => {
    const t0 = Date.now();
    const repo = assertRepo(a.repo);
    const action = String(a.action || (a.file || (Array.isArray(a.files) && a.files.length) ? 'read' : a.query !== undefined || (Array.isArray(a.queries) && a.queries.length) ? 'search' : 'list')).toLowerCase();
    if (!['list', 'read', 'search'].includes(action)) throw new GhError('action must be list, read or search', 400);
    const { label, arc, size } = await loadArchive(c, repo, a);

    if (action === 'read') {
      const want = Array.isArray(a.files) && a.files.length ? a.files : (a.file ? [a.file] : []);
      if (!want.length) throw new GhError('read needs file or files', 400);
      if (want.length > 10) throw new GhError('at most 10 files per call', 400);
      const max = clamp(a.max_chars, 1000, 200000, 60000), per = Math.floor(max / want.length);
      const parts = want.map(w => {
        try { return (want.length > 1 ? `===== ${w} =====\n` : '') + showEntry(arc, findEntry(arc, w), a, per); } catch (e) { return `===== ${w} =====\nError: ${e.message}`; }
      });
      return text(parts.join('\n\n'));
    }

    const prefix = cleanPath(a.path, 'path'), match = globMatcher(a.glob);
    const inScope = arc.entries.filter(e => (!prefix || e.path === prefix || e.path.startsWith(prefix + '/')) && match(e.path));

    if (action === 'list') {
      const limit = clamp(a.limit, 20, 3000, 300);
      const files = inScope.map(e => ({ rel: (prefix ? e.path.slice(prefix.length + 1) : '') || e.path, size: e.size })).sort((x, y) => (x.rel < y.rel ? -1 : x.rel > y.rel ? 1 : 0));
      const total = files.reduce((n, f) => n + f.size, 0);
      const r = rollup(files, limit, a.max_depth);
      const out = [`${label}: ${files.length} file(s), ${kb(total)} unpacked (${kb(size)} archive)` + (prefix ? ` under ${prefix}/` : '')];
      if (r.depth) out.push(`rolled up to depth ${r.depth}${r.auto ? ' (automatic: the full list is over ' + limit + ' lines; set max_depth, path or glob to look closer)' : ''}`);
      out.push(...r.lines.slice(0, limit));
      if (r.lines.length > limit) out.push(`… ${r.lines.length - limit} more line(s) not shown; use path, glob or a smaller max_depth.`);
      const inner = arc.entries.filter(e => ARCHIVE_EXT.test(e.path));
      if (!a.inner && inner.length && inner.length <= 5) out.push(`Archive(s) inside (open with inner="…"): ${inner.map(e => `${e.path} (${kb(e.size)})`).join(', ')}`);
      return text(out.join('\n'));
    }

    // search
    const qs = Array.isArray(a.queries) && a.queries.length ? a.queries : (a.query !== undefined ? [a.query] : []);
    if (!qs.length) throw new GhError('search needs query, or queries (up to 8)', 400);
    if (qs.length > 8) throw new GhError('at most 8 queries per call', 400);
    const res = qs.map(q => compile(q, a));
    const o = { ctx: clamp(a.context, 0, 5, 0), maxRes: clamp(a.max_results, 1, 200, 40), filesOnly: !!a.files_only };
    const maxKb = clamp(a.max_file_kb, 1, 16000, 400);   // up to 16 MB per file: lifted-C files are 1-7 MB; the time limit below still stops a long scan
    const cand = inScope.filter(e => !BIN_EXT.test(e.path) && e.size <= maxKb * 1024);
    const skipped = inScope.length - cand.length;
    if (!cand.length) return text(`No searchable files under these filters in ${label} (${inScope.length} in scope; ${skipped} skipped as binary or over ${maxKb} KB).`);
    const per = qs.map(() => []);
    let scanned = 0, failed = 0, timedOut = false;
    for (const e of cand.slice().sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))) {
      if (Date.now() - t0 > BUDGET_MS) { timedOut = true; break; }
      let buf;
      try { buf = arc.read(e, maxKb * 1024 + 1); } catch { failed++; continue; }
      scanned++;
      if (buf.subarray(0, 8000).includes(0)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      res.forEach((re, qi) => {
        const found = [];
        for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) found.push(i);
        if (found.length) per[qi].push({ path: e.path, lines, found });
      });
    }
    const out = [];
    per.forEach((list, qi) => {
      const total = list.reduce((n, r) => n + r.found.length, 0);
      const head = `${total} match(es) in ${list.length} file(s) — scanned ${scanned} of ${cand.length} candidate file(s) in ${label}` +
        (skipped ? `, ${skipped} skipped (binary/over ${maxKb} KB)` : '') + (failed ? `, ${failed} could not be unpacked` : '') +
        (timedOut ? ' — STOPPED at the time limit, narrow path or glob' : '');
      if (qs.length > 1) out.push(`## ${qs[qi]}`);
      out.push(...render(list, head, o));
      if (qs.length > 1) out.push('');
    });
    return text(out.join('\n'));
  });

// ── workflows ──
const FAILED = ['failure', 'timed_out', 'cancelled', 'startup_failure'];

const runWorkflow = tool('run_workflow',
  'Start a GitHub Actions workflow by hand (workflow_dispatch) and return the new run. Give workflow (file name such as "build.yml", or its id); leave it out to list the workflows of the repository. ' +
  'The workflow file must have "on: workflow_dispatch". Follow the build with list_runs / get_run_log, then open its artifacts with list_artifacts and archive.',
  {
    ...REPO, workflow: S('Workflow file name (e.g. "build.yml"), path or id. Omit to list the workflows.'), ref: S('Branch or tag to run on. Default: the default branch.'),
    inputs: { type: 'object', description: 'Inputs the workflow declares, as {name: value} (sent as strings, at most 25).', additionalProperties: true },
  }, ['repo'], WR,
  async (c, a) => {
    const repo = assertRepo(a.repo);
    if (!a.workflow) {
      const r = await c.request(`/repos/${repo}/actions/workflows?per_page=100`);
      const list = (r && r.workflows) || [];
      if (!list.length) return text('No workflows in this repository (.github/workflows is empty or Actions is off).');
      return text(`${list.length} workflow(s):\n` + list.map(w => `${w.path.slice(w.path.lastIndexOf('/') + 1)}  "${w.name}"  ${w.state}  id:${w.id}`).join('\n') +
        '\nStart one with run_workflow workflow="<file>" (it needs "on: workflow_dispatch").');
    }
    let wf = String(a.workflow).trim();
    wf = wf.slice(wf.lastIndexOf('/') + 1);
    if (!/^[\w.-]+$/.test(wf)) throw new GhError('workflow must be a file name like "build.yml" or an id', 400);
    const ref = cleanPath(a.ref, 'ref') || await c.defaultBranch(repo);
    const body = { ref };
    if (a.inputs !== undefined) {
      if (!a.inputs || typeof a.inputs !== 'object' || Array.isArray(a.inputs)) throw new GhError('inputs must be an object {name: value}', 400);
      const entries = Object.entries(a.inputs);
      if (entries.length > 25) throw new GhError('a workflow takes at most 25 inputs', 400);
      if (entries.length) body.inputs = Object.fromEntries(entries.map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
    }
    const t0 = Date.now();
    try {
      await c.request(`/repos/${repo}/actions/workflows/${enc(wf)}/dispatches`, { method: 'POST', body });
    } catch (e) {
      if (e instanceof GhError && e.status === 404) throw new GhError(`workflow "${wf}" not found in ${repo}; call run_workflow without workflow to list them`, 404);
      if (e instanceof GhError && e.status === 422) throw new GhError(`${e.message} — the workflow needs "on: workflow_dispatch" (and only the inputs it declares) on ref ${ref}`, 422);
      throw e;
    }
    let run = null;
    for (let i = 0; i < 3 && !run; i++) {
      await sleep(i === 0 ? 3000 : 2500);
      const r = await c.request(`/repos/${repo}/actions/workflows/${enc(wf)}/runs?event=workflow_dispatch&branch=${enc(ref)}&per_page=5`);
      run = ((r && r.workflow_runs) || []).filter(x => Date.parse(x.created_at) >= t0 - 20000).sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at))[0] || null;
    }
    return text(`Started ${wf} on ${repo}@${ref}` + (body.inputs ? ' with inputs ' + JSON.stringify(body.inputs) : '') + '\n' +
      (run ? `Run #${run.run_number} id:${run.id} ${run.status}\n${run.html_url}` : 'The run is not listed yet; look with list_runs in a few seconds.'));
  });

const rerunRun = tool('rerun_run',
  'Run a finished GitHub Actions run again. By default only its failed jobs run again when it failed, and everything when it succeeded; failed_only overrides that. ' +
  'run_id comes from list_runs (omit for the latest run of the branch). It keeps the same run id with a new attempt.',
  {
    ...REPO, run_id: S('Run id from list_runs. Omit for the latest run.'), ...BRANCH, failed_only: B('true: only the failed jobs; false: all jobs. Default: failed jobs when the run failed, else all.'),
    debug: B('Turn on debug logging for this attempt (default false).'),
  }, ['repo'], WR,
  async (c, a) => {
    const repo = assertRepo(a.repo);
    let run;
    if (a.run_id !== undefined && a.run_id !== null && a.run_id !== '') {
      if (!ID_RE.test(String(a.run_id))) throw new GhError('run_id must be a number (see list_runs)', 400);
      run = await c.request(`/repos/${repo}/actions/runs/${a.run_id}`);
    } else {
      const r = await c.request(`/repos/${repo}/actions/runs?per_page=1${a.branch ? '&branch=' + enc(a.branch) : ''}`);
      run = r && r.workflow_runs && r.workflow_runs[0];
      if (!run) throw new GhError('No workflow runs found', 404);
    }
    if (run.status !== 'completed') throw new GhError(`run #${run.run_number} (id ${run.id}) is still ${run.status}; wait until it has finished`, 409);
    const failed = FAILED.includes(run.conclusion);
    const onlyFailed = a.failed_only === undefined ? failed : !!a.failed_only;
    if (onlyFailed && !failed) throw new GhError(`run #${run.run_number} did not fail (${run.conclusion}), so it has no failed jobs; pass failed_only=false to run everything again`, 400);
    await c.request(`/repos/${repo}/actions/runs/${run.id}/${onlyFailed ? 'rerun-failed-jobs' : 'rerun'}`, { method: 'POST', body: { enable_debug_logging: !!a.debug } });
    let now = null;
    try { now = await c.request(`/repos/${repo}/actions/runs/${run.id}`); } catch { /* the status line is optional */ }
    return text(`Running ${onlyFailed ? 'the failed jobs of' : 'all jobs of'} run #${run.run_number} again (id ${run.id})` +
      (now ? `\nattempt ${now.run_attempt}, now ${now.status}` : '') + `\n${run.html_url}`);
  });

module.exports = { TOOLS: [listArtifacts, archive, runWorkflow, rerunRun] };
