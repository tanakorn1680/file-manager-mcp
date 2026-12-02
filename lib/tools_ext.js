'use strict';
// Extra tools on top of lib/tools.js (own file so tools.js stays untouched).
//   edit_file: replace exact text inside one or more files (like a str_replace editor); every file of one call goes into ONE commit.
// api/mcp.js loads this module instead of lib/tools.js; it exports the same { TOOLS, callTool }.

const base = require('./tools');
const more = require('./tools_more'); // search_code, read_file (line ranges, several files), list_files (rolled up); replace the base tools of the same name
const v2 = require('./tools_v2');     // search_code (one archive download, several queries), repo_brief; win over tools_more.js for the same name; withQuota
const { createClient, GhError, assertRepo, cleanPath } = require('./gh');

// Build-side tools: list_artifacts, archive, run_workflow, rerun_run. The server keeps working without them if the file cannot be loaded.
let build = { TOOLS: [] };
try { build = require('./tools_b'); } catch (e) { console.error('[tools_b]', e && e.message); }
// Convenience tools: read_file (ranges, around), write_files (base64), list_commits, compare. Same fallback.
let conv = { TOOLS: [] };
try { conv = require('./tools_c'); } catch (e) { console.error('[tools_c]', e && e.message); }
// Large-file tools for AI agents (chunked write + assemble). Same fallback.
let large = { TOOLS: [] };
try { large = require('./tools_large'); } catch (e) { console.error('[tools_large]', e && e.message); }

const MAX_OUT = 100000;
const text = s => ({ content: [{ type: 'text', text: String(s).length > MAX_OUT ? String(s).slice(0, MAX_OUT) + '\n…[output cut]' : String(s) }] });
const fail = s => ({ content: [{ type: 'text', text: 'Error: ' + s }], isError: true });
const S = d => ({ type: 'string', description: d });

const EDITS = {
  type: 'array',
  description: 'Changes applied in order to the file as it is after the previous change. All or none: if one fails nothing is written.',
  items: {
    type: 'object',
    properties: {
      old_str: S('Exact text to replace (whitespace included). Must occur exactly once in the file unless replace_all is true.'),
      new_str: S('Replacement text. Empty string deletes old_str.'),
      replace_all: { type: 'boolean', description: 'Replace every occurrence of old_str (default false).' },
      start_line: { type: 'integer', description: 'Line-number form (no old_str): first line to replace (1-based). Numbers refer to the file as it is after the previous edits of this call.' },
      end_line: { type: 'integer', description: 'Line-number form: last line to replace (default start_line). new_str may have more or fewer lines; empty new_str deletes the lines.' },
      insert_after_line: { type: 'integer', description: 'Line-number form: insert new_str after this line (0 = at the top of the file).' },
      expect: S('Line-number form, optional: text that must occur in the replaced lines (catches a stale line number).'),
    },
    required: ['new_str'],
  },
};

function countOcc(s, sub) {
  let n = 0;
  for (let i = s.indexOf(sub); i !== -1; i = s.indexOf(sub, i + sub.length)) n++;
  return n;
}

/** Why an old_str was not found: the same text with other whitespace, or its longest line found elsewhere in the file. */
function nearHint(s, o) {
  const squash = x => x.replace(/\s+/g, ' ').trim();
  if (squash(s).includes(squash(o))) return ' The text exists but whitespace differs (indentation, tabs or line breaks): copy it exactly, or read the lines with read_file start_line/end_line.';
  const lines = s.split('\n');
  const cand = o.split('\n').map(l => l.trim()).filter(l => l.length >= 6).sort((x, y) => y.length - x.length)[0];
  if (cand) {
    const at = lines.findIndex(l => l.includes(cand));
    if (at >= 0) return ` Closest line ${at + 1}: ${JSON.stringify(lines[at].slice(0, 120))}`;
  }
  return '';
}

