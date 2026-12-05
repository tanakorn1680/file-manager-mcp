'use strict';
// Accounts kept on the server by api/connector.js (the shared Connector URL) are added to the ACCESS_KEY credential,
// so the connector URL in an AI's settings (…/api/mcp?key=ACCESS_KEY) never has to change when an account is added
// or removed on the setup page or in the Android app.
// Optional by design: any problem here leaves the credential exactly as it was without this file.

const { resolveAccounts, unseal, isAdminKey } = require('./auth');
const { createClient, GhError } = require('./gh');
const { storeRepo } = require('./agents');

const BRANCH = 'agents-data';
const FILE = 'connector.key';
const TTL_MS = 30000; // a warm instance asks GitHub for the list at most this often
let cache = null;     // { at, accounts }

/** -> { name: token } kept on the server ({} when none, or when it cannot be read right now) */
async function stored() {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.accounts;
  const token = process.env.GITHUB_TOKEN;
  if (!token) return {};
  try {
    const r = await createClient(token).readFile(storeRepo(), FILE, BRANCH);
    const key = r.buf.toString('utf8').trim();
    const accounts = (key.startsWith('s1.') && unseal(key)) || {};
    cache = { at: Date.now(), accounts };
    return accounts;
  } catch (e) {
    if (e instanceof GhError && e.status === 404) {
      cache = { at: Date.now(), accounts: {} };
      return {};
    }
    return cache ? cache.accounts : {}; // a hiccup: keep the last known list, do not remember the failure
  }
}

/** Like resolveAccounts(key); for the ACCESS_KEY the accounts kept on the server follow the Vercel token. */
async function resolveAny(key) {
  const base = resolveAccounts(key);
  if (!base || !isAdminKey(key)) return base;
  try {
    const extra = await stored();
    const accounts = { ...base.accounts };
    for (const [name, token] of Object.entries(extra)) if (!(name in accounts)) accounts[name] = token;
    return { accounts };
  } catch {
    return base;
  }
}

module.exports = { resolveAny };
