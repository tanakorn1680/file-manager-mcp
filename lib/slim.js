'use strict';
// test: edit_file line-insert (branch test/connector-check only)
// Shorter wording for tools/list, to keep the tool list small in the AI's context (it is sent with every chat).
// Only descriptions change: never names, parameters, types, required lists or run(). tools_ext.js falls back to the original wording if this file cannot be loaded.
// The wording of the tools named in DESC / PROPS lives HERE: change it here, not in the tool's own file.
//   slim(tools)            -> same tools with shorter descriptions
//   forProfile(tools, p)   -> p === 'core' leaves out tools that are rarely needed (still callable by name); anything else returns all tools

const SHARED = {
  // property name -> [exact original text, short text]; replaced only when the tool still has exactly that original text
  repo: ['Repository as "owner/name".', 'owner/name'],
  branch: ['Branch name. Optional; the repository default branch is used when omitted.', 'Default: the repository default branch'],
  account: ['GitHub account name (see list_accounts). Optional; the first account is used when omitted.', 'Account name (see list_accounts). Default: the first'],
};

const DESC = {
  search_code: 'Grep a branch: only matching lines come back (file:line). Literal text, or regex=true. queries[] (up to 8) runs several searches in one call; path / glob narrow it. Over many files the repository is downloaded once as an archive (1 API call). Use it before read_file.',
  read_file: 'Read text files. Cheapest: find the place with search_code, then pass start_line/end_line (lines come back numbered). paths[] reads up to 10 files in one call; ranges[] reads up to 20 parts {path, start_line, end_line} of several files; around (with path/paths) returns the lines around each place a text occurs (hit lines are marked N*). Big files come in pieces: pass offset to continue.',
  edit_file: 'Change existing text files without resending them (use instead of write_files for small changes). Give path + edits for one file, or files: [{path, edits}] for several: ONE commit, all or nothing. An edit replaces old_str with new_str (old_str must occur exactly once unless replace_all), or works by line: start_line[/end_line] + new_str replaces lines, insert_after_line + new_str inserts. Line numbers count in the file as it is after the previous edits, so read the lines first and pass expect to catch stale numbers.',
  write_files: 'Create or overwrite files in ONE commit (= one build). Per file: content (text) or base64 (any file, e.g. an image or zip). Parent folders are created. About 4 MB per call at most.',
  list_files: 'List a folder; recursive=true lists everything below path. A big tree is rolled up by folder ("dir/ (N files, size)") to fit limit; use max_depth, path or glob to look closer.',
  list_commits: 'Commits, newest first: short sha, date, author, first line. Narrow with path, author, since / until. Use compare to see what changed.',
  compare: 'What changed between two refs (base and head: branches, tags, SHAs) or in one commit (commit): status, commits, files with +/- counts. patch=true adds the diff of each file (cut). path / glob narrow it.',
  repo_brief: 'Start a task with this ONE call: instruction files (CONTEXT.md, AGENTS.md, CLAUDE.md), top of HANDOFF or README, folder layout, latest builds. Then use search_code / read_file.',
  archive: 'Look inside a build artifact, a release asset or a .zip/.tar.gz in the repository without downloading it into the chat (zip incl. zip64, tar, tar.gz, gz; up to 100 MB). Source: artifact_id (from list_artifacts) | artifact_name (newest; optional run_id) | release_tag (+ asset) | repo_file. action: "list" (files, rolled up by folder), "read" (file/files, start_line/end_line) or "search" (query/queries, like search_code). inner opens an archive nested inside it.',
  list_artifacts: 'Artifacts saved by Actions runs (newest first): id, name, size, run, branch, expiry. Open one with archive.',
  run_workflow: 'Start a workflow by hand (needs "on: workflow_dispatch") and return the new run. workflow = file name (e.g. "build.yml") or id; omit it to list the workflows. Then use list_runs / get_run_log, list_artifacts, archive.',
  rerun_run: 'Run a finished run again (same run id, new attempt). Default: only the failed jobs if it failed, else everything. run_id from list_runs (omit: latest run).',
  get_run_log: 'Why a build failed, in ONE call: run summary, failed jobs and steps, error lines, tail of each failed job log. Defaults to the latest run. Needs Actions read access.',
};

