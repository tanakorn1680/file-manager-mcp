'use strict';
// Back end of the Agents page (/agents.html): list / models / add / remove agents.
// Auth: the connector URL's key (s1.… from the setup page) or the ACCESS_KEY, sent as Bearer.

const { accessKey, keyFromRequest, resolveAccounts, sleep } = require('../lib/auth');
const { createClient } = require('../lib/gh');
const A = require('../lib/agents');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, error: 'POST only' });
  }
  if (!accessKey()) return res.status(500).json({ ok: false, error: 'ACCESS_KEY is not set on the server (at least 16 characters).' });
  const auth = resolveAccounts(keyFromRequest(req));
  if (!auth) {
    await sleep(400);
    return res.status(401).json({ ok: false, error: 'Wrong key' });
  }
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  b = b || {};

  try {
    const names = Object.keys(auth.accounts);
    if (!names.length) throw new Error('No GitHub token in this key (set GITHUB_TOKEN in Vercel, or use a connector URL from the setup page).');
    const acc = b.account || names[0];
    if (!auth.accounts[acc]) throw new Error(`Unknown account "${acc}". Available: ${names.join(', ')}`);
    const c = createClient(auth.accounts[acc]);

    if (b.action === 'list') {
      return res.json({ ok: true, store: A.storeRepo(), accounts: names, providers: A.PROVIDERS, agents: (await A.load(c)).map(A.pub) });
    }
    if (b.action === 'models') {
      const r = await A.probe(b.key, b.provider, b.base);
      return res.json({ ok: true, provider: r.provider, models: r.models });
    }
    if (b.action === 'add') {
      const name = String(b.name || '').trim();
      if (!A.NAME_RE.test(name)) throw new Error('ชื่อ 1-24 ตัว (ตัวอักษร ตัวเลข _ . -) ห้ามเว้นวรรค');
      const model = String(b.model || '').trim();
      if (!model) throw new Error('ต้องเลือกโมเดล');
      const key = String(b.key || '').trim();
      const p = await A.probe(key, b.provider, b.base);
      const agent = { name, provider: p.provider, model, key, role: String(b.role || '').trim().slice(0, 200) };
      if (p.provider === 'custom') agent.base = String(b.base).trim();
      const list = await A.load(c);
      const i = list.findIndex(x => x.name.toLowerCase() === name.toLowerCase());
      if (i >= 0) list[i] = agent;
      else if (list.length >= 12) throw new Error('มี agent ได้ไม่เกิน 12 ตัว');
      else list.push(agent);
      await A.save(c, list);
      return res.json({ ok: true, agents: list.map(A.pub) });
    }
    if (b.action === 'remove') {
      const list = await A.load(c);
      const next = list.filter(x => x.name.toLowerCase() !== String(b.name || '').trim().toLowerCase());
      if (next.length === list.length) throw new Error('ไม่พบ agent นี้');
      await A.save(c, next);
      return res.json({ ok: true, agents: next.map(A.pub) });
    }
    return res.status(400).json({ ok: false, error: 'Unknown action' });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
};
