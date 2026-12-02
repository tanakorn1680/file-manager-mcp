'use strict';
// Large-file helpers for AI agents.
// Problem: write_files is limited to ~4 MB of request payload. When an AI needs to write
// a 50–500 KB+ file, the tool-call JSON itself can hit gateway / Vercel / MCP limits and
// get truncated or rejected.
//
// Solution (multi-call, each call stays small):
//   1. write_file_chunk  → write ordered pieces under .ai-tmp/<id>/
//   2. assemble_file     → concatenate the pieces into the final path, one commit, then clean up
//
// This lets the AI reliably restore or create large source files through the connector.

const { GhError, assertRepo, cleanPath } = require('./gh');

const MAX_OUT = 100000;
const text = s => ({ content: [{ type: 'text', text: String(s).length > MAX_OUT ? String(s).slice(0, MAX_OUT) + '\n…[output cut]' : String(s) }] });
const S = d => ({ type: 'string', description: d });
const I = d => ({ type: 'integer', description: d });
const B = d => ({ type: 'boolean', description: d });
const REPO = { repo: S('Repository as "owner/name".') };
const BRANCH = { branch: S('Branch name. Optional; the repository default branch is used when omitted.') };
const ACCOUNT = { account: S('GitHub account name (see list_accounts). Optional; the first account is used when omitted.') };
const WR = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const tool = (name, description, props, required, annotations, run) => ({
  name, description, inputSchema: { type: 'object', properties: { ...props, ...ACCOUNT }, required }, annotations, run,
});

const TMP_PREFIX = '.ai-tmp/';

function tmpDir(id) {
  const safe = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  if (!safe) throw new GhError('chunk_id must be a short alphanumeric id (e.g. "engine" or "v13")', 400);
  return TMP_PREFIX + safe;
}

function partPath(id, index) {
  const n = Number(index);
  if (!Number.isInteger(n) || n < 0 || n > 9999) throw new GhError('index must be an integer 0–9999', 400);
  return `${tmpDir(id)}/part-${String(n).padStart(4, '0')}`;
}

// ── write_file_chunk ──
const writeFileChunk = tool('write_file_chunk',
  'Write one ordered chunk of a large file. Use this when the full content is too big for a single write_files call (~4 MB request limit). ' +
  'Call this several times with the same chunk_id and increasing index (0, 1, 2, …). Each call is a separate small commit. ' +
  'When all chunks are written, call assemble_file to concatenate them into the final path and delete the temporary parts.',
  {
    ...REPO, ...BRANCH,
    chunk_id: S('Short id shared by all chunks of this file (e.g. "engine" or "report-v2"). Used as folder name under .ai-tmp/.'),
    index: I('0-based order of this chunk (0, 1, 2, …). Must be unique per chunk_id.'),
    content: S('Text content of this chunk (keep each chunk comfortably under ~100–200 KB).'),
    base64: S('Alternative to content: this chunk as base64 (for binary data).'),
    message: S('Commit message for this chunk (optional).'),
  }, ['repo', 'chunk_id', 'index'], WR,
  async (c, a) => {
    const repo = assertRepo(a.repo);
    if (a.content === undefined && a.base64 === undefined) throw new GhError('give content or base64', 400);
    if (a.content !== undefined && a.base64 !== undefined) throw new GhError('give content or base64, not both', 400);

    const path = partPath(a.chunk_id, a.index);
    const files = [{ path, content: a.content, base64: a.base64 }];
    const msg = a.message || `ai-tmp chunk ${a.chunk_id} #${a.index}`;
    const r = await c.writeFiles(repo, a.branch, files, msg);
    return text(`Wrote chunk ${a.index} of "${a.chunk_id}" → ${path}\nhttps://github.com/${repo}/commit/${r.sha}\n\nWhen finished, call assemble_file with the same chunk_id and the final path.`);
  });

