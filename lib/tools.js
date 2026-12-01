'use strict';
// The tools the AI can call. Deliberately NOT included: deleting repositories, changing visibility, deleting releases
// or release assets.

const { createClient, GhError, assertRepo } = require('./gh');

const MAX_OUT = 100000;
const text = s => ({ content: [{ type: 'text', text: String(s).length > MAX_OUT ? String(s).slice(0, MAX_OUT) + '\n…[output cut]' : String(s) }] });
const fail = s => ({ content: [{ type: 'text', text: 'Error: ' + s }], isError: true });
const kb = n => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B');

const S = (description) => ({ type: 'string', description });
const ACCOUNT = { account: S('GitHub account name (see list_accounts). Optional; the first account is used when omitted.') };
const REPO = { repo: S('Repository as "owner/name".') };
const BRANCH = { branch: S('Branch name. Optional; the repository default branch is used when omitted.') };
const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const WR = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const DEL = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const tool = (name, description, props, required, annotations, run) => ({
  name,
  description,
  inputSchema: { type: 'object', properties: { ...props, ...ACCOUNT }, required: required || [] },
  annotations,
  run,
});

const TOOLS = [
  tool('list_accounts', 'List the GitHub accounts available to this connector and the login each token belongs to.', {}, [], RO,
    async (c, a, accounts) => {
      const lines = [];
      for (const [name, token] of Object.entries(accounts)) {
        try {
          const w = await createClient(token).whoami();
          lines.push(`${name}: ${w.login}${w.scopes ? '  scopes: ' + w.scopes : ''}`);
        } catch (e) {
          lines.push(`${name}: (token error: ${e.message})`);
        }
      }
      return text(lines.join('\n') || '(no accounts)');
    }),

  tool('list_repos', 'List repositories the token can access, most recently updated first. Use query to filter by name or description.',
    { query: S('Filter: text contained in the repo name or description.'), limit: { type: 'integer', description: 'Max rows (default 100, max 500).' } }, [], RO,
    async (c, a) => {
      const r = await c.listRepos({ query: a.query, limit: a.limit });
      const rows = r.repos.map(x => `${x.full_name}  ${x.private ? 'private' : 'public'}  default:${x.default_branch}  updated:${String(x.updated_at).slice(0, 10)}${x.fork ? '  fork' : ''}${x.archived ? '  archived' : ''}${x.description ? '  — ' + String(x.description).slice(0, 80) : ''}`);
      return text(`${r.repos.length} repo(s) (scanned ${r.scanned})\n` + rows.join('\n'));
    }),

  tool('create_repo', 'Create a new repository under the token owner. Private and initialised with a README by default.',
    { name: S('Repository name.'), description: S('Optional description.'), private: { type: 'boolean', description: 'Default true.' }, auto_init: { type: 'boolean', description: 'Create an initial commit with a README. Default true (needed before files can be written).' } },
    ['name'], WR,
    async (c, a) => {
      const r = await c.createRepo({ name: a.name, description: a.description, isPrivate: a.private, autoInit: a.auto_init });
      return text(`Created ${r.full_name} (${r.private ? 'private' : 'public'}), default branch ${r.default_branch}\n${r.html_url}`);
    }),

  tool('list_branches', 'List the branches of a repository and show which one is the default.', { ...REPO }, ['repo'], RO,
    async (c, a) => {
      const r = await c.listBranches(assertRepo(a.repo));
      return text(`default: ${r.default}\n` + r.branches.join('\n'));
    }),

  tool('create_branch', 'Create a branch from another branch (default: the default branch) or from a commit SHA.',
    { ...REPO, branch: S('Name of the new branch.'), from: S('Source branch or 40-char commit SHA. Optional.') }, ['repo', 'branch'], WR,
    async (c, a) => {
      const r = await c.createBranch(assertRepo(a.repo), a.branch, a.from);
      return text(`Created branch ${r.branch} from ${r.from} (${r.sha.slice(0, 7)})`);
    }),

  tool('list_files', 'List a folder, or with recursive=true every file under a path in one call (best way to see a project structure).',
    { ...REPO, path: S('Folder path. Empty or omitted = repository root.'), ...BRANCH, recursive: { type: 'boolean', description: 'List all files below the path, with sizes.' } }, ['repo'], RO,
    async (c, a) => {
      const r = await c.listFiles(assertRepo(a.repo), a.path, a.branch, !!a.recursive);
      if (r.single) return text(`${r.single.path} is a ${r.single.type} (${kb(r.single.size || 0)}). Use read_file.`);
      if (r.recursive) {
        const lines = r.entries.slice(0, 3000).map(e => `${e.path} (${kb(e.size || 0)})`);
        return text(`branch ${r.branch}, ${r.entries.length} file(s)${r.truncated ? ' — LIST TRUNCATED by GitHub, narrow the path' : ''}\n` + lines.join('\n'));
      }
      return text(`branch ${r.branch}\n` + r.items.map(i => (i.type === 'dir' ? `[dir]  ${i.name}/` : `       ${i.name} (${kb(i.size || 0)})`)).join('\n'));
    }),

  tool('read_file', 'Read a text file. Large files are returned in pieces: pass offset to continue where the previous call stopped.',
    { ...REPO, path: S('File path.'), ...BRANCH, offset: { type: 'integer', description: 'Character offset to start from (default 0).' }, max_chars: { type: 'integer', description: 'Max characters to return (default 60000, max 200000).' } },
    ['repo', 'path'], RO,
    async (c, a) => {
      const r = await c.readFile(assertRepo(a.repo), a.path, a.branch);
      if (r.buf.includes(0)) return text(`${r.path} is a binary file (${kb(r.buf.length)}); it cannot be shown as text.`);
      const all = r.buf.toString('utf8');
      const off = Math.max(parseInt(a.offset, 10) || 0, 0);
      const max = Math.min(Math.max(parseInt(a.max_chars, 10) || 60000, 1000), 200000);
      const part = all.slice(off, off + max);
      const end = off + part.length;
      return text(part + (end < all.length ? `\n\n[showing characters ${off}-${end} of ${all.length}; call again with offset=${end} for the rest]` : ''));
    }),

  tool('write_files', 'Create or overwrite one or more TEXT files in a single commit (one commit = one build). Content is plain text, no base64. Parent folders are created automatically.',
    { ...REPO, ...BRANCH, files: { type: 'array', description: 'Files to write.', items: { type: 'object', properties: { path: S('File path.'), content: S('Full new file content as plain text.') }, required: ['path', 'content'] } }, message: S('Commit message.') },
    ['repo', 'files'], WR,
    async (c, a) => {
      const r = await c.writeFiles(assertRepo(a.repo), a.branch, a.files, a.message);
      return text(`Committed ${r.count} file(s) to ${a.repo}@${r.branch}\nhttps://github.com/${a.repo}/commit/${r.sha}`);
    }),

  tool('delete_files', 'Delete files and/or whole folders in a single commit. Fails without deleting anything if any path does not exist.',
    { ...REPO, ...BRANCH, paths: { type: 'array', items: { type: 'string' }, description: 'File or folder paths to delete.' }, message: S('Commit message.') }, ['repo', 'paths'], DEL,
    async (c, a) => {
      const r = await c.deleteFiles(assertRepo(a.repo), a.branch, a.paths, a.message);
      return text(`Deleted ${r.deleted} file(s) from ${a.repo}@${r.branch}\nhttps://github.com/${a.repo}/commit/${r.sha}`);
    }),

  tool('move_file', 'Rename or move a file or a whole folder in a single commit (binary files are kept intact). Fails if the destination exists.',
    { ...REPO, ...BRANCH, from: S('Current path.'), to: S('New path.'), message: S('Commit message.') }, ['repo', 'from', 'to'], WR,
    async (c, a) => {
      const r = await c.moveFile(assertRepo(a.repo), a.branch, a.from, a.to, a.message);
      return text(`Moved ${r.moved} file(s) in ${a.repo}@${r.branch}\nhttps://github.com/${a.repo}/commit/${r.sha}`);
    }),

  tool('list_releases', 'List releases of a repository with their assets.', { ...REPO, limit: { type: 'integer', description: 'Default 20.' } }, ['repo'], RO,
    async (c, a) => {
      const rs = await c.listReleases(assertRepo(a.repo), a.limit);
      if (!rs.length) return text('No releases.');
      return text(rs.map(r => `${r.tag_name}  "${r.name || ''}"${r.draft ? '  draft' : ''}${r.prerelease ? '  prerelease' : ''}  ${String(r.published_at || r.created_at).slice(0, 10)}  ${r.html_url}` +
        (r.assets || []).map(x => `\n    - ${x.name} (${kb(x.size)}, ${x.download_count} downloads)`).join('')).join('\n'));
    }),

  tool('create_release', 'Create a release (and its tag if it does not exist yet). Assets cannot be uploaded through this connector.',
    { ...REPO, tag: S('Tag name, e.g. v1.2.0.'), name: S('Release title. Defaults to the tag.'), body: S('Release notes.'), target: S('Branch or commit the tag is created from. Defaults to the default branch.'), draft: { type: 'boolean' }, prerelease: { type: 'boolean' } },
    ['repo', 'tag'], WR,
    async (c, a) => {
      const r = await c.createRelease(assertRepo(a.repo), a);
      return text(`Created release ${r.tag_name}${r.draft ? ' (draft)' : ''}\n${r.html_url}`);
    }),

  tool('list_runs', 'List recent GitHub Actions workflow runs (newest first).',
    { ...REPO, branch: S('Only runs of this branch.'), status: S('Filter, e.g. completed, in_progress, queued, failure, success.'), limit: { type: 'integer', description: 'Default 10, max 50.' } }, ['repo'], RO,
    async (c, a) => {
      const rs = await c.listRuns(assertRepo(a.repo), a);
      if (!rs.length) return text('No workflow runs.');
      return text(rs.map(r => `#${r.run_number} id:${r.id}  ${r.status}${r.conclusion ? '/' + r.conclusion : ''}  ${r.name}  ${r.head_branch}  ${String(r.head_sha).slice(0, 7)}  ${r.event}  ${String(r.created_at).replace('T', ' ').slice(0, 16)}  "${String(r.display_title || '').slice(0, 70)}"`).join('\n'));
    }),

  tool('get_run_log', 'Explain why a build failed in ONE call: run summary, failed jobs and steps, extracted error lines, and the last lines of each failed job log. Defaults to the latest run. Needs a token with Actions read access.',
    { ...REPO, run_id: S('Run id from list_runs. Omit for the latest run.'), branch: S('When run_id is omitted: latest run of this branch.'), tail_lines: { type: 'integer', description: 'Log lines to show per failed job (default 150, max 600).' }, failed_only: { type: 'boolean', description: 'Default true. Set false to include successful jobs too (max 3 jobs).' } },
    ['repo'], RO,
    async (c, a) => text(await c.runReport(assertRepo(a.repo), { runId: a.run_id, branch: a.branch, tail: a.tail_lines, failedOnly: a.failed_only })))
];

/** -> MCP tool result, or null when there is no such tool. */
async function callTool(name, args, accounts) {
  const t = TOOLS.find(x => x.name === name);
  if (!t) return null;
  try {
    const names = Object.keys(accounts);
    if (!names.length) return fail('No GitHub token is configured. Set GITHUB_TOKEN in Vercel, or use a connector URL created on the setup page.');
    const a = args && typeof args === 'object' ? args : {};
    const accName = a.account || names.find(n => typeof a.repo === 'string' && n.toLowerCase() === a.repo.split('/')[0].trim().toLowerCase()) || names[0];   // no account given: the one named like the repo owner, else the first
    if (!accounts[accName]) return fail(`Unknown account "${accName}". Available: ${names.join(', ')}`);
    return await t.run(createClient(accounts[accName]), a, accounts);
  } catch (e) {
    return fail(e instanceof GhError ? e.message : 'Unexpected error: ' + (e && e.message));
  }
}

module.exports = { TOOLS, callTool };
