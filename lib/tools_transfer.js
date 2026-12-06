'use strict';
// transfer_repo: move a repository to another GitHub account or organization (GitHub's own transfer, POST /repos/{owner}/{repo}/transfer).
// Commits, branches, tags, issues, PRs, releases, wiki, stars, webhooks, deploy keys and Actions secrets stay with the repository.
// If the receiving account is also one of this connector's accounts, the transfer invitation is accepted automatically with that account's token.
// Own file, nothing existing is touched. tools_admin.js loads it in try/catch, so a problem here cannot take the server down.

const { createClient, GhError, assertRepo } = require('./gh');

const MAX_OUT = 100000;
const text = s => ({ content: [{ type: 'text', text: String(s).length > MAX_OUT ? String(s).slice(0, MAX_OUT) + '\n…[output cut]' : String(s) }] });
const S = d => ({ type: 'string', description: d });
const ACCOUNT = S('GitHub account name (see list_accounts) that owns the repository (the sender). Optional; the first account is used when omitted.');
const enc = encodeURIComponent;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const same = (x, y) => String(x).toLowerCase() === String(y).toLowerCase();

const transferRepo = {
  name: 'transfer_repo',
  description: 'Transfer a repository to another GitHub account or organization (GitHub transfer: full history, branches, issues, releases, webhooks and Actions secrets go with it). ' +
    'Needs admin rights on the repository (classic token "repo" scope, or fine-grained Administration = Read and write). ' +
    'To another personal account GitHub emails an invitation that must be accepted within 1 day; if the receiving account is also connected here (list_accounts), ' +
    'it is accepted automatically (or name it with accept_with). To an organization where the sender may create repositories the move is immediate. ' +
    'If the repository is the one this connector is deployed from or stores agents in, confirm=true is required. dry_run=true only checks.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: S('Repository as "owner/name".'),
      new_owner: S('Login of the receiving user or organization.'),
      new_name: S('Optional new repository name (no owner) given while transferring.'),
      accept_with: S('Optional: name of a connected account (see list_accounts) that is the receiver, to accept the invitation with. Found automatically when its login equals new_owner.'),
      dry_run: { type: 'boolean', description: 'true: only check, transfer nothing (default false).' },
      confirm: { type: 'boolean', description: 'true: allow transferring the repository this connector is deployed from or stores agents in.' },
      account: ACCOUNT,
    },
    required: ['repo', 'new_owner'],
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  run: async (c, a, accounts) => {
    accounts = accounts || {};
    const repo = assertRepo(a.repo);
    const slash = repo.indexOf('/');
    const owner = repo.slice(0, slash);
    const name = repo.slice(slash + 1);
    const newOwner = String(a.new_owner == null ? '' : a.new_owner).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(newOwner)) throw new GhError('new_owner must be a GitHub user or organization login', 400);
    if (same(newOwner, owner)) throw new GhError(`${repo} already belongs to ${owner}. Nothing to transfer.`, 400);
    const newName = a.new_name == null || a.new_name === '' ? '' : String(a.new_name).trim();
    if (newName && (!/^[A-Za-z0-9._-]{1,100}$/.test(newName) || newName === '.' || newName === '..' || /\.git$/i.test(newName))) {
      throw new GhError('new_name must be 1-100 characters from letters, digits, ".", "_", "-" (no owner, no spaces, not ending in .git)', 400);
    }
    const finalName = newName || name;
    const dest = `${newOwner}/${finalName}`;

    const info = await c.request(`/repos/${repo}`, { noEtag: true });
    if (info.permissions && info.permissions.admin === false) {
      throw new GhError(`This token has no admin rights on ${repo}, so it cannot be transferred. Use the account that owns it with a classic token ("repo" scope) or a fine-grained token with Administration = Read and write.`, 403);
    }

    let target;
    try { target = await c.request(`/users/${enc(newOwner)}`, { noEtag: true }); }
    catch (e) { if (e && e.status === 404) throw new GhError(`GitHub user or organization "${newOwner}" does not exist`, 404); throw e; }

    let taken = false;
    try { await c.request(`/repos/${dest}`, { noEtag: true }); taken = true; } catch (e) { if (!(e && e.status === 404)) throw e; }
    if (taken) throw new GhError(`${dest} already exists (or is visible to this token). Pick another new_name or remove it first.`, 409);

    const inUse = [process.env.AGENTS_STORE, process.env.VERCEL_GIT_REPO_OWNER && process.env.VERCEL_GIT_REPO_SLUG ? `${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}` : '']
      .filter(Boolean).some(x => same(x, repo));
    const warn = inUse ? `\nNote: ${repo} is the repository this connector is deployed from or stores agents.enc in. After the transfer, update AGENTS_STORE (if set) and the Vercel Git link, then redeploy; the agent store token must also reach ${dest}.` : '';

    // Which connected account is the receiver?
    let recipient = null;
    if (a.accept_with) {
      if (!accounts[a.accept_with]) throw new GhError(`Unknown account "${a.accept_with}" in accept_with. Available: ${Object.keys(accounts).join(', ')}`, 400);
      recipient = a.accept_with;
    } else if (target.type === 'User') {
      for (const [n, tok] of Object.entries(accounts)) {
        try {
          const u = await createClient(tok).request('/user', { noEtag: true });
          if (u && u.login && same(u.login, newOwner)) { recipient = n; break; }
        } catch (e) { /* that account's token is not usable: skip */ }
      }
    }

    const plan = `${repo} (${info.private ? 'private' : 'public'}) -> ${dest} [${target.type}]. ` +
      (recipient ? `Receiver is the connected account "${recipient}": the invitation will be accepted automatically.` : (target.type === 'User' ? 'The receiver must accept the invitation from GitHub\'s email within 1 day.' : 'Organization: the move is immediate if the sender may create repositories there, otherwise an owner must accept.'));
    if (a.dry_run) return text(`Dry run, nothing transferred: ${plan}${warn}`);
    if (inUse && !a.confirm) throw new GhError(`${repo} is the repository this connector is deployed from or stores agents.enc in. Transferring it can break the deployment and the agent store. Call again with confirm=true if you want that.`, 409);

    try {
      await c.request(`/repos/${repo}/transfer`, { method: 'POST', body: { new_owner: newOwner, ...(newName ? { new_name: newName } : {}) } });
    } catch (e) {
      if (e instanceof GhError && [403, 404, 422].includes(e.status)) {
        throw new GhError(`${e.message}. Transferring ${repo} needs admin rights on it (classic token "repo" scope, or fine-grained Administration = Read and write) and the receiver must be allowed to take it (same name must not exist there).`, e.status);
      }
      throw e;
    }

    // Accept with the receiver's token when we have it.
    let accepted = false;
    let acceptNote = '';
    if (recipient) {
      const rc = createClient(accounts[recipient]);
      for (let i = 0; i < 4 && !accepted; i++) {
        if (i) await sleep(1500);
        let inv = [];
        try { inv = await rc.request('/user/repository_invitations', { noEtag: true }); }
        catch (e) { acceptNote = `Could not list invitations with "${recipient}": ${e && e.message}`; break; }
        const m = (Array.isArray(inv) ? inv : []).find(x => x && x.repository && (same(x.repository.full_name, repo) || same(x.repository.full_name, dest)));
        if (m) {
          try { await rc.request(`/user/repository_invitations/${m.id}`, { method: 'PATCH' }); accepted = true; }
          catch (e) { acceptNote = `Found the invitation but accepting failed: ${e && e.message}`; break; }
        }
      }
    }

    // Where is it now?
    let landed = null;
    for (let i = 0; i < 3 && !landed; i++) {
      if (i) await sleep(1200);
      try { landed = await c.request(`/repos/${dest}`, { noEtag: true }); } catch (e) { if (!(e && e.status === 404)) break; }
    }
    if (landed && same(landed.owner && landed.owner.login, newOwner)) {
      return text(`Transferred ${repo} -> ${landed.full_name}${accepted ? ' (invitation accepted with "' + recipient + '")' : ''}.\nhttps://github.com/${landed.full_name}\nHistory, branches, issues, releases, webhooks and Actions secrets moved with it. GitHub redirects the old URL.${warn}`);
    }
    return text(`Transfer of ${repo} -> ${dest} started and is waiting for the receiver.\n` +
      (acceptNote ? acceptNote + '\n' : '') +
      (target.type === 'User' ? `${newOwner} must open the email from GitHub (or https://github.com/${newOwner}?tab=repositories notifications) and accept within 1 day; after that the repository appears at https://github.com/${dest}.` : `An owner of ${newOwner} must accept it on GitHub.`) + warn);
  },
};

module.exports = { TOOLS: [transferRepo] };
