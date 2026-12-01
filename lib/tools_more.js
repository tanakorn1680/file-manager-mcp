'use strict';
// Read-side tools that cost an AI less quota (own file; lib/tools_ext.js loads it, and a tool here replaces the base tool of the same name):
//   search_code: grep over a branch (literal or regex, path/glob filters, context lines) -> only the matching lines come back, not whole files.
//   read_file:   as before, plus start_line/end_line (numbered) and paths[] (several files in one call).
//   list_files:  as before, but a big recursive listing is rolled up by folder depth instead of printing every file.

const { GhError, assertRepo, cleanPath } = require('./gh');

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
const BIN_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|zip|gz|tgz|7z|rar|tar|jar|aar|apk|so|a|o|obj|dll|exe|bin|dat|pb|ttf|otf|woff2?|mp3|ogg|wav|mp4|webm|pdf|class|dex|keystore|jks|vp6|big|idx)$/i;

/** "*.cpp,*.h" / "src/**\/*.c" -> (path) => boolean. A pattern without "/" is matched against the file name. Empty = everything. */
function globMatcher(glob) {
  const pats = String(glob || '').split(',').map(x => x.trim()).filter(Boolean).map(p => {
    const re = new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '[^/]') + '$', 'i');
    return { re, base: !p.includes('/') };
  });
  if (!pats.length) return () => true;
  return p => pats.some(x => x.re.test(x.base ? p.slice(p.lastIndexOf('/') + 1) : p));
}

function topFolders(files, n = 6) {
  const m = new Map();
  for (const f of files) {
    const k = f.path.split('/').slice(0, 2).join('/');
    const e = m.get(k) || { n: 0, size: 0 };
    e.n++; e.size += f.size || 0; m.set(k, e);
  }
  return [...m.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, n).map(([k, v]) => `${k} (${v.n} files)`).join(', ');
}

const cut = (s, n = 240) => (s.length > n ? s.slice(0, n) + '…' : s);

