'use strict';
// Back end of the setup page. Only the plain ACCESS_KEY may call it.

const { accessKey, seal, unseal, extractKey, keyFromRequest, isAdminKey, sleep } = require('../lib/auth');
const { createClient } = require('../lib/gh');

const NAME_RE = /^[A-Za-z0-9._-]{1,32}$/;

async function verify(accounts) {
  const out = [];
  for (const [name, token] of Object.entries(accounts)) {
    try {
      out.push({ name, login: (await createClient(token).whoami()).login });
    } catch (e) {
      out.push({ name, error: e.message });
    }
  }
  return out;
}

function baseAccounts(base) {
  const k = extractKey(base);
  if (!k) return {};
  if (!k.startsWith('s1.')) throw new Error('Only a connector URL created on this page can be extended (it starts with s1.).');
  const a = unseal(k);
  if (!a) throw new Error('That connector URL is not valid for this server (wrong ACCESS_KEY or damaged).');
  return a;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, error: 'POST only' });
  }
  if (!accessKey()) return res.status(500).json({ ok: false, error: 'ACCESS_KEY is not set on the server (at least 16 characters). Add it in Vercel, then redeploy.' });
  if (!isAdminKey(keyFromRequest(req))) {
    await sleep(400);
    return res.status(401).json({ ok: false, error: 'Wrong access key' });
  }

  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  b = b || {};

  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host;

    if (b.action === 'status') {
      let login = null;
      let error = null;
      if (process.env.GITHUB_TOKEN) {
        try { login = (await createClient(process.env.GITHUB_TOKEN).whoami()).login; } catch (e) { error = e.message; }
      }
      return res.json({ ok: true, host, envToken: !!process.env.GITHUB_TOKEN, envLogin: login, envError: error });
    }

    if (b.action === 'inspect') {
      return res.json({ ok: true, accounts: await verify(baseAccounts(b.base)) });
    }

    if (b.action === 'seal') {
      const accounts = baseAccounts(b.base);
      for (const n of Array.isArray(b.remove) ? b.remove : []) delete accounts[n];
      const add = b.add && typeof b.add === 'object' ? b.add : {};
      for (const [name, token] of Object.entries(add)) {
        if (!NAME_RE.test(name)) throw new Error(`Invalid account name "${name}" (letters, digits, . _ - up to 32).`);
        if (typeof token !== 'string' || token.trim().length < 20) throw new Error(`Token for "${name}" looks too short.`);
        accounts[name] = token.trim();
      }
      if (!Object.keys(accounts).length) throw new Error('Add at least one GitHub token.');
      const checked = await verify(accounts);
      const bad = checked.filter(c => c.error);
      if (bad.length) throw new Error(bad.map(c => `${c.name}: ${c.error}`).join(' | '));
      return res.json({ ok: true, accounts: checked, url: `https://${host}/api/mcp?key=${seal(accounts)}` });
    }

    return res.status(400).json({ ok: false, error: 'Unknown action' });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
};
