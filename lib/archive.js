'use strict';
// Reads an archive that is already in memory (no dependencies, zlib only): .zip (also zip64), .tar, .tar.gz / .tgz and a single .gz file.
//   openArchive(buf, name) -> { kind, entries: [{ path, size }], read(entry, maxBytes) -> Buffer }
// A path never starts with "/" or "./"; folders are not listed. read() refuses to unpack more than maxBytes (zip bombs).

const zlib = require('zlib');
const { GhError } = require('./gh');

const MAX_UNPACKED = 256 * 1048576;   // a .tar.gz / .gz that unpacks to more than this is refused
const U32 = 0xffffffff;

const cstr = (b, start, len) => {
  const end = b.indexOf(0, start);
  return b.toString('utf8', start, end === -1 || end > start + len ? start + len : end);
};
const clean = p => String(p).replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '');

// ── tar ──
function parsePax(data) {
  const out = {};
  let p = 0;
  while (p < data.length) {
    const sp = data.indexOf(0x20, p);
    if (sp === -1) break;
    const len = parseInt(data.toString('latin1', p, sp), 10);
    if (!(len > 0)) break;
    const rec = data.toString('utf8', sp + 1, p + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    p += len;
  }
  return out;
}

function isTar(b) {
  if (b.length < 512) return false;
  if (b.toString('latin1', 257, 262) === 'ustar') return true;
  const stored = parseInt(cstr(b, 148, 8).trim(), 8);
  if (!Number.isFinite(stored)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : b[i];
  return sum === stored;
}

/** Regular files of an unpacked tar as { path, data } (pax and GNU long names, ustar prefix). */
function* tarEntries(buf) {
  let off = 0, pax = null, longName = null;
  while (off + 512 <= buf.length) {
    if (buf[off] === 0) break;
    let name = cstr(buf, off, 100);
    const size = parseInt(cstr(buf, off + 124, 12).trim() || '0', 8) || 0;
    const type = String.fromCharCode(buf[off + 156] || 48);
    if (buf.toString('latin1', off + 257, off + 263) === 'ustar\0') {   // POSIX ustar only: the old GNU format uses these bytes for other things
      const prefix = cstr(buf, off + 345, 155);
      if (prefix) name = prefix + '/' + name;
    }
    const start = off + 512;
    const data = buf.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
    if (type === 'x') { pax = parsePax(data); continue; }
    if (type === 'g') continue;
    if (type === 'L') { longName = cstr(data, 0, data.length); continue; }
    if (pax && pax.path) name = pax.path;
    if (longName) name = longName;
    pax = null; longName = null;
    if (type !== '0') continue;
    yield { path: clean(name), data };
  }
}

function tarArchive(raw) {
  const entries = [];
  for (const f of tarEntries(raw)) if (f.path && !f.path.endsWith('/')) entries.push({ path: f.path, size: f.data.length, data: f.data });
  return { kind: 'tar', entries, read: e => e.data };
}

function gunzip(buf) {
  try {
    return zlib.gunzipSync(buf, { maxOutputLength: MAX_UNPACKED });
  } catch (e) {
    if (e && e.code === 'ERR_BUFFER_TOO_LARGE') throw new GhError(`the archive unpacks to more than ${MAX_UNPACKED / 1048576} MB`, 413);
    throw new GhError('cannot unpack the gzip data: ' + (e && e.message), 400);
  }
}

// ── zip ──
function findEocd(buf) {
  for (let i = buf.length - 22, min = Math.max(0, buf.length - 22 - 65535); i >= min; i--) if (buf.readUInt32LE(i) === 0x06054b50) return i;
  return -1;
}

function openZip(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new GhError('not a valid zip file (no end-of-central-directory record; the download may be incomplete)', 400);
  let total = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOff === U32) {                               // zip64
    const loc = eocd - 20;
    if (loc >= 0 && buf.readUInt32LE(loc) === 0x07064b50) {
      const z = Number(buf.readBigUInt64LE(loc + 8));
      if (z + 56 <= buf.length && buf.readUInt32LE(z) === 0x06064b50) {
        total = Number(buf.readBigUInt64LE(z + 32));
        cdOff = Number(buf.readBigUInt64LE(z + 48));
      }
    }
  }
  const entries = [];
  let p = cdOff;
  for (let n = 0; n < total && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    let csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24), lho = buf.readUInt32LE(p + 42);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    if (usize === U32 || csize === U32 || lho === U32) {
      for (let q = p + 46 + nl, qe = q + el; q + 4 <= qe;) {
        const id = buf.readUInt16LE(q), sz = buf.readUInt16LE(q + 2);
        if (id === 1) {                                                  // zip64 extra: only the fields that were 0xFFFFFFFF, in this order
          let r = q + 4;
          if (usize === U32) { usize = Number(buf.readBigUInt64LE(r)); r += 8; }
          if (csize === U32) { csize = Number(buf.readBigUInt64LE(r)); r += 8; }
          if (lho === U32) { lho = Number(buf.readBigUInt64LE(r)); }
          break;
        }
        q += 4 + sz;
      }
    }
    p += 46 + nl + el + cl;
    const path = clean(name);
    if (!path || path.endsWith('/')) continue;
    entries.push({ path, size: usize, csize, method, flags, lho });
  }
  return {
    kind: 'zip',
    entries,
    read(e, maxBytes) {
      const max = Math.max(maxBytes || 64 * 1048576, 1);
      if (e.flags & 1) throw new GhError(`${e.path} is encrypted; encrypted zip files are not supported`, 400);
      if (e.size > max) throw new GhError(`${e.path} is ${e.size} bytes unpacked, over the limit of ${max}`, 413);
      if (e.size === 0) return Buffer.alloc(0);
      if (e.lho + 30 > buf.length || buf.readUInt32LE(e.lho) !== 0x04034b50) throw new GhError(`corrupt zip: bad local header for ${e.path}`, 400);
      const start = e.lho + 30 + buf.readUInt16LE(e.lho + 26) + buf.readUInt16LE(e.lho + 28);
      const data = buf.subarray(start, start + e.csize);
      if (e.method === 0) return data;
      if (e.method !== 8) throw new GhError(`${e.path}: zip compression method ${e.method} is not supported`, 400);
      try {
        return zlib.inflateRawSync(data, { maxOutputLength: max });
      } catch (err) {
        if (err && err.code === 'ERR_BUFFER_TOO_LARGE') throw new GhError(`${e.path} unpacks to more than ${max} bytes`, 413);
        throw new GhError(`cannot unpack ${e.path}: ${err && err.message}`, 400);
      }
    },
  };
}

/** Detects the format from the bytes: gzip (tar.gz or one file), tar, zip. */
function openArchive(buf, name) {
  if (!buf || buf.length < 4) throw new GhError('the file is empty or too small to be an archive', 400);
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    const raw = gunzip(buf);
    if (isTar(raw)) return tarArchive(raw);
    const base = clean(String(name || 'data').replace(/\.(gz|gzip)$/i, '')) || 'data';
    return { kind: 'gz', entries: [{ path: base, size: raw.length, data: raw }], read: e => e.data };
  }
  if (isTar(buf)) return tarArchive(buf);
  if (buf.readUInt32LE(0) === 0x04034b50 || buf.readUInt32LE(0) === 0x06054b50 || findEocd(buf) >= 0) return openZip(buf);
  if (buf.toString('latin1', 0, 4) === 'Rar!' || (buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf)) {
    throw new GhError('7z and rar archives are not supported (zip, tar, tar.gz and gz are)', 400);
  }
  throw new GhError('not a supported archive (zip, tar, tar.gz and gz are supported)', 400);
}

module.exports = { openArchive, isTar };
