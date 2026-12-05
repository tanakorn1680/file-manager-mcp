'use strict';
// The Connector URL shared by the setup page (web) and the Android app: both load it when they open and save it after
// a change, so both always show the same GitHub accounts. Only the ACCESS_KEY may call it.
// The file holds just the sealed "s1.…" key (already AES-256-GCM encrypted) on branch agents-data of the agents store
// repo (the same place as agents.enc). It is only written to a PRIVATE repo: a public one is refused.

const { accessKey, keyFromRequest, isAdminKey, extractKey, unseal, sleep } = require('../lib/auth');
const { createClient, GhError } = require('../lib/gh');
const { storeRepo } = require('../lib/agents');

const BRANCH = 'agents-data';
const FILE = 'connector.key';

async function isPrivate(repo, token) {
  const r = await fetch('https://api.github.com/repos/' + repo, {
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'file-manager-mcp' },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error('store repo check failed (HTTP ' + r.status + ')');
  return !!(await r.json()).private;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, error: 'POST only' });
  }
  if (!accessKey()) return res.status(500).json({ ok: false, error: 'ACCESS_KEY is not set on the server (at least 16 characters).' });
  if (!isAdminKey(keyFromRequest(req))) {
    await sleep(400);
    return res.status(401).json({ ok: false, error: 'Wrong access key' });
  }
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  b = b || {};

  const off = reason => res.json({ ok: true, shared: false, url: null, reason });
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const token = process.env.GITHUB_TOKEN;
    if (!token) return off('GITHUB_TOKEN is not set on the server');
    let repo;
    try { repo = storeRepo(); } catch (e) { return off(e.message); }
    if (!(await isPrivate(repo, token))) return off(`${repo} is public - make it private to share the URL`);
    const c = createClient(token);

    if (b.action === 'get') {
      try {
        const r = await c.readFile(repo, FILE, BRANCH);
        const key = r.buf.toString('utf8').trim();
        const ok = key.startsWith('s1.') && unseal(key);
        return res.json({ ok: true, shared: true, url: ok ? `https://${host}/api/mcp?key=${key}` : null });
      } catch (e) {
        if (e instanceof GhError && e.status === 404) return res.json({ ok: true, shared: true, url: null });
        throw e;
      }
    }

    if (b.action === 'put') {
      const key = extractKey(b.url);
      if (!key.startsWith('s1.') || !unseal(key)) throw new Error('That connector URL is not valid for this server');
      const bs = await c.listBranches(repo);
      if (!bs.branches.includes(BRANCH)) await c.createBranch(repo, BRANCH);
      await c.writeFiles(repo, BRANCH, [{ path: FILE, content: key }], 'connector');
      return res.json({ ok: true, shared: true });
    }
    return res.status(400).json({ ok: false, error: 'Unknown action' });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
};
