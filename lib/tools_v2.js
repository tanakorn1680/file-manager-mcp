'use strict';
// Tools that cost less GitHub API quota and fewer AI round trips (own file; lib/tools_ext.js loads it, and a tool here replaces the tool of the same name):
//   search_code: as in tools_more.js, but a search over many files downloads the repository ONCE as an archive (1 API call) instead of one call per file,
//                and queries[] runs several searches over the same download. Falls back to tools_more.js (one call per file) when the archive is too big or too slow.
//   repo_brief:  what an AI needs at the start of a task, in one call: CONTEXT.md / AGENTS.md / CLAUDE.md, the top of HANDOFF.txt (or README), the folder layout, the latest builds.
//   withQuota:   appends the GitHub API quota left to a tool result when it is getting low.

const zlib = require('zlib');
const { GhError, assertRepo, cleanPath } = require('./gh');
const { globMatcher, TOOLS: MORE } = require('./tools_more');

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
const tool = (name, description, props, required, run) => ({
  name, description, inputSchema: { type: 'object', properties: { ...props, ...ACCOUNT }, required }, annotations: RO, run,
});
const clamp = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : d; };
const cut = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
const BIN_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|zip|gz|tgz|7z|rar|tar|jar|aar|apk|so|a|o|obj|dll|exe|bin|dat|pb|ttf|otf|woff2?|mp3|ogg|wav|mp4|webm|pdf|class|dex|keystore|jks|vp6|big|idx)$/i;

const TAR_MIN_FILES = 15;                 // fewer candidate files than this: one call per file is cheaper than a whole archive
const TAR_MAX_REPO_BYTES = 80 * 1048576;  // a bigger repository is not downloaded as an archive
const TAR_MAX_UNPACKED = 256 * 1048576;

// ── tar.gz reader (no dependencies): the archive GitHub makes has a pax header per entry for long names, and one top folder "owner-repo-sha/" ──
const cstr = (b, start, len) => {
  const end = b.indexOf(0, start);
  return b.toString('utf8', start, end === -1 || end > start + len ? start + len : end);
};
function parsePax(data) {
  const out = {};
  let p = 0;
  while (p < data.length) {
    const sp = data.indexOf(0x20, p);
    if (sp === -1) break;
    const len = parseInt(data.toString('latin1', p, sp), 10);
    if (!(len > 0)) break;
    const rec = data.toString('utf8', sp + 1, p + len - 1);   // "key=value" (the record ends with a newline)
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    p += len;
  }
  return out;
}
/** Regular files of an (already unpacked) tar as { path (without the top folder), data }. */
function* tarFiles(buf) {
  let off = 0, pax = null, longName = null;
  while (off + 512 <= buf.length) {
    if (buf[off] === 0) break;
    let name = cstr(buf, off, 100);
    const size = parseInt(cstr(buf, off + 124, 12).trim() || '0', 8) || 0;
    const type = String.fromCharCode(buf[off + 156] || 48);
    if (buf.toString('latin1', off + 257, off + 262) === 'ustar') {
      const prefix = cstr(buf, off + 345, 155);
      if (prefix) name = prefix + '/' + name;
    }
    const start = off + 512;
    const data = buf.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
    if (type === 'x') { pax = parsePax(data); continue; }
    if (type === 'g') continue;
    if (type === 'L') { longName = cstr(data, 0, data.length); continue; }
    if (pax && pax.path) name = pax.path;
    if (longName) name = longName;
    pax = null; longName = null;
    if (type !== '0' && type !== '\0') continue;
    const slash = name.indexOf('/');
    yield { path: slash === -1 ? name : name.slice(slash + 1), data };
  }
}

// ── search_code ──
function compile(q, a) {
  if (typeof q !== 'string' || !q) throw new GhError('every query must be a non-empty string', 400);
  if (q.length > 300) throw new GhError('query is too long (max 300 characters)', 400);
  try { return new RegExp(a.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), a.case_sensitive ? '' : 'i'); } catch (e) { throw new GhError('bad regular expression: ' + e.message, 400); }
}

/** The matches of one query as output lines (the same shape tools_more.js prints). */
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