function applyEdits(src, edits) {
  let s = src;
  const log = [];
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    if (!e || typeof e !== 'object') throw new GhError(`edit #${i + 1} must be an object`, 400);
    const ns = e.new_str === undefined || e.new_str === null ? '' : String(e.new_str);

    if (e.old_str !== undefined && e.old_str !== null) {
      const o = String(e.old_str);
      if (!o) throw new GhError(`edit #${i + 1}: old_str must not be empty`, 400);
      const n = countOcc(s, o);
      if (n === 0) throw new GhError(`edit #${i + 1}: old_str not found.${nearHint(s, o)}`, 400);
      if (n > 1 && !e.replace_all) throw new GhError(`edit #${i + 1}: old_str occurs ${n} times; set replace_all true or make it unique`, 400);
      s = e.replace_all ? s.split(o).join(ns) : s.replace(o, ns);
      log.push(`replace ${e.replace_all ? 'all ' + n : '1'} occurrence(s)`);
      continue;
    }

    // Line-number form
    const lines = s.split('\n');
    if (e.insert_after_line !== undefined && e.insert_after_line !== null) {
      const after = parseInt(e.insert_after_line, 10);
      if (!Number.isFinite(after) || after < 0 || after > lines.length) throw new GhError(`edit #${i + 1}: insert_after_line must be 0..${lines.length}`, 400);
      const ins = ns === '' ? [] : ns.split('\n');
      lines.splice(after, 0, ...ins);
      s = lines.join('\n');
      log.push(`insert after line ${after}`);
      continue;
    }

    if (e.start_line === undefined || e.start_line === null) throw new GhError(`edit #${i + 1}: give old_str, or start_line / insert_after_line`, 400);
    const start = parseInt(e.start_line, 10);
    const end = e.end_line !== undefined && e.end_line !== null ? parseInt(e.end_line, 10) : start;
    if (!Number.isFinite(start) || start < 1 || start > lines.length + 1) throw new GhError(`edit #${i + 1}: start_line out of range (1..${lines.length})`, 400);
    if (!Number.isFinite(end) || end < start - 1 || end > lines.length) throw new GhError(`edit #${i + 1}: end_line out of range`, 400);
    if (e.expect) {
      const region = lines.slice(start - 1, end).join('\n');
      if (!region.includes(String(e.expect))) throw new GhError(`edit #${i + 1}: expect text not found in lines ${start}-${end} (stale line numbers?)`, 400);
    }
    const repl = ns === '' ? [] : ns.split('\n');
    lines.splice(start - 1, end - start + 1, ...repl);
    s = lines.join('\n');
    log.push(`lines ${start}-${end}`);
  }
  return { text: s, log };
}

const editFile = {
  name: 'edit_file',
  description: 'Edit one or more files by exact text replacement (old_str → new_str) or by line numbers. All changes of one call become a single commit. Prefer this over write_files when only a small part of a large file needs to change.',
  inputSchema: {
    type: 'object',
    properties: {
      ...REPO,
      path: S('File to edit.'),
      edits: EDITS,
      message: S('Commit message.'),
      branch: S('Branch name. Optional.'),
      account: S('GitHub account name. Optional.'),
    },
    required: ['repo', 'path', 'edits'],
  },
  annotations: WR,
  async run(c, a) {
    const repo = assertRepo(a.repo);
    const path = cleanPath(a.path, 'path');
    if (!path) throw new GhError('path is required', 400);
    if (!Array.isArray(a.edits) || !a.edits.length) throw new GhError('edits must be a non-empty array', 400);
    const cur = await c.readFile(repo, path, a.branch);
    if (cur.buf && cur.buf.includes(0)) throw new GhError('cannot edit a binary file with edit_file; use write_files with base64', 400);
    const src = cur.buf ? cur.buf.toString('utf8') : String(cur.content || '');
    const { text: next, log } = applyEdits(src, a.edits);
    if (next === src) return text('No change (edits produced identical content).');
    const r = await c.writeFiles(repo, a.branch, [{ path, content: next }], a.message || `edit ${path}`);
    return text(`Edited ${path} (${log.join('; ')})\nhttps://github.com/${repo}/commit/${r.sha}`);
  },
};

const OWN = [editFile, ...large.TOOLS, ...build.TOOLS, ...conv.TOOLS, ...v2.TOOLS, ...more.TOOLS].filter((t, i, all) => all.findIndex(x => x.name === t.name) === i);
const OWN_NAMES = new Set(OWN.map(t => t.name));
const TOOLS = [...base.TOOLS.filter(t => !OWN_NAMES.has(t.name)), ...OWN];

/** -> MCP tool result, or null when there is no such tool. */
async function callTool(name, args, accounts) {
  const t = OWN.find(x => x.name === name);
  if (!t) return base.callTool(name, args, accounts);
  try {
    const names = Object.keys(accounts);
    if (!names.length) return fail('No GitHub token is configured. Set GITHUB_TOKEN in Vercel, or use a connector URL created on the setup page.');
    const a = args && typeof args === 'object' ? args : {};
    const accName = a.account || names[0];
    if (!accounts[accName]) return fail(`Unknown account "${accName}". Available: ${names.join(', ')}`);
    const client = createClient(accounts[accName]);
    return v2.withQuota(await t.run(client, a, accounts), client);
  } catch (e) {
    return fail(e instanceof GhError ? e.message : 'Unexpected error: ' + (e && e.message));
  }
}

// Shorter descriptions for tools/list (lib/slim.js). If that file cannot be loaded, the original wording and all tools are served.
let LIST = TOOLS;
let forProfile = tools => tools;
try { const s = require('./slim'); LIST = s.slim(TOOLS); forProfile = s.forProfile; } catch (e) { console.error('[slim]', e && e.message); }

module.exports = { TOOLS: LIST, forProfile, callTool, applyEdits };
