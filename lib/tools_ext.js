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
// restore_file: put a file/folder back from another branch, tag or commit, server-side (no content through the AI). Same fallback.
let git = { TOOLS: [] };
try { git = require('./tools_git'); } catch (e) { console.error('[tools_git]', e && e.message); }
// agent_list / agent_ask / agent_run: AI agent team (lib/agents.js). Same fallback.
let agents = { TOOLS: [] };
try { agents = require('./tools_agents'); } catch (e) { console.error('[tools_agents]', e && e.message); }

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
    if (at !== -1) return ` Its line ${JSON.stringify(cand.slice(0, 60))} is at line ${at + 1}: ${JSON.stringify(lines[at].slice(0, 160))}. The rest differs; read around it with read_file start_line/end_line.`;
  }
  return ' No similar line found: the file may have changed; use search_code to locate it.';
}

/** An edit by line number: start_line[/end_line] replaces those lines with new_str (empty = delete them); insert_after_line adds new_str after that line (0 = at the top).
 *  Line numbers are those of the text as it is after the previous edits of the call. expect (optional) must occur in the replaced lines: it catches a stale line number. */
function lineEdit(s, e, where, norm) {
  if (e.old_str !== undefined) throw new GhError(`${where}: use old_str or line numbers, not both`, 400);
  if (typeof e.new_str !== 'string') throw new GhError(`${where}: new_str must be a string`, 400);
  const num = (v, what) => {
    if (!Number.isInteger(v)) throw new GhError(`${where}: ${what} must be an integer`, 400);
    return v;
  };
  const trailing = s.endsWith('\n');
  const lines = s === '' ? [] : s.split('\n');
  if (trailing) lines.pop();
  const n = lines.length;
  const add = e.new_str === '' ? [] : norm(e.new_str).replace(/\n$/, '').split('\n');
  if (e.insert_after_line !== undefined) {
    if (e.start_line !== undefined || e.end_line !== undefined) throw new GhError(`${where}: use insert_after_line or start_line/end_line, not both`, 400);
    const k = num(e.insert_after_line, 'insert_after_line');
    if (k < 0 || k > n) throw new GhError(`${where}: insert_after_line ${k} is outside the file (it has ${n} lines; 0 inserts at the top)`, 400);
    if (!add.length) throw new GhError(`${where}: new_str is empty, nothing to insert`, 400);
    lines.splice(k, 0, ...add);
  } else {
    const st = num(e.start_line, 'start_line');
    const en = e.end_line === undefined ? st : num(e.end_line, 'end_line');
    if (st < 1 || en < st || en > n) throw new GhError(`${where}: lines ${st}-${en} are outside the file (it has ${n} lines)`, 400);
    if (e.expect !== undefined) {
      const old = lines.slice(st - 1, en).join('\n');
      if (typeof e.expect !== 'string' || !old.includes(norm(e.expect))) throw new GhError(`${where}: expect text not found in lines ${st}-${en}; line ${st} is ${JSON.stringify(lines[st - 1].slice(0, 100))}. The line numbers may be stale: read them again with read_file start_line/end_line`, 409);
    }
    lines.splice(st - 1, en - st + 1, ...add);
  }
  const out = lines.join('\n');
  return out === '' ? '' : out + (trailing ? '\n' : '');
}

/** Applies the edits to a file's text. A file that uses CRLF everywhere is matched with LF text and written back as CRLF. */
function applyEdits(original, edits, label) {
  const crlf = original.includes('\r\n') && !/(^|[^\r])\n/.test(original);
  let s = crlf ? original.replace(/\r\n/g, '\n') : original;
  const norm = x => (crlf ? x.replace(/\r\n/g, '\n') : x);
  edits.forEach((e, i) => {
    const where = `${label} edit #${i + 1}`;
    if (e && (e.start_line !== undefined || e.insert_after_line !== undefined)) { s = lineEdit(s, e, where, norm); return; }
    if (!e || typeof e.old_str !== 'string' || typeof e.new_str !== 'string') throw new GhError(`${where}: old_str and new_str must be strings`, 400);
    const o = norm(e.old_str);
    const n = norm(e.new_str);
    if (!o) throw new GhError(`${where}: old_str is empty`, 400);
    const count = countOcc(s, o);
    if (count === 0) throw new GhError(`${where}: old_str not found (nothing was changed). It starts with: ${JSON.stringify(o.slice(0, 80))}.${nearHint(s, o)}`, 404);
    if (count > 1 && !e.replace_all) throw new GhError(`${where}: old_str occurs ${count} times; add surrounding text to make it unique, or set replace_all (nothing was changed)`, 409);
    if (e.replace_all) s = s.split(o).join(n);
    else {
      const at = s.indexOf(o);
      s = s.slice(0, at) + n + s.slice(at + o.length);
    }
  });
  return crlf ? s.replace(/\n/g, '\r\n') : s;
}