const searchCode = tool('search_code',
  'Search file contents of a branch (like grep) and get only the matching lines with file:line, instead of reading whole files. Literal text by default; regex=true for a regular expression. ' +
  'Pass queries (up to 8) to run several searches in one call. Narrow with path (folder) and glob (e.g. "*.cpp,*.h"). A search over many files downloads the repository once as an archive (1 API call); use it before read_file to find where something is.',
  {
    ...REPO, query: S('Text to find (or a JavaScript regular expression when regex is true).'),
    queries: { type: 'array', items: { type: 'string' }, description: 'Several texts/expressions to find in one call (instead of query, at most 8).' }, ...BRANCH,
    path: S('Only files under this folder (or this one file).'), glob: S('Only file names matching, comma separated, e.g. "*.java,*.cpp" or "src/**/*.c".'),
    regex: B('Treat query as a regular expression (default false = literal text).'), case_sensitive: B('Default false.'),
    context: I('Lines of context around each match (0-5, default 0).'), max_results: I('Max matching lines shown per query (default 40, max 200).'),
    files_only: B('Only list the files that match, with the match count.'),
    max_files: I('Max candidate files to fetch one by one when the archive is not used (default 60, max 600).'), max_file_kb: I('Skip files bigger than this (default 400).'),
  }, ['repo'],
  async (c, a) => {
    const repo = assertRepo(a.repo);
    const qs = Array.isArray(a.queries) && a.queries.length ? a.queries : (a.query !== undefined ? [a.query] : []);
    if (!qs.length) throw new GhError('give query, or queries (up to 8)', 400);
    if (qs.length > 8) throw new GhError('at most 8 queries per call', 400);
    const res = qs.map(q => compile(q, a));
    const o = { ctx: clamp(a.context, 0, 5, 0), maxRes: clamp(a.max_results, 1, 200, 40), filesOnly: !!a.files_only };
    const maxFiles = clamp(a.max_files, 1, 600, 60), maxKb = clamp(a.max_file_kb, 1, 1000, 400);
    const prefix = cleanPath(a.path, 'path'), match = globMatcher(a.glob);
    const t = await c.treeFiles(repo, a.branch);
    const inScope = t.files.filter(f => (!prefix || f.path === prefix || f.path.startsWith(prefix + '/')) && match(f.path));
    const cand = inScope.filter(f => !BIN_EXT.test(f.path) && f.size <= maxKb * 1024);
    const skipped = inScope.length - cand.length;
    if (!cand.length) return text(`No searchable files under these filters on ${t.branch} (${inScope.length} in scope; ${skipped} skipped as binary or over ${maxKb} KB).`);

    const repoBytes = t.files.reduce((n, f) => n + f.size, 0);
    let per = null;            // per query: [{ path, lines, found }]
    let scanned = 0;
    if (cand.length > TAR_MIN_FILES && repoBytes <= TAR_MAX_REPO_BYTES && typeof c.tarballUnpacked === 'function') {
      try {
        const unpacked = await c.tarballUnpacked(repo, t.commitSha, 15000, TAR_MAX_UNPACKED);   // kept for the next search on the same commit
        if (unpacked) {
          const want = new Map(cand.map(f => [f.path, f]));
          per = qs.map(() => []);
          for (const f of tarFiles(unpacked)) {
            if (!want.has(f.path)) continue;
            scanned++;
            if (f.data.subarray(0, 8000).includes(0)) continue;
            const lines = f.data.toString('utf8').split(/\r?\n/);
            if (lines.length && lines[lines.length - 1] === '') lines.pop();
            res.forEach((re, qi) => {
              const found = [];
              for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) found.push(i);
              if (found.length) per[qi].push({ path: f.path, lines, found });
            });
          }
          per.forEach(list => list.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0)));
        }
      } catch (e) {
        per = null;            // too big, too slow or unreadable: the one-call-per-file search below
      }
    }
    if (!per) {
      if (cand.length > maxFiles) {
        return text(`${cand.length} files match the filters (limit ${maxFiles}), too many to fetch one by one. Narrow with path or glob, or raise max_files (max 600).`);
      }
      const old = MORE.find(x => x.name === 'search_code');
      const parts = [];
      for (const q of qs) {
        const r = await old.run(c, { ...a, query: q, queries: undefined });
        parts.push((qs.length > 1 ? `## ${q}\n` : '') + r.content[0].text);
      }
      return text(parts.join('\n\n'));
    }
    const out = [];
    per.forEach((list, qi) => {
      const total = list.reduce((n, r) => n + r.found.length, 0);
      const head = `${total} match(es) in ${list.length} file(s) — scanned ${scanned} of ${cand.length} candidate file(s) on ${t.branch}` +
        (skipped ? `, ${skipped} skipped (binary/over ${maxKb} KB)` : '') + ' (one archive download)' + (t.truncated ? ' — GitHub TRUNCATED the file list, narrow path' : '');
      if (qs.length > 1) out.push(`## ${qs[qi]}`);
      out.push(...render(list, head, o));
      if (qs.length > 1) out.push('');
    });
    return text(out.join('\n'));
  });

// ── repo_brief ──
const BRIEF_FILES = ['CONTEXT.md', 'AGENTS.md', 'CLAUDE.md', 'HANDOFF.txt', 'HANDOFF.md'];

