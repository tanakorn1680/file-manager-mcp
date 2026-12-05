'use strict';
// Back end of the "AI Agent" card on the setup page (index.html): list / add (API key only) / remove.
// Auth: the connector URL's key (s1.…) or the ACCESS_KEY, sent as Bearer.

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
      return res.json({ ok: true, providers: A.PROVIDERS, agents: (await A.load(c)).map(A.pub) });
    }
    if (b.action === 'add') {
      const key = String(b.key || '').replace(/[\s"'`]+/g, '');
      if (!b.provider && !A.canDetect(key)) {
        return res.json({ ok: false, needProvider: true, error: 'ดูไม่ออกว่า key เป็นของเจ้าไหน เลือกผู้ให้บริการแล้วกดเพิ่มอีกครั้ง' });
      }
      const p = await A.probe(key, b.provider, b.base);
      const model = A.pickDefault(p.models, p.provider);
      if (!model) throw new Error('ดึงรายชื่อโมเดลของ key นี้ไม่ได้');
      const rec = { provider: p.provider, key, model, models: p.models.slice(0, 40) };
      if (p.provider === 'custom') rec.base = String(b.base).trim();
      const list = await A.load(c);
      const same = list.findIndex(x => x.key === key);
      let name;
      if (same >= 0) {
        list[same] = { ...list[same], ...rec };
        name = list[same].name;
      } else {
        if (list.length >= 12) throw new Error('มี agent ได้ไม่เกิน 12 ตัว');
        name = A.autoName(list, p.provider);
        list.push({ name, role: '', ...rec });
      }
      await A.save(c, list);
      return res.json({ ok: true, added: name, agents: list.map(A.pub) });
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
