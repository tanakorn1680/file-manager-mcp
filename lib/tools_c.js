'use strict';
// Convenience tools (own file; lib/tools_ext.js loads it, and does without it if it cannot be loaded):
//   read_file:    as before, plus ranges[] (several line ranges of several files in one call) and around (the lines around the places where a text is found).
//   write_files:  as before, plus base64 per file (binary files such as images).
//   list_commits: history of a branch, or of one file/folder.
//   compare:      summary diff between two refs, or the changes of one commit.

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
const WR = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const tool = (name, description, props, required, annotations, run) => ({
  name, description, inputSchema: { type: 'object', properties: { ...props, ...ACCOUNT }, required }, annotations, run,
});
const clamp = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : d; };
const enc = encodeURIComponent;
const encRef = r => String(r).split('/').map(enc).join('/');
const when = s => String(s || '').replace('T', ' ').slice(0, 16);
const clip = (s, n) => (s.length > n ? s.slice(0, n) + `\n[cut at ${n} characters]` : s);
const firstLine = s => String(s || '').split('\n')[0];

function compile(q, a) {
  if (typeof q !== 'string' || !q) throw new GhError('around must be a non-empty string', 400);
  if (q.length > 300) throw new GhError('around is too long (max 300 characters)', 400);
  try { return new RegExp(a.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), a.case_sensitive ? '' : 'i'); } catch (e) { throw new GhError('bad regular expression: ' + e.message, 400); }
}

/** Sorted 0-based hit lines -> merged [lo, hi] windows of ctx lines around them. */
function windows(idx, ctx, n) {
  const out = [];
  for (const i of idx) {
    const lo = Math.max(0, i - ctx), hi = Math.min(n - 1, i + ctx);
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi); else out.push([lo, hi]);
  }
  return out;
}

/** Lines lo..hi (0-based, inclusive) as "N<TAB>text"; a hit line is "N*<TAB>text". */
const numbered = (lines, lo, hi, hits) => lines.slice(lo, hi + 1).map((l, i) => `${lo + i + 1}${hits && hits.has(lo + i) ? '*' : ''}\t${l}`).join('\n');

// ── read_file ──
const baseRead = MORE.find(t => t.name === 'read_file');

const readFile = tool('read_file',
  'Read a text file. Cheapest way to read a part: pass start_line/end_line (lines come back numbered) after finding the place with search_code. ' +
  'Pass paths (up to 10 files) to read several files in one call, or ranges (up to 20 {path, start_line, end_line}) to read several parts of several files in one call. ' +
  'Pass around (text to find, with path or paths) to read just the lines around where it occurs (context lines each side, max_hits places per file; hit lines are marked N*). ' +
  'Large files are returned in pieces: pass offset to continue where the previous call stopped.',
  {
    ...REPO, path: S('File path.'), paths: { type: 'array', items: { type: 'string' }, description: 'Several file paths in one call (instead of path).' }, ...BRANCH,
    start_line: I('First line to return (1-based).'), end_line: I('Last line to return (inclusive; default start_line + 199).'), numbered: B('Prefix each line with its number (default true with start_line/end_line).'),
    ranges: {
      type: 'array', description: 'Several line ranges in one call, at most 20. path is optional when path is given at the top level.',
      items: { type: 'object', properties: { path: S('File path.'), start_line: I('First line (1-based).'), end_line: I('Last line (default start_line + 199).') }, required: ['start_line'] },
    },
    around: S('Text to find (or a JavaScript regular expression when regex is true): returns the lines around each place it occurs in path/paths.'),
    regex: B('around: treat it as a regular expression.'), case_sensitive: B('around: default false.'),
    context: I('around: lines on each side of a hit (0-100, default 15).'), max_hits: I('around: places shown per file (1-20, default 3).'),
    offset: I('Character offset to start from (default 0).'), max_chars: I('Max characters to return (default 60000, max 200000).'),
  }, ['repo'], RO,
  async (c, a, accounts) => {
    const hasRanges = Array.isArray(a.ranges) && a.ranges.length > 0;
    const hasAround = typeof a.around === 'string' && a.around !== '';
    if (!hasRanges && !hasAround) return baseRead.run(c, a, accounts);
    if (hasRanges && hasAround) throw new GhError('use ranges or around, not both', 400);
    const repo = assertRepo(a.repo);
    const max = clamp(a.max_chars, 1000, 200000, 60000);
    const cache = new Map();
    const load = p => {
      const k = cleanPath(p, 'path');
      if (!k) throw new GhError('path is required', 400);
      if (!cache.has(k)) {
        cache.set(k, c.readFile(repo, k, a.branch).then(r => {
          if (r.buf.includes(0)) return { path: r.path, binary: r.buf.length };
          const lines = r.buf.toString('utf8').split(/\r?\n/);
          if (lines.length && lines[lines.length - 1] === '') lines.pop();
          return { path: r.path, lines };
        }));
      }
      return cache.get(k);
    };
    const binary = f => `${f.path} is a binary file (${kb(f.binary)}); it cannot be shown as text.`;

    if (hasRanges) {
      if (a.ranges.length > 20) throw new GhError('at most 20 ranges per call', 400);
      const per = Math.floor(max / a.ranges.length);
      const parts = await Promise.all(a.ranges.map(async (r, i) => {
        const label = `===== ${(r && r.path) || a.path || '?'}${r && r.start_line ? ':' + r.start_line + (r.end_line ? '-' + r.end_line : '') : ''} =====\n`;
        try {
          if (!r || typeof r !== 'object') throw new GhError(`range #${i + 1} must be an object {path, start_line, end_line}`, 400);
          const f = await load(r.path !== undefined ? r.path : a.path);
          if (f.binary) return label + binary(f);
          const n = f.lines.length;
          const s = clamp(r.start_line, 1, Math.max(n, 1), 1);
          const e = clamp(r.end_line, s, Math.max(n, s), Math.min(s + 199, n));
          const more = e < n ? `\n[more: lines ${e + 1}-${n} not shown]` : '';
          return label + clip(`[${f.path} lines ${s}-${Math.max(e, s)} of ${n}]\n` + numbered(f.lines, s - 1, e - 1), per) + more;
        } catch (e) { return label + 'Error: ' + e.message; }
      }));
      return text(parts.join('\n\n'));
    }

    const paths = Array.isArray(a.paths) && a.paths.length ? a.paths : (a.path ? [a.path] : []);
    if (!paths.length) throw new GhError('around needs path or paths', 400);
    if (paths.length > 10) throw new GhError('at most 10 paths per call', 400);
    const re = compile(a.around, a);
    const ctx = clamp(a.context, 0, 100, 15), maxHits = clamp(a.max_hits, 1, 20, 3);
    const per = Math.floor(max / paths.length);
    const parts = await Promise.all(paths.map(async p => {
      try {
        const f = await load(p);
        if (f.binary) return `===== ${p} =====\n${binary(f)}`;
        const found = [];
        for (let i = 0; i < f.lines.length; i++) if (re.test(f.lines[i])) found.push(i);
        if (!found.length) return `===== ${p} =====\nNo match for ${JSON.stringify(a.around)} in ${f.lines.length} lines.`;
        const take = found.slice(0, maxHits), hits = new Set(take);
        const wins = windows(take, ctx, f.lines.length);
        const head = `[${f.path}: ${found.length} match(es)` + (found.length > take.length ? `, first ${take.length} shown (raise max_hits)` : '') + `, ${wins.length} window(s), hit lines marked *]`;
        return `===== ${p} =====\n` + clip(head + '\n' + wins.map(([lo, hi]) => numbered(f.lines, lo, hi, hits)).join('\n--\n'), per);
      } catch (e) { return `===== ${p} =====\nError: ${e.message}`; }
    }));
    return text(parts.join('\n\n'));
  });