const repoBrief = tool('repo_brief',
  'Start a task with this ONE call instead of reading files one by one: the instruction files that exist (CONTEXT.md, AGENTS.md, CLAUDE.md), the top of HANDOFF.txt/HANDOFF.md (or the README when there is none), ' +
  'the folder layout and the latest builds. Then read more with read_file (start_line/end_line) or search_code.',
  {
    ...REPO, ...BRANCH,
    files: { type: 'array', items: { type: 'string' }, description: 'Files to show instead of the default ones.' },
    lines: I('Lines shown per file (default 40, max 200).'), max_chars: I('Max characters per file (default 6000, max 20000).'),
  }, ['repo'],
  async (c, a) => {
    const repo = assertRepo(a.repo);
    const t = await c.treeFiles(repo, a.branch);
    const byPath = new Map(t.files.map(f => [f.path, f]));
    const nLines = clamp(a.lines, 5, 200, 40), maxc = clamp(a.max_chars, 500, 20000, 6000);
    let names = Array.isArray(a.files) && a.files.length ? a.files.slice(0, 6).map(x => cleanPath(x, 'files')) : BRIEF_FILES.filter(p => byPath.has(p)).slice(0, 4);
    if (!names.length) names = ['README.md', 'readme.md', 'README'].filter(p => byPath.has(p)).slice(0, 1);
    const total = t.files.reduce((n, f) => n + f.size, 0);
    const out = [`${repo}@${t.branch}  head ${String(t.commitSha).slice(0, 7)}  ${t.files.length} files, ${kb(total)}${t.truncated ? '  (GitHub TRUNCATED the file list)' : ''}`];

    const missing = names.filter(p => !byPath.has(p));
    const shown = await Promise.all(names.filter(p => byPath.has(p)).map(async p => {
      try {
        const r = await c.readFile(repo, p, t.branch);
        if (r.buf.includes(0)) return `===== ${p} =====\n(binary file, ${kb(r.buf.length)})`;
        const lines = r.buf.toString('utf8').split(/\r?\n/);
        let body = lines.slice(0, nLines).map(l => cut(l, 600)).join('\n');
        let next = nLines + 1;
        if (body.length > maxc) { body = body.slice(0, maxc) + '…'; next = body.split('\n').length; }   // continue from the line the cut fell in, so no lines are skipped
        const more = lines.length > nLines || body.endsWith('…');
        return `===== ${p} (${lines.length} lines, ${kb(r.buf.length)}) =====\n${body}` + (more ? `\n[… read more: read_file path=${p} start_line=${next}]` : '');
      } catch (e) { return `===== ${p} =====\nError: ${e.message}`; }
    }));
    if (missing.length) out.push(`(not in the repository: ${missing.join(', ')})`);
    if (!names.length) out.push('(no CONTEXT.md / AGENTS.md / HANDOFF / README in this repository)');
    out.push(...shown);

    const dirs = new Map(), rootFiles = [];
    for (const f of t.files) {
      const i = f.path.indexOf('/');
      if (i === -1) { rootFiles.push(f); continue; }
      const k = f.path.slice(0, i);
      const g = dirs.get(k) || { n: 0, size: 0 };
      g.n++; g.size += f.size; dirs.set(k, g);
    }
    const layout = [...dirs.entries()].sort((x, y) => y[1].n - x[1].n).slice(0, 40).map(([k, g]) => `${k}/ (${g.n} files, ${kb(g.size)})`);
    out.push('===== layout =====\n' + [...layout, ...rootFiles.slice(0, 30).map(f => `${f.path} (${kb(f.size)})`)].join('\n') + (rootFiles.length > 30 ? `\n… ${rootFiles.length - 30} more files in the root` : ''));

    try {
      const runs = await c.listRuns(repo, { branch: t.branch, limit: 3 });
      out.push('===== latest builds =====\n' + (runs.length ? runs.map(r => `#${r.run_number} id:${r.id} ${r.status}${r.conclusion ? '/' + r.conclusion : ''} ${r.name} ${String(r.head_sha).slice(0, 7)} ${String(r.created_at).replace('T', ' ').slice(0, 16)} "${cut(String(r.display_title || ''), 70)}"`).join('\n') : 'no workflow runs'));
    } catch (e) {
      out.push('===== latest builds =====\n(not available: ' + e.message + ')');
    }
    return text(out.join('\n\n'));
  });

/** Adds the GitHub API quota left to a tool result once it is getting low (client.rate() is filled from the response headers). */
function withQuota(res, client) {
  try {
    const r = client && client.rate && client.rate();
    if (r && Number.isFinite(r.remaining) && r.remaining < 300 && res && res.content && res.content[0] && typeof res.content[0].text === 'string') {
      res.content[0].text += `\n[GitHub API quota left: ${r.remaining}${r.limit ? '/' + r.limit : ''}${r.reset ? ', resets ' + new Date(r.reset * 1000).toISOString().slice(11, 16) + ' UTC' : ''}]`;
    }
  } catch { /* the footer is optional */ }
  return res;
}

module.exports = { TOOLS: [searchCode, repoBrief], withQuota, tarFiles };
