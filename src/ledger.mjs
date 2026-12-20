// The ledger: footprints, content-addressed blobs and append-only evidence logs.
//
//   fp/<lane>/<sha(test file)>/<commit>.json.gz   up to keepPerTest per test file
//   blobs/<sha>.json.gz                           large shared lists (loaded, reads)
//   shadow-<host>.tsv   one row per observed run   (the entry bar reads these)
//   misses-<host>.tsv   one row per MISS
//   triage-<host>.tsv   one row per triage verdict
//   reasons-<host>.tsv  one row per select: why files had to run
//   full-<host>.tsv     one row per complete full run (the backstop reads these); `flaky`
//                       names the failing files of a red run that still counted (below)
//   fullred-<host>.tsv  one row per whole-lane run that was red and did NOT count, so
//                       `status` can say when full runs keep failing (the deadlock)
//   machines/<key>      the host names this machine has written under (key: a hash of
//                       its machine id), so `status` can see a renamed machine
//   escalations-<host>.tsv  one row per Red Reader escalation of a MISS (Phase 1b)
//   deps-<host>.tsv     one row per lockfile run: what the dependency rule would reuse, and how it went
//   conductor-<host>.tsv  one row per red run: where fail-first put the first failure
//   green-<host>.tsv    one row per green `tracegate run`: what `attest` signs
//
// It is a CACHE plus a LOG. Deleting `fp/` and `blobs/` is always safe and only
// costs predictions (`tracegate prune`, src/prune.mjs, keeps them bounded). The .tsv logs are the evidence; never delete them. Logs are
// per host, so ledgers synced between machines never write the same file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ctx } from './config.mjs';
import { machineId, machineKeyOf } from './broker/paths.mjs';

export const ledgerDir = () => ctx().ledger;
const testDir = (ln, testFile) => path.join(ledgerDir(), 'fp', ln, crypto.createHash('sha256').update(testFile).digest('hex').slice(0, 32));
const blobPath = (h) => path.join(ledgerDir(), 'blobs', h + '.json.gz');

export function writeAtomic(p, buf) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, p);
}
const gz = (o) => zlib.gzipSync(JSON.stringify(o));
const ungz = (p) => JSON.parse(zlib.gunzipSync(fs.readFileSync(p)).toString('utf8'));

export function putBlob(list) {
  const h = crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 32);
  const p = blobPath(h);
  if (!fs.existsSync(p)) writeAtomic(p, gz(list));
  // An existing blob is about to be named again: refresh its mtime, so `tracegate prune`
  // (src/prune.mjs) sees it as fresh before the footprint naming it is written.
  else { try { const t = new Date(); fs.utimesSync(p, t, t); } catch { /* pruned meanwhile: the footprint reads "blob missing" and runs */ } }
  return h;
}
const _blobs = new Map();
export function getBlob(h) {
  const k = ledgerDir() + '\0' + h;
  if (!_blobs.has(k)) _blobs.set(k, ungz(blobPath(h)));
  return _blobs.get(k);
}