// ── write_files (text or base64) ──
const writeFiles = tool('write_files',
  'Create or overwrite one or more files in a single commit (one commit = one build). Give content (plain text) or base64 (any file, e.g. an image or a zip) for each file. ' +
  'Parent folders are created automatically. The whole call is limited to about 4 MB of request data.',
  {
    ...REPO, ...BRANCH, message: S('Commit message.'),
    files: {
      type: 'array', description: 'Files to write.',
      items: { type: 'object', properties: { path: S('File path.'), content: S('Full new file content as plain text.'), base64: S('Instead of content: the file as base64 (for binary files).') }, required: ['path'] },
    },
  }, ['repo', 'files'], WR,
  async (c, a) => {
    const r = await c.writeFiles(assertRepo(a.repo), a.branch, a.files, a.message);
    return text(`Committed ${r.count} file(s) to ${a.repo}@${r.branch}\nhttps://github.com/${a.repo}/commit/${r.sha}`);
  });

// ── history ──
const listCommits = tool('list_commits',
  'List commits (newest first): short sha, date, author and the first line of the message. Narrow with path (a file or folder), author, since / until. Use compare to see what a commit or a range changed.',
  {
    ...REPO, branch: S('Branch, tag or commit SHA to start from. Default: the default branch.'), path: S('Only commits that changed this file or folder.'),
    author: S('GitHub login, or author name/email.'), since: S('Only commits after this date (ISO 8601, e.g. 2026-11-01).'), until: S('Only commits before this date (ISO 8601).'),
    limit: I('Default 20, max 100.'),
  }, ['repo'], RO,
  async (c, a) => {
    const repo = assertRepo(a.repo);
    const n = clamp(a.limit, 1, 100, 20);
    let q = `per_page=${n}`;
    if (a.branch) q += `&sha=${enc(a.branch)}`;
    const p = cleanPath(a.path, 'path');
    if (p) q += `&path=${enc(p)}`;
    if (a.author) q += `&author=${enc(a.author)}`;
    if (a.since) q += `&since=${enc(a.since)}`;
    if (a.until) q += `&until=${enc(a.until)}`;
    const list = await c.request(`/repos/${repo}/commits?${q}`);
    if (!Array.isArray(list) || !list.length) return text('No commits found.');
    const rows = list.map(x => {
      const au = (x.commit && x.commit.author) || {};
      return `${String(x.sha).slice(0, 7)}  ${when(au.date)}  ${au.name || (x.author && x.author.login) || '?'}  ${firstLine(x.commit && x.commit.message).slice(0, 110)}`;
    });
    return text(`${rows.length} commit(s)${a.branch ? ' from ' + a.branch : ''}${p ? ' touching ' + p : ''}\n` + rows.join('\n') + (list.length === n ? `\n(there may be more; raise limit, max 100, or narrow with since/path)` : ''));
  });