const EXTRA = [
  {
    name: 'edit_file',
    description: 'Change exact text inside existing text files WITHOUT resending the whole file (use this instead of write_files for small changes to big files). ' +
      'Give path + edits for one file, or files: [{path, edits}] for several; all files of one call are committed together as ONE commit. ' +
      'Each edit replaces old_str with new_str; old_str must match exactly once (or set replace_all). If any edit fails nothing is written. ' +
      'Alternatively an edit can name lines instead of old_str: start_line[/end_line] + new_str replaces those lines, insert_after_line + new_str adds lines (read the lines first with read_file start_line/end_line; pass expect to guard against stale numbers).',
    inputSchema: {
      type: 'object',
      properties: {
        repo: S('Repository as "owner/name".'),
        branch: S('Branch name. Optional; the repository default branch is used when omitted.'),
        path: S('File path (single-file form).'),
        edits: EDITS,
        files: {
          type: 'array',
          description: 'Several files in one commit: [{path, edits}].',
          items: { type: 'object', properties: { path: S('File path.'), edits: EDITS }, required: ['path', 'edits'] },
        },
        message: S('Commit message.'),
        account: S('GitHub account name (see list_accounts). Optional; the first account is used when omitted.'),
      },
      required: ['repo'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    run: async (c, a) => {
      const repo = assertRepo(a.repo);
      const list = Array.isArray(a.files) && a.files.length ? a.files : (a.path ? [{ path: a.path, edits: a.edits }] : null);
      if (!list) throw new GhError('give path + edits, or files: [{path, edits}]', 400);
      if (list.length > 20) throw new GhError('at most 20 files per call', 400);
      const seen = new Set();
      const done = [];
      let branch = a.branch;
      for (const f of list) {
        const p = cleanPath(f && f.path, 'path');
        if (!p) throw new GhError('every file needs a path', 400);
        if (seen.has(p)) throw new GhError(`duplicate path "${p}"`, 400);
        seen.add(p);
        if (!Array.isArray(f.edits) || !f.edits.length) throw new GhError(`${p}: edits must be a non-empty array`, 400);
        if (f.edits.length > 64) throw new GhError(`${p}: at most 64 edits per file`, 400);
        const r = await c.readFile(repo, p, branch);
        branch = r.branch;
        if (r.buf.includes(0)) throw new GhError(`${p} is a binary file`, 400);
        const before = r.buf.toString('utf8');
        const after = applyEdits(before, f.edits, p);
        if (after === before) throw new GhError(`${p}: the edits change nothing`, 400);
        done.push({ path: p, content: after, edits: f.edits.length, delta: after.length - before.length });
      }
      const message = a.message || (done.length === 1 ? `Edit ${done[0].path}` : `Edit ${done.length} files`);
      const w = await c.writeFiles(repo, branch, done.map(d => ({ path: d.path, content: d.content })), message);
      return text(`Edited ${done.length} file(s) in ${a.repo}@${w.branch} (one commit)\n` +
        done.map(d => `${d.path}: ${d.edits} edit(s), ${d.delta >= 0 ? '+' : ''}${d.delta} chars`).join('\n') +
        `\nhttps://github.com/${a.repo}/commit/${w.sha}`);
    },
  },
];

const OWN = [...EXTRA, ...git.TOOLS, ...agents.TOOLS, ...build.TOOLS, ...conv.TOOLS, ...v2.TOOLS, ...more.TOOLS].filter((t, i, all) => all.findIndex(x => x.name === t.name) === i);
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