const TOOLS = [
  tool('search_code',
    'Search file contents of a branch (like grep) and get only the matching lines with file:line, instead of reading whole files. Literal text by default; regex=true for a regular expression. ' +
    'Narrow with path (folder) and glob (e.g. "*.cpp,*.h") — each candidate file is fetched from GitHub, so a narrower search is faster. Use it before read_file to find where something is.',
    {
      ...REPO, query: S('Text to find (or a JavaScript regular expression when regex is true).'), ...BRANCH,
      path: S('Only files under this folder (or this one file).'), glob: S('Only file names matching, comma separated, e.g. "*.java,*.cpp" or "src/**/*.c".'),
      regex: B('Treat query as a regular expression (default false = literal text).'), case_sensitive: B('Default false.'),
      context: I('Lines of context around each match (0-5, default 0).'), max_results: I('Max matching lines shown (default 40, max 200).'),
      files_only: B('Only list the files that match, with the match count.'),
      max_files: I('Max candidate files to fetch (default 250, max 600).'), max_file_kb: I('Skip files bigger than this (default 400).'),
    }, ['repo', 'query'],
    async (c, a) => {
      const repo = assertRepo(a.repo);
      const q = typeof a.query === 'string' ? a.query : '';
      if (!q) throw new GhError('query is required', 400);
      if (q.length > 300) throw new GhError('query is too long (max 300 characters)', 400);
      let re;
      try { re = new RegExp(a.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), a.case_sensitive ? '' : 'i'); } catch (e) { throw new GhError('bad regular expression: ' + e.message, 400); }
      const ctx = clamp(a.context, 0, 5, 0), maxRes = clamp(a.max_results, 1, 200, 40), maxFiles = clamp(a.max_files, 1, 600, 250), maxKb = clamp(a.max_file_kb, 1, 1000, 400);
      const prefix = cleanPath(a.path, 'path'), match = globMatcher(a.glob);
      const t = await c.treeFiles(repo, a.branch);
      const inScope = t.files.filter(f => (!prefix || f.path === prefix || f.path.startsWith(prefix + '/')) && match(f.path));
      const cand = inScope.filter(f => !BIN_EXT.test(f.path) && f.size <= maxKb * 1024);
      const skipped = inScope.length - cand.length;
      if (!cand.length) return text(`No searchable files under these filters on ${t.branch} (${inScope.length} in scope; ${skipped} skipped as binary or over ${maxKb} KB).`);
      if (cand.length > maxFiles) {
        return text(`${cand.length} files match the filters (limit ${maxFiles}), too many to fetch. Narrow with path or glob, or raise max_files (max 600).\nBiggest folders: ${topFolders(cand)}`);
      }
      const results = [];
      let next = 0, scanned = 0, failed = 0, timedOut = false;
      const deadline = Date.now() + 20000;
      const worker = async () => {
        while (next < cand.length) {
          if (Date.now() > deadline) { timedOut = true; return; }
          const f = cand[next++];
          let buf;
          try { buf = await c.blobBuffer(repo, f.sha); } catch { failed++; continue; }
          scanned++;
          if (buf.subarray(0, 8000).includes(0)) continue;
          const lines = buf.toString('utf8').split(/\r?\n/);
          if (lines.length && lines[lines.length - 1] === '') lines.pop();
          const found = [];
          for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) found.push(i);
          if (found.length) results.push({ path: f.path, lines, found });
        }
      };
      await Promise.all(Array.from({ length: Math.min(12, cand.length) }, worker));
      results.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
      const total = results.reduce((n, r) => n + r.found.length, 0);
      const head = `${total} match(es) in ${results.length} file(s) — scanned ${scanned} of ${cand.length} candidate file(s) on ${t.branch}` +
        (skipped ? `, ${skipped} skipped (binary/over ${maxKb} KB)` : '') + (failed ? `, ${failed} failed to load` : '') +
        (t.truncated ? ' — GitHub TRUNCATED the file list, narrow path' : '') + (timedOut ? ' — STOPPED at the time limit, narrow path or glob' : '');
      if (!results.length) return text(head);
      const out = [head];
      if (a.files_only) {
        for (const r of results) out.push(`${r.path} (${r.found.length})`);
        return text(out.join('\n'));
      }
      let shown = 0;
      for (const r of results) {
        if (shown >= maxRes) break;
        const take = r.found.slice(0, maxRes - shown);
        shown += take.length;
        const hitSet = new Set(take);
        const ranges = [];
        for (const i of take) {
          const lo = Math.max(0, i - ctx), hi = Math.min(r.lines.length - 1, i + ctx);
          const last = ranges[ranges.length - 1];
          if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi); else ranges.push([lo, hi]);
        }
        ranges.forEach(([lo, hi], k) => {
          if (ctx && (k > 0 || out.length > 1)) out.push('--');
          for (let i = lo; i <= hi; i++) out.push(`${r.path}${hitSet.has(i) ? ':' : '-'}${i + 1}${hitSet.has(i) ? ': ' : '- '}${cut(r.lines[i])}`);
        });
      }
      if (total > shown) out.push(`… ${total - shown} more match(es) not shown (max_results ${maxRes}); narrow with path/glob or a more specific query.`);
      return text(out.join('\n'));
    }),

  tool('read_file',
    'Read a text file. Cheapest way to read a part: pass start_line/end_line (lines come back numbered) after finding the place with search_code. ' +
    'Pass paths (up to 10 files) to read several files in one call. Large files are returned in pieces: pass offset to continue where the previous call stopped.',
    {
      ...REPO, path: S('File path.'), paths: { type: 'array', items: { type: 'string' }, description: 'Several file paths in one call (instead of path).' }, ...BRANCH,
      start_line: I('First line to return (1-based).'), end_line: I('Last line to return (inclusive; default start_line + 199).'), numbered: B('Prefix each line with its number (default true with start_line/end_line).'),
      offset: I('Character offset to start from (default 0).'), max_chars: I('Max characters to return (default 60000, max 200000).'),
    }, ['repo'],
    async (c, a) => {
      const repo = assertRepo(a.repo);
      const max = clamp(a.max_chars, 1000, 200000, 60000);
      const ranged = a.start_line !== undefined || a.end_line !== undefined;
      const one = async (p, budget) => {
        const r = await c.readFile(repo, p, a.branch);
        if (r.buf.includes(0)) return `${r.path} is a binary file (${kb(r.buf.length)}); it cannot be shown as text.`;
        const all = r.buf.toString('utf8');
        if (ranged) {
          const lines = all.split(/\r?\n/);
          if (lines.length && lines[lines.length - 1] === '') lines.pop();
          const s = clamp(a.start_line, 1, Math.max(lines.length, 1), 1);
          const e = clamp(a.end_line, s, Math.max(lines.length, s), Math.min(s + 199, lines.length));
          const num = a.numbered !== false;
          let body = lines.slice(s - 1, e).map((l, i) => (num ? `${s + i}\t${l}` : l)).join('\n');
          let last = e;
          if (body.length > budget) { const at = body.lastIndexOf('\n', budget); body = body.slice(0, at > 0 ? at : budget); last = s + body.split('\n').length - 1; }
          return `[${r.path} lines ${s}-${Math.max(last, s)} of ${lines.length}]\n${body}` + (last < lines.length ? `\n[more: call again with start_line=${last + 1}]` : '');
        }
        const off = Math.max(parseInt(a.offset, 10) || 0, 0);
        const part = all.slice(off, off + budget);
        const end = off + part.length;
        return part + (end < all.length ? `\n\n[showing characters ${off}-${end} of ${all.length}; call again with offset=${end} for the rest]` : '');
      };
      if (Array.isArray(a.paths) && a.paths.length) {
        if (a.paths.length > 10) throw new GhError('at most 10 paths per call', 400);
        const per = Math.floor(max / a.paths.length);
        const parts = await Promise.all(a.paths.map(async p => {
          try { return `===== ${p} =====\n` + await one(p, per); } catch (e) { return `===== ${p} =====\nError: ${e.message}`; }
        }));
        return text(parts.join('\n\n'));
      }
      if (!a.path) throw new GhError('give path, or paths', 400);
      return text(await one(a.path, max));
    }),

  tool('list_files',
    'List a folder, or with recursive=true every file under a path in one call. A big tree is rolled up by folder depth ("dir/ (N files, size)") to fit limit lines; ' +
    'pass max_depth to choose the depth, or path/glob to look inside one place.',
    {
      ...REPO, path: S('Folder path. Empty or omitted = repository root.'), ...BRANCH, recursive: B('List all files below the path, with sizes.'),
      max_depth: I('With recursive: folder depth to show (1 = top level only); deeper folders are summed up. Default: the deepest that fits limit lines.'),
      glob: S('With recursive: only file names matching, comma separated, e.g. "*.java".'), limit: I('Max lines (default 300, max 3000).'),
    }, ['repo'],
    async (c, a) => {
      const repo = assertRepo(a.repo);
      const r = await c.listFiles(repo, a.path, a.branch, !!a.recursive);
      if (r.single) return text(`${r.single.path} is a ${r.single.type} (${kb(r.single.size || 0)}). Use read_file.`);
      if (!r.recursive) return text(`branch ${r.branch}\n` + r.items.map(i => (i.type === 'dir' ? `[dir]  ${i.name}/` : `       ${i.name} (${kb(i.size || 0)})`)).join('\n'));
      const limit = clamp(a.limit, 20, 3000, 300);
      const base = cleanPath(a.path, 'path');
      const strip = base ? base.length + 1 : 0;
      const match = globMatcher(a.glob);
      const files = r.entries.filter(e => match(e.path)).map(e => ({ rel: e.path.slice(strip) || e.path, size: e.size || 0 }));
      const total = files.reduce((n, f) => n + f.size, 0);
      const render = d => {
        const lines = [], seen = new Map();
        for (const f of files) {
          const parts = f.rel.split('/');
          if (!d || parts.length <= d) { lines.push({ s: f.rel, t: `${f.rel} (${kb(f.size)})` }); continue; }
          const key = parts.slice(0, d).join('/');
          let g = seen.get(key);
          if (!g) { g = { n: 0, size: 0, i: lines.length }; seen.set(key, g); lines.push({ s: key + '/', t: '' }); }
          g.n++; g.size += f.size; lines[g.i].t = `${key}/ (${g.n} files, ${kb(g.size)})`;
        }
        return lines.map(l => l.t);
      };
      let depth = a.max_depth ? clamp(a.max_depth, 1, 50, 0) : 0, lines = render(depth), auto = false;
      if (!depth && lines.length > limit) {
        auto = true;
        depth = 1; lines = render(1);
        for (let d = 2; d <= 20; d++) { const l = render(d); if (l.length > limit) break; depth = d; lines = l; }
      }
      const cutNote = lines.length > limit ? `\n… ${lines.length - limit} more line(s) not shown; use path, glob or a smaller max_depth.` : '';
      return text(`branch ${r.branch}, ${files.length} file(s), ${kb(total)} under ${base || '/'}${r.truncated ? ' — LIST TRUNCATED by GitHub, narrow the path' : ''}` +
        (depth ? `\nrolled up to depth ${depth}${auto ? ' (automatic: the full list is over ' + limit + ' lines; set max_depth, path or glob to look closer)' : ''}` : '') + '\n' + lines.slice(0, limit).join('\n') + cutNote);
    }),
];

module.exports = { TOOLS, globMatcher };
