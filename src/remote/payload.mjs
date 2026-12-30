/** Remote gate: the reviewed payload, as a byte-for-byte reproducible .tar.gz.
 *
 * The payload is every regular file of this directory (src/remote), the code a
 * worker runs. Its sha256 is the runner POLICY PIN: the controller refuses to
 * submit unless its own payload hashes to the configured pin, and the worker
 * journals every job under it, so the controller and the worker are the same code
 * by construction (a newer controller once ran against an older worker).
 *
 * The pin hashes the uncompressed tar (see payloadSha256).
 *
 * Why this is not `git archive` or `tar`: their output depends on the tool's
 * version, the file times and the host OS. Here every byte is decided by this
 * file and node's bundled zlib:
 *   - entries are sorted by name; only the files' bytes come from disk;
 *   - every header is ustar with mtime 0, uid/gid 0, uname/gname "root", mode
 *     0755 for *.sh and 0644 otherwise (so an install that lost a mode bit still
 *     hashes the same);
 *   - gzip at level 9 with a fixed header (mtime 0, no name, OS byte 3), so the
 *     host OS does not leak in (node writes 19 on macOS, 3 on Linux).
 */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

export const PAYLOAD_DIR = dirname(fileURLToPath(import.meta.url));

function header(name, { size, mode, mtime, type }) {
  if (Buffer.byteLength(name) > 100) throw new Error(`remote payload: path longer than 100 bytes: ${name}`);
  const h = Buffer.alloc(512, 0);
  const put = (off, len, s) => h.write(s, off, len, 'utf8');
  const oct = (off, len, n) => put(off, len, n.toString(8).padStart(len - 1, '0') + '\0');
  put(0, 100, name);
  oct(100, 8, mode);
  oct(108, 8, 0);
  oct(116, 8, 0);
  oct(124, 12, size);
  oct(136, 12, mtime);
  h.fill(0x20, 148, 156); // checksum field counts as spaces while summing
  put(156, 1, type);
  put(257, 6, 'ustar\0');
  put(263, 2, '00');
  put(265, 32, 'root');
  put(297, 32, 'root');
  let sum = 0;
  for (const b of h) sum += b;
  put(148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
  return h;
}

/** The payload's files: every regular file directly in `dir`, sorted. */
export function payloadFiles(dir = PAYLOAD_DIR) {
  return readdirSync(dir).filter((n) => !n.startsWith('.') && lstatSync(join(dir, n)).isFile()).sort();
}

/** The payload's tar from `entries` [{ name, bytes }] (sorted here). */
export function buildPayloadTar(entries) {
  const parts = [];
  for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!/^[A-Za-z0-9._-]+$/.test(e.name)) throw new Error(`remote payload: unsupported file name ${e.name}`);
    parts.push(header(e.name, { size: e.bytes.length, mode: e.name.endsWith('.sh') ? 0o755 : 0o644, mtime: 0, type: '0' }));
    parts.push(e.bytes, Buffer.alloc((512 - (e.bytes.length % 512)) % 512, 0));
  }
  parts.push(Buffer.alloc(1024, 0));
  let tar = Buffer.concat(parts);
  return Buffer.concat([tar, Buffer.alloc((10240 - (tar.length % 10240)) % 10240, 0)]);
}

/** The payload as .tar.gz, for copying to a worker by hand. */
export function buildPayload(entries) {
  const gz = gzipSync(buildPayloadTar(entries), { level: 9 });
  gz.writeUInt32LE(0, 4); // header mtime
  gz[9] = 3;              // header OS: unix, whatever the host
  return gz;
}

const entriesOf = (dir) => payloadFiles(dir).map((name) => ({ name, bytes: readFileSync(join(dir, name)) }));
export const buildPayloadFromDir = (dir = PAYLOAD_DIR) => buildPayload(entriesOf(dir));

/** The policy pin: sha256 of the UNCOMPRESSED tar, so two Node builds whose zlib
 * compresses differently still agree on the same code. */
export const payloadSha256 = (dir = PAYLOAD_DIR) => createHash('sha256').update(buildPayloadTar(entriesOf(dir))).digest('hex');