/** Footprints for a test file, newest first. Unreadable entries are skipped. `asOf` hides later ones. */
export function readFps(ln, testFile, asOf = null) {
  const d = testDir(ln, testFile);
  let names; try { names = fs.readdirSync(d).filter((f) => f.endsWith('.json.gz')); } catch { return []; }
  const out = [];
  for (const n of names) { try { out.push(ungz(path.join(d, n))); } catch { /* torn write: ignore */ } }
  const vis = asOf === null ? out : out.filter((f) => Date.parse(f.recordedAt ?? '') <= asOf);
  return vis.sort((a, b) => (b.recordedAt ?? '').localeCompare(a.recordedAt ?? ''));
}
export function writeFp(ln, fp) {
  const d = testDir(ln, fp.testFile);
  writeAtomic(path.join(d, `${fp.commit}.json.gz`), gz(fp));
  const all = fs.readdirSync(d).filter((f) => f.endsWith('.json.gz')).map((f) => ({ f, t: fs.statSync(path.join(d, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  for (const x of all.slice(ctx().keepPerTest)) { try { fs.rmSync(path.join(d, x.f)); } catch { /* raced */ } }
}
export function dropFps(ln, testFile) { try { fs.rmSync(testDir(ln, testFile), { recursive: true, force: true }); } catch { /* none */ } }

/** Every row of every `<prefix><host>.tsv`, as objects keyed by the header. */
export function readTsv(prefix) {
  let names = []; try { names = fs.readdirSync(ledgerDir()).filter((f) => f.startsWith(prefix) && f.endsWith('.tsv')); } catch { return []; }
  const rows = [];
  for (const n of names) {
    const lines = fs.readFileSync(path.join(ledgerDir(), n), 'utf8').trim().split('\n');
    const hdr = lines.shift()?.split('\t') ?? [];
    for (const l of lines) { if (!l) continue; const v = l.split('\t'); rows.push(Object.fromEntries(hdr.map((h, i) => [h, v[i]]))); }
  }
  return rows;
}
// A log written before a column was added has the old header, which is a prefix
// of the new one. Widen the header line so new rows are read in full; old rows
// simply lack the new columns.
function upgradeHeader(f, header) {
  const text = fs.readFileSync(f, 'utf8');
  const nl = text.indexOf('\n');
  const old = (nl < 0 ? text : text.slice(0, nl)).split('\t');
  if (old.length >= header.length || old.some((h, i) => h !== header[i])) return;
  writeAtomic(f, header.join('\t') + (nl < 0 ? '\n' : text.slice(nl)));
}
// ── host names ───────────────────────────────────────────────────────────────
// The per-host logs, longest prefix first so `red-opinions-x` is not read as host
// `opinions-x` of `red-`. An adopter's own per-host logs are not listed: their
// host names are seen only through machines/.
export const HOST_LOG_PREFIXES = ['red-opinions-', 'deps-packets-', 'deps-opinions-', 'silence-allow-', 'train-advice-', 'train-outcome-',
  'shadow-', 'misses-', 'triage-', 'reasons-', 'fullred-', 'full-', 'escalations-', 'red-', 'silenced-', 'green-', 'conductor-', 'deps-', 'seam-'];
const HOST_LOG_EXT = /\.(tsv|jsonl)$/;
/** The host name of a per-host log file name, or null. Pure. */
export function hostOfLog(name) {
  if (!HOST_LOG_EXT.test(name)) return null;
  const p = HOST_LOG_PREFIXES.find((x) => name.startsWith(x));
  return p ? name.slice(p.length).replace(HOST_LOG_EXT, '') || null : null;
}
/** Every host name with a per-host log in the ledger: { host: [log prefixes] }. */
export function ledgerHosts() {
  const out = {};
  let names = []; try { names = fs.readdirSync(ledgerDir()); } catch { return out; }
  for (const n of names) {
    const h = hostOfLog(n); if (!h) continue;
    const p = HOST_LOG_PREFIXES.find((x) => n.startsWith(x)).replace(/-$/, '');
    (out[h] ??= []).includes(p) || out[h].push(p);
  }
  return out;
}
const machinesDir = () => path.join(ledgerDir(), 'machines');
let _noted = null;
/** Note, once per process and ledger, that this machine writes under ctx().host. Never throws. */
export function noteHost() {
  const key = `${ledgerDir()}\0${ctx().host}`;
  if (_noted === key) return; _noted = key;
  try {
    const id = machineId(); if (!id) return;
    const f = path.join(machinesDir(), machineKeyOf(id));
    let known = []; try { known = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { /* first time */ }
    if (!known.includes(ctx().host)) { fs.mkdirSync(machinesDir(), { recursive: true }); fs.appendFileSync(f, ctx().host + '\n'); }
  } catch { /* evidence only */ }
}
/** The host names this machine has written under (machines/<key>), or []. */
export function hostAliases() {
  try { const id = machineId(); if (!id) return []; return fs.readFileSync(path.join(machinesDir(), machineKeyOf(id)), 'utf8').split('\n').filter(Boolean); } catch { return []; }
}
/**
 * Host names in the ledger that are probably THIS machine under another name, with
 * why: names this machine has written under (machines/), every other name when the
 * config sets no `sync` (no other machine writes here), and every other name when
 * the current one has no history at all. [] when there is nothing to say. `hosts`
 * and `aliases` default to the ledger's; passing them makes it pure.
 */
export function otherHostNames({ host = ctx().host, hosts = ledgerHosts(), aliases = hostAliases(), synced = !!ctx().sync } = {}) {
  const others = Object.keys(hosts).filter((h) => h !== host).sort();
  if (!others.length) return [];
  const mine = new Set(aliases);
  if (!hosts[host]) return others; // no history here, history elsewhere
  return others.filter((h) => mine.has(h) || !synced);
}

/** Append one row to this host's `<prefix><host>.tsv`, writing the header first if new. */
export function appendTsv(prefix, header, values) {
  fs.mkdirSync(ledgerDir(), { recursive: true });
  noteHost();
  const f = path.join(ledgerDir(), `${prefix}${ctx().host}.tsv`);
  if (!fs.existsSync(f)) fs.writeFileSync(f, header.join('\t') + '\n');
  else upgradeHeader(f, header);
  fs.appendFileSync(f, values.map((v) => String(v).replace(/[\t\n]/g, ' ')).join('\t') + '\n');
}
// `verified` (added after v0.11.1): reuse predictions checked against a real result, i.e.
// files predicted reusable that then ran and reported passed or failed. In shadow
// that is every reusable file that ran; in enforce, the audit sample.
export const SHADOW_HEADER = ['at', 'lane', 'mode', 'head', 'files', 'must_run', 'reusable', 'audited', 'run_time_pct', 'misses', 'total_s', 'reusable_s', 'verified'];
/** Verified predictions in one shadow-log row. A row written before `verified`
 *  existed is DERIVED the way the report card counts checked verdicts: every
 *  reusable file in shadow (which runs everything), the audit sample in enforce.
 *  Such a row cannot say whether a result was actually read; see docs/guide.md. */
export function verifiedOf(r) {
  if (r.verified !== undefined && r.verified !== '') return Number(r.verified) || 0;
  return Number(r.mode === 'enforce' ? r.audited : r.reusable) || 0;
}
export const MISSES_HEADER = ['at', 'lane', 'head', 'file', 'reason'];
export const TRIAGE_HEADER = ['at', 'lane', 'file', 'head', 'verdict'];
export const REASONS_HEADER = ['at', 'lane', 'mode', 'head', 'files', 'must_run', 'top'];
// `flaky` (added after v0.12.0): the failing files of a red whole-lane run that still
// counted, because each passed when re-run alone on a quiet machine. Empty: green.
export const FULL_HEADER = ['at', 'lane', 'head', 'flaky'];
// A whole-lane run that was red and did not count. Its own prefix, not a column of
// full-: a reader from before this file would count every full- row as a full run.
export const FULLRED_HEADER = ['at', 'lane', 'head', 'failing', 'why'];
// One row per ingest: how much of what the lane loaded the recorder could map.
export const SEAM_HEADER = ['at', 'lane', 'head', 'unmapped_pct', 'vitest'];
export const ESCALATIONS_HEADER = ['at', 'lane', 'file', 'head', 'verdict', 'by', 'packet', 'confidence'];
export const DEPS_HEADER = ['at', 'lane', 'mode', 'head', 'changed', 'would_reuse', 'reused', 'failed_of_those', 'files'];
export const CONDUCTOR_HEADER = ['at', 'lane', 'head', 'files', 'failed', 'first_fail_rank', 'random_expected', 'mode'];
