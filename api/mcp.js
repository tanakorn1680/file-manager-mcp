'use strict';
// MCP server (Streamable HTTP, stateless, JSON responses) so an AI can work on GitHub through this site.

const { accessKey, keyFromRequest, resolveAccounts, sleep } = require('../lib/auth');
const { TOOLS, callTool } = require('../lib/tools_ext');

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS =
  'GitHub file manager. Start a task with repo_brief (instruction files, top of HANDOFF, folder layout, latest builds in one call) instead of reading them one by one. Omit branch to use the default branch. write_files / edit_file / delete_files / move_file each make ONE commit, so batch related changes into a single call. ' +
  'For a small change to a big file use edit_file (exact old_str -> new_str, several files per call) instead of resending the whole file with write_files. ' +
  'To debug a failed build call get_run_log once; it returns the failed steps, error lines and log tail together. ' +
  'To save quota: find things with search_code (grep: only matching lines come back; queries[] runs several searches in one call) and read only that part with read_file start_line/end_line; read several files in one read_file call with paths; ' +
  'list_files rolls a big tree up by folder depth, so use path/glob/max_depth to look closer instead of listing everything. ' +
  'To look inside a build output (e.g. the lifted source of a run), a release asset or a .zip/.tar.gz in the repo, use list_artifacts then archive (list / read / search) instead of downloading it into the chat. run_workflow starts a workflow by hand; rerun_run runs a finished run again. ' +
  'read_file also takes ranges[] (several line ranges of several files) and around (the lines around where a text occurs); edit_file can replace lines by number (start_line/end_line, insert_after_line); write_files takes base64 for binary files; list_commits shows history and compare summarises a diff (patch=true for the diff text).';

async function handleOne(msg, accounts) {
  const isNote = !msg || msg.id === undefined;
  const id = msg ? msg.id : null;
  const ok = result => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return isNote ? null : err(-32600, 'Invalid Request');
  if (isNote) return null; // notifications/initialized, notifications/cancelled, …

  const params = msg.params || {};
  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'github-file-manager', version: '1.5.0' },
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) });
    case 'tools/call': {
      const r = await callTool(params.name, params.arguments, accounts);
      return r ? ok(r) : err(-32602, `Unknown tool: ${params.name}`);
    }
    default:
      return err(-32601, `Method not found: ${msg.method}`);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Use POST (MCP Streamable HTTP).' });
  }
  if (!accessKey()) {
    return res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32002, message: 'ACCESS_KEY is not configured on the server (at least 16 characters).' } });
  }
  const auth = resolveAccounts(keyFromRequest(req));
  if (!auth) {
    await sleep(400);
    return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (body === null || body === undefined || typeof body !== 'object') {
    return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }

  try {
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(m => handleOne(m, auth.accounts)))).filter(Boolean);
      return out.length ? res.status(200).json(out) : res.status(202).end();
    }
    const out = await handleOne(body, auth.accounts);
    return out ? res.status(200).json(out) : res.status(202).end();
  } catch (e) {
    console.error('[mcp]', e && e.message);
    return res.status(500).json({ jsonrpc: '2.0', id: body.id === undefined ? null : body.id, error: { code: -32603, message: 'Internal error' } });
  }
};