const ST = { added: 'A', removed: 'D', modified: 'M', renamed: 'R', copied: 'C', changed: 'M', unchanged: '=' };
const fileLine = f => `${ST[f.status] || '?'}  +${f.additions || 0} -${f.deletions || 0}  ${f.filename}${f.previous_filename ? ' (from ' + f.previous_filename + ')' : ''}`;

const compare = tool('compare',
  'Summary of what changed: between two refs (base...head: branches, tags or commit SHAs), or in one commit (commit). Gives status, the commits and a file list with status and +/- line counts; ' +
  'add patch=true for the diff text of each file (cut per file). Narrow with path/glob.',
  {
    ...REPO, base: S('Base ref (older side).'), head: S('Head ref (newer side). Default: the default branch.'), commit: S('Instead of base/head: show the changes of this one commit (SHA or ref).'),
    path: S('Only files under this folder.'), glob: S('Only file names matching, comma separated, e.g. "*.js,*.css".'),
    patch: B('Include the diff text of each file (default false: only the file list).'), patch_chars: I('Max characters of diff per file (default 1500, max 20000).'),
    max_files: I('Max files listed (default 100).'), page: I('Page (100 files / commits per page) when there is more.'),
  }, ['repo'], RO,
  async (c, a) => {
    const repo = assertRepo(a.repo);
    const page = clamp(a.page, 1, 100, 1), maxFiles = clamp(a.max_files, 1, 100, 100), pc = clamp(a.patch_chars, 200, 20000, 1500);
    const out = [];
    let data;
    if (a.commit) {
      data = await c.request(`/repos/${repo}/commits/${encRef(a.commit)}?per_page=100&page=${page}`);
      const au = (data.commit && data.commit.author) || {};
      out.push(`commit ${String(data.sha).slice(0, 7)} — ${au.name || '?'} — ${when(au.date)}`);
      out.push(String((data.commit && data.commit.message) || '').trim().slice(0, 600));
    } else {
      if (!a.base) throw new GhError('give base (and optionally head), or commit', 400);
      const headRef = a.head || await c.defaultBranch(repo);
      try {
        data = await c.request(`/repos/${repo}/compare/${encRef(a.base)}...${encRef(headRef)}?per_page=100&page=${page}`);
      } catch (e) {
        if (e instanceof GhError && e.status === 404) throw new GhError(`${e.message}: check that base "${a.base}" and head "${headRef}" exist in ${repo} (branch, tag or commit SHA)`, 404);
        throw e;
      }
      out.push(`${a.base}...${headRef}: ${data.status}, ahead ${data.ahead_by}, behind ${data.behind_by}, ${data.total_commits} commit(s)`);
      const cs = data.commits || [];
      if (cs.length) {
        out.push(`Commits (${Math.min(cs.length, 30)} of ${data.total_commits}${page > 1 ? ', page ' + page : ''}):`);
        for (const x of cs.slice(0, 30)) {
          const au = (x.commit && x.commit.author) || {};
          out.push(`  ${String(x.sha).slice(0, 7)}  ${when(au.date)}  ${au.name || '?'}  ${firstLine(x.commit && x.commit.message).slice(0, 100)}`);
        }
      }
    }
    const prefix = cleanPath(a.path, 'path'), match = globMatcher(a.glob);
    const all = data.files || [];
    const files = all.filter(f => (!prefix || f.filename === prefix || f.filename.startsWith(prefix + '/')) && match(f.filename));
    const shown = files.slice(0, maxFiles);
    const add = shown.reduce((n, f) => n + (f.additions || 0), 0), del = shown.reduce((n, f) => n + (f.deletions || 0), 0);
    out.push(`Files: ${files.length}${files.length !== all.length ? ' of ' + all.length + ' (filtered)' : ''} on this page, +${add} -${del}` +
      (all.length >= 100 ? ` — the page is full, more files may exist: page=${page + 1}` : ''));
    for (const f of shown) out.push(fileLine(f));
    if (files.length > shown.length) out.push(`… ${files.length - shown.length} more file(s) not listed (max_files ${maxFiles}).`);
    if (a.patch && shown.length) {
      let size = out.join('\n').length, left = 0;
      for (const f of shown) {
        const block = `\n--- ${f.filename}\n` + (f.patch ? clip(f.patch, pc) : '(no diff text: binary, renamed without changes, or too large)');
        if (size + block.length > MAX_OUT - 2000) { left++; continue; }
        out.push(block);
        size += block.length;
      }
      if (left) out.push(`\n… the diff of ${left} file(s) was left out to fit; use path/glob or patch_chars to look at fewer files.`);
    }
    return text(out.join('\n'));
  });

module.exports = { TOOLS: [readFile, writeFiles, listCommits, compare] };
