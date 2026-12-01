'use strict';
// Access control for the MCP endpoint and the setup page.
//
// Two kinds of credential are accepted:
//   1. ACCESS_KEY itself        -> uses the GITHUB_TOKEN environment variable
//   2. a sealed string "s1.…"   -> GitHub tokens encrypted (AES-256-GCM) with a key derived from ACCESS_KEY.
//      Nothing is stored on the server: the connector URL *is* the stored token. Changing ACCESS_KEY revokes
//      every sealed URL at once.

const crypto = require('crypto');

const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const sleep = ms => new Promise(r => setTimeout(r, ms));

function accessKey() {
  const k = process.env.ACCESS_KEY;
  return k && k.length >= 16 ? k : null;
}

function sealKey() {
  return Buffer.from(crypto.hkdfSync('sha256', accessKey(), 'gh-mcp-salt', 'gh-mcp-seal-v1', 32));
}

function seal(accounts) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify({ v: 1, a: accounts }), 'utf8'), c.final()]);
  return 's1.' + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64url');
}

function unseal(str) {
  try {
    const raw = Buffer.from(String(str).slice(3), 'base64url');
    if (raw.length < 29) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', sealKey(), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const json = Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
    const o = JSON.parse(json);
    if (!o || o.v !== 1 || !o.a || typeof o.a !== 'object') return null;
    return o.a;
  } catch {
    return null;
  }
}

/** Accepts a bare key or a whole connector URL with ?key=… and returns just the key. */
function extractKey(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  const m = /[?&]key=([^&#\s]+)/.exec(s);
  if (m) {
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
  }
  return s;
}

function keyFromRequest(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (m) return m[1].trim();
  const q = req.query && req.query.key;
  return (Array.isArray(q) ? q[0] : q) || '';
}

function isAdminKey(key) {
  return !!key && !!accessKey() && !String(key).startsWith('s1.') && safeEqual(key, accessKey());
}

/** -> { accounts: { name: token } } or null when the credential is not valid. */
function resolveAccounts(key) {
  if (!accessKey() || !key) return null;
  if (String(key).startsWith('s1.')) {
    const a = unseal(key);
    return a ? { accounts: a } : null;
  }
  if (isAdminKey(key)) {
    const t = process.env.GITHUB_TOKEN;
    return { accounts: t ? { default: t } : {} };
  }
  return null;
}

module.exports = { accessKey, seal, unseal, extractKey, keyFromRequest, isAdminKey, resolveAccounts, sleep };
