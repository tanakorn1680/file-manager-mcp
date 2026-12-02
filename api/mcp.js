'use strict';
// MCP server (Streamable HTTP, stateless, JSON responses) so an AI can work on GitHub through this site.

const { accessKey, keyFromRequest, resolveAccounts, sleep } = require('../lib/auth');
const { TOOLS, forProfile, callTool } = require('../lib/tools_ext');

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
// Kept short on purpose: this text and the tool list go into the AI's context in every chat.
const INSTRUCTIONS =
  'GitHub file manager. Start with repo_brief (instruction files, layout, latest builds in one call). Find with search_code (queries[] = several searches in one call), then read only that part with read_file (start_line/end_line, ranges[], around, paths[]). ' +
  'Change files with edit_file (small changes) or write_files (new, whole or binary files); delete_files / move_file too. Each of these is ONE commit = ONE build, so batch related changes into one call. ' +
  'Build failed: get_run_log once. Build output (artifact, release asset, .zip/.tar.gz): list_artifacts then archive, never into the chat. History: list_commits / compare; recover a file or folder from another branch or commit with restore_file (server-side, any size). Builds: run_workflow / rerun_run. Omit branch for the default branch.';

async function handleOne(msg, accounts, profile) {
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
        serverInfo: { name: 'github-file-manager', version: '1.7.0' },
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: forProfile(TOOLS, profile).map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) });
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

  // ?tools=core on the connector URL leaves rarely needed tools (create_repo, create_release, list_releases, list_repos, list_branches) out of the list to save context; they still work when called by name.
  const tq = req.query && req.query.tools;
  const profile = Array.isArray(tq) ? tq[0] : tq;

  try {
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(m => handleOne(m, auth.accounts, profile)))).filter(Boolean);
      return out.length ? res.status(200).json(out) : res.status(202).end();
    }
    const out = await handleOne(body, auth.accounts, profile);
    return out ? res.status(200).json(out) : res.status(202).end();
  } catch (e) {
    console.error('[mcp]', e && e.message);
    return res.status(500).json({ jsonrpc: '2.0', id: body.id === undefined ? null : body.id, error: { code: -32603, message: 'Internal error' } });
  }
};