// ── assemble_file ──
const assembleFile = tool('assemble_file',
  'Concatenate previously written chunks (from write_file_chunk) into one final file and remove the temporary parts. ' +
  'All chunks for the given chunk_id are read in index order, joined, and written to path in a single commit. ' +
  'This is the recommended way for an AI to create or restore large source files through the connector.',
  {
    ...REPO, ...BRANCH,
    chunk_id: S('The same chunk_id used with write_file_chunk.'),
    path: S('Final destination path in the repository (e.g. "engine.py").'),
    message: S('Commit message for the final assembled file.'),
    keep_tmp: B('If true, leave the temporary chunk files in place (default false = delete them).'),
    encoding: S('How to join: "utf8" (default, text) or "binary" (treat chunks as raw bytes via base64 parts).'),
  }, ['repo', 'chunk_id', 'path'], WR,
  async (c, a) => {
    const repo = assertRepo(a.repo);
    const id = String(a.chunk_id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    if (!id) throw new GhError('chunk_id is required', 400);
    const dest = cleanPath(a.path, 'path');
    if (!dest) throw new GhError('path is required', 400);

    const dir = tmpDir(id);
    // List temporary parts
    let entries;
    try {
      const tree = await c.listFiles(repo, dir, a.branch, { recursive: false });
      entries = (tree && tree.files) || tree || [];
    } catch (e) {
      throw new GhError(`Cannot list temporary chunks under ${dir}: ${e.message}. Did you write any chunks with write_file_chunk?`, 400);
    }

    const partRe = /^part-(\d{4})$/;
    const parts = [];
    for (const e of entries) {
      const name = (e.path || e.name || e).split('/').pop();
      const m = name && name.match(partRe);
      if (m) parts.push({ index: parseInt(m[1], 10), path: `${dir}/${name}` });
    }
    parts.sort((x, y) => x.index - y.index);

    if (!parts.length) throw new GhError(`No chunks found under ${dir}. Write some with write_file_chunk first.`, 400);

    // Read all chunks in order
    const buffers = [];
    for (const p of parts) {
      const f = await c.readFile(repo, p.path, a.branch);
      buffers.push(f.buf || Buffer.from(f.content || '', 'utf8'));
    }

    const isBinary = (a.encoding || 'utf8') === 'binary';
    const finalBuf = Buffer.concat(buffers);
    const files = [];

    if (isBinary) {
      files.push({ path: dest, base64: finalBuf.toString('base64') });
    } else {
      files.push({ path: dest, content: finalBuf.toString('utf8') });
    }

    // Optionally delete the temporary parts in the same commit
    if (!a.keep_tmp) {
      for (const p of parts) {
        files.push({ path: p.path, content: null }); // null / missing content signals delete in some implementations; we handle via delete after
      }
    }

    const msg = a.message || `Assemble large file ${dest} from ${parts.length} chunk(s) (${id})`;

    // Write the final file first
    const r = await c.writeFiles(repo, a.branch, [{ path: dest, content: isBinary ? undefined : finalBuf.toString('utf8'), base64: isBinary ? finalBuf.toString('base64') : undefined }], msg);

    // Clean up temps in a second small commit if requested (safer than mixing delete + write in one call if the client does not support delete-in-writeFiles)
    let cleanupMsg = '';
    if (!a.keep_tmp) {
      try {
        // Prefer a dedicated delete if available; otherwise write empty or use delete_files tool path
        if (typeof c.deleteFiles === 'function') {
          await c.deleteFiles(repo, a.branch, parts.map(p => p.path), `cleanup ai-tmp chunks for ${id}`);
          cleanupMsg = `\nTemporary chunks under ${dir} deleted.`;
        } else {
          // Fallback: leave a note; user / later call can delete
          cleanupMsg = `\nNote: temporary chunks left under ${dir} (delete_files not available on this client). You may delete them later.`;
        }
      } catch (e) {
        cleanupMsg = `\nCleanup warning: ${e.message}`;
      }
    }

    return text(`Assembled ${dest} from ${parts.length} chunk(s) (${finalBuf.length} bytes)\nhttps://github.com/${repo}/commit/${r.sha}${cleanupMsg}`);
  });

module.exports = { TOOLS: [writeFileChunk, assembleFile] };