const PROPS = {
  search_code: {
    query: 'Text to find (regex when regex is true)', queries: 'Several texts in one call (up to 8), instead of query',
    path: 'Only under this folder (or this one file)', glob: 'e.g. "*.cpp,*.h" or "src/**/*.c"',
    regex: 'Default false', case_sensitive: 'Default false', context: 'Context lines around a match (0-5, default 0)',
    max_results: 'Matching lines per query (default 40, max 200)', files_only: 'Only the files that match, with counts',
    max_files: 'Only when the archive is not used: max files fetched one by one (default 60, max 600)', max_file_kb: 'Skip bigger files (default 400)',
  },
  read_file: {
    path: 'File path', paths: 'Several files (up to 10), instead of path',
    start_line: 'First line (1-based)', end_line: 'Last line (default start_line + 199)', numbered: 'Number the lines (default true with start_line/end_line)',
    ranges: 'Several line ranges (up to 20); path may be given once at the top level', 'ranges.path': 'File path', 'ranges.start_line': 'First line (1-based)', 'ranges.end_line': 'Last line (default start_line + 199)',
    around: 'Text to find (regex when regex is true) in path/paths: returns the lines around each hit', regex: 'around: regular expression', case_sensitive: 'around: default false',
    context: 'around: lines on each side (0-100, default 15)', max_hits: 'around: hits shown per file (1-20, default 3)',
    offset: 'Character offset to continue from', max_chars: 'Max characters (default 60000, max 200000)',
  },
  edit_file: {
    path: 'File path (single-file form)', edits: 'Applied in order, each on the file as left by the previous one. All or none.',
    'edits.old_str': 'Exact text to replace; must occur exactly once unless replace_all', 'edits.new_str': 'Replacement text ("" deletes)', 'edits.replace_all': 'Replace every occurrence of old_str (default false)',
    'edits.start_line': 'Line form (no old_str): first line to replace (1-based)', 'edits.end_line': 'Line form: last line (default start_line); empty new_str deletes the lines',
    'edits.insert_after_line': 'Line form: insert new_str after this line (0 = top of file)', 'edits.expect': 'Line form, optional: text that must be in the replaced lines (catches stale numbers)',
    files: 'Several files in one commit: [{path, edits}]', 'files.path': 'File path', message: 'Commit message',
  },
  write_files: { message: 'Commit message', files: 'Files to write', 'files.path': 'File path', 'files.content': 'Full file content as text', 'files.base64': 'Instead of content: the file as base64 (binary files)' },
  list_files: {
    path: 'Folder (default: repository root)', recursive: 'All files below path, with sizes', max_depth: 'recursive: folder depth (1 = top level); deeper folders are summed up. Default: deepest that fits limit',
    glob: 'recursive: e.g. "*.java"', limit: 'Max lines (default 300, max 3000)',
  },
  list_commits: {
    branch: 'Branch, tag or SHA to start from (default: default branch)', path: 'Only commits that changed this file or folder', author: 'GitHub login, or author name/email',
    since: 'ISO date, e.g. 2026-11-01', until: 'ISO date', limit: 'Default 20, max 100',
  },
  compare: {
    base: 'Older ref', head: 'Newer ref (default: default branch)', commit: 'One commit instead of base/head (SHA or ref)', path: 'Only under this folder', glob: 'e.g. "*.js,*.css"',
    patch: 'Include the diff of each file (default false)', patch_chars: 'Diff characters per file (default 1500, max 20000)', max_files: 'Files listed (default 100)', page: 'Page of 100 files / commits',
  },
  repo_brief: { files: 'Files to show instead of the defaults', lines: 'Lines per file (default 40, max 200)', max_chars: 'Characters per file (default 6000, max 20000)' },
  archive: {
    action: '"list" (default), "read" or "search"; inferred from file(s) / query', artifact_id: 'From list_artifacts', artifact_name: 'Newest unexpired artifact with this name',
    run_id: 'With artifact_name: that run. Alone: works when the run has one artifact', release_tag: 'Release tag, or "latest"', asset: 'Asset name (part of it is enough; optional if there is one)',
    repo_file: 'Path of a .zip/.tar.gz in the repository', inner: 'Path of an archive inside the archive, to open that one', path: 'Only under this folder of the archive', glob: 'e.g. "*.c,*.h"',
    max_depth: 'list: folder depth (1 = top level)', limit: 'list: max lines (default 300, max 3000)',
    file: 'read: one file (a unique ending or file name is enough)', files: 'read: several files (up to 10)', start_line: 'read: first line (1-based)', end_line: 'read: last line (default start_line + 199)',
    numbered: 'read: number the lines (default true with start_line/end_line)', offset: 'read: character offset', max_chars: 'read: max characters (default 60000, max 200000)',
    query: 'search: text (regex when regex is true)', queries: 'search: several texts (up to 8)', regex: 'search: regular expression', case_sensitive: 'search: default false',
    context: 'search: context lines (0-5, default 0)', max_results: 'search: matching lines per query (default 40, max 200)', files_only: 'search: only the matching files',
    max_file_kb: 'search: skip bigger files (default 400)',
  },
  list_artifacts: { run_id: 'Only this run (from list_runs)', name: 'Exact artifact name', limit: 'Default 20, max 100', include_expired: 'Also expired ones (cannot be downloaded)' },
  run_workflow: { workflow: 'File name, path or id; omit to list the workflows', ref: 'Branch or tag (default: default branch)', inputs: 'Workflow inputs {name: value} (sent as strings, up to 25)' },
  rerun_run: { run_id: 'From list_runs; omit for the latest', failed_only: 'true: failed jobs only; false: all jobs. Default: failed jobs when the run failed', debug: 'Debug logging for this attempt (default false)' },
  get_run_log: { run_id: 'From list_runs; omit for the latest', branch: 'When run_id is omitted: latest run of this branch', tail_lines: 'Log lines per failed job (default 150, max 600)', failed_only: 'Default true; false also shows successful jobs (max 3)' },
};

// The edit objects appear twice in edit_file (edits and files[].edits); the second copy only says "same as edits".
const PATCH = {
  edit_file: schema => {
    const f = schema.properties && schema.properties.files;
    const e = f && f.items && f.items.properties && f.items.properties.edits;
    if (e) f.items.properties.edits = { type: 'array', description: 'Same edit objects as in edits', items: { type: 'object' } };
  },
};

function setDesc(schema, key, text) {
  let node = schema;
  for (const part of key.split('.')) {
    if (node.items) node = node.items;
    const p = node.properties && node.properties[part];
    if (!p) return false;
    node = p;
  }
  node.description = text;
  return true;
}

function slimOne(t) {
  const schema = JSON.parse(JSON.stringify(t.inputSchema || { type: 'object', properties: {} }));   // a copy: the tool's own schema objects are shared
  for (const [k, [orig, short]] of Object.entries(SHARED)) {
    const p = schema.properties && schema.properties[k];
    if (p && p.description === orig) p.description = short;
  }
  for (const [k, text] of Object.entries(PROPS[t.name] || {})) setDesc(schema, k, text);
  if (PATCH[t.name]) PATCH[t.name](schema);
  return { ...t, description: DESC[t.name] || t.description, inputSchema: schema };
}

function slim(tools) {
  return tools.map(slimOne);
}

const LESS_USED = new Set(['create_repo', 'create_release', 'list_releases', 'list_repos', 'list_branches']);

function forProfile(tools, profile) {
  return String(profile || '').toLowerCase() === 'core' ? tools.filter(t => !LESS_USED.has(t.name)) : tools;
}

module.exports = { slim, forProfile, LESS_USED, DESC, PROPS };
