// sync (optional): share the ledger with another machine, over rsync (`host:/abs/path`)
// or through a Google Cloud Storage prefix (`gs://bucket/ledger`, the release bus's store).
//
// Footprints and blobs are content-addressed and immutable, and red and dependency
// packets have unique ids, so a union of those directories is always correct. Logs are
// per host (`shadow-<host>.tsv`), so they never collide: each machine sends its own and
// takes the others'.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ctx } from './config.mjs';
import { gcloudSync } from './gcloud.mjs';
import { ledgerDir } from './ledger.mjs';

// Every log the ledger keeps is in exactly one of these lists (the self-test checks it
// against every log the code writes). The first list was once five names long and
// stayed that way while escalations, approved skips, green rows and packets were added:
// an escalation on one machine then never suspended the lane on the other.
export const SHARED_LOGS = ['shadow-', 'misses-', 'triage-', 'reasons-', 'full-', 'fullred-', 'escalations-', 'red-', 'red-opinions-',
  'silenced-', 'silence-allow-', 'green-', 'conductor-', 'train-advice-', 'train-outcome-', 'deps-', 'deps-packets-', 'deps-opinions-', 'seam-',
  'startup-shadow-', 'startup-misses-'];
// This machine's own work: another machine's train queue is not ours to run, and its
// daemon's log says what that machine did, not what this one still has to.
export const LOCAL_LOGS = ['trainq-', 'daemon-'];
const SHARED_DIRS = ['fp', 'blobs', 'red', 'deps'];
const EXT = ['.tsv', '.jsonl'];

// Each transfer is bounded (TRACEGATE_SYNC_TIMEOUT_S, default 1800): a hung rsync or
// gcloud must not hold a daemon tick, or the lock below, forever.
const timeoutMs = () => 1000 * (Number(process.env.TRACEGATE_SYNC_TIMEOUT_S) || 1800);

/** One sync of a ledger at a time on this host (a daemon tick and a hand-run `sync`
 *  would otherwise download into the same directories at once). A lock whose owner is
 *  gone is taken over. Returns false when a live sync holds it. */
function withSyncLock(L, host, fn) {
  const lock = path.join(L, `sync-${host}.lock`);
  let fd; try { fd = fs.openSync(lock, 'wx'); } catch {
    let pid = 0; try { pid = Number(fs.readFileSync(lock, 'utf8')); } catch { /* vanished */ }
    let alive = false; if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch { /* dead */ } }
    if (alive) { console.log(`tracegate sync: another sync of this ledger is running (pid ${pid}) — skipped.`); return false; }
    fs.rmSync(lock, { force: true });
    try { fd = fs.openSync(lock, 'wx'); } catch { return false; }
  }
  fs.writeSync(fd, String(process.pid)); fs.closeSync(fd);
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

// Footprints from another platform travel too (there is no per-machine manifest to
// filter on); predictor.mjs platformMismatch() refuses to reuse them, and one with no
// platform recorded is never taken for this machine's.
export function sync(o) {
  const remote = (o.remote && o.remote !== true ? o.remote : null) || ctx().sync;
  if (!remote) { console.log('tracegate sync: no --remote and no "sync" in tracegate.config.json — nothing to do.'); return false; }
  const L = ledgerDir();
  const host = ctx().host;
  fs.mkdirSync(L, { recursive: true });
  return withSyncLock(L, host, () => syncLocked(remote, L, host));
}

function syncLocked(remote, L, host) {
  for (const d of SHARED_DIRS) fs.mkdirSync(path.join(L, d), { recursive: true });
  if (remote.startsWith('gs://')) return gcsSync(remote, L, host);
  // A value starting with '-' would reach rsync as an option, not a path.
  if (remote.startsWith('-')) throw new Error(`tracegate sync: refusing remote ${JSON.stringify(remote)} (starts with '-')`);
  const r = remote.replace(/\/+$/, '');
  // rsync writes each file under a temporary name and renames it into place, so a
  // reader never sees half a footprint (never pass --inplace here).
  const rs = (...a) => { try { execFileSync(process.env.TRACEGATE_RSYNC || 'rsync', ['-a', ...a], { stdio: ['ignore', 'inherit', 'inherit'], timeout: timeoutMs() }); return true; } catch { return false; } };
  let ok = true;
  for (const d of SHARED_DIRS) {
    // Ours first: rsync creates their directory if this is a brand-new ledger.
    ok = rs('--ignore-existing', `${L}/${d}/`, `${r}/${d}/`) && ok; // ours → theirs
    ok = rs('--ignore-existing', `${r}/${d}/`, `${L}/${d}/`) && ok; // theirs → ours
  }
  // Their logs (never our own name), then ours to them.
  const each = (f) => SHARED_LOGS.flatMap((p) => EXT.map((e) => f(p, e)));
  ok = rs(...each((p, e) => `--exclude=${p}${host}${e}`), ...each((p, e) => `--include=${p}*${e}`), '--exclude=*', `${r}/`, `${L}/`) && ok;
  const mine = each((p, e) => path.join(L, `${p}${host}${e}`)).filter((f) => fs.existsSync(f));
  if (mine.length) ok = rs(...mine, `${r}/`) && ok;
  console.log(`tracegate sync: ${ok ? 'ledger exchanged with' : 'PARTIAL exchange with'} ${remote}`);
  if (!ok) process.exitCode = 1;
  return ok;
}

/** The same exchange through a GCS prefix, so two machines need no SSH between them:
 *  the directories are merged without overwriting (`--no-clobber`: footprints, blobs
 *  and packets are immutable), each machine uploads its own logs, and downloads the
 *  others' shared ones. TRACEGATE_GCLOUD names another gcloud binary (the tests). */
function gcsSync(remote, L, host) {
  const bin = process.env.TRACEGATE_GCLOUD || 'gcloud';
  const r = remote.replace(/\/+$/, '');
  const empty = (e) => /matched no objects|No URLs matched|not ?found|404/i.test(e);
  const gc = (...a) => {
    const p = gcloudSync(a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs() });
    if (p.error) { console.error(`tracegate sync: ${p.error.code === 'ENOENT' ? `${bin} not found` : p.error.message}`); return null; }
    if (p.status !== 0 && !empty(p.stderr || '')) { console.error(`tracegate sync: ${(p.stderr || '').trim().split('\n').pop()}`); return null; }
    return p.stdout ?? '';
  };
  let ok = true;
  for (const d of SHARED_DIRS) {
    ok = gc('storage', 'rsync', '--recursive', '--no-clobber', `${L}/${d}`, `${r}/${d}`) !== null && ok; // ours → theirs
    ok = gc('storage', 'rsync', '--recursive', '--no-clobber', `${r}/${d}`, `${L}/${d}`) !== null && ok; // theirs → ours
  }
  const each = (f) => SHARED_LOGS.flatMap((p) => EXT.map((e) => f(p, e)));
  const mine = each((p, e) => path.join(L, `${p}${host}${e}`)).filter((f) => fs.existsSync(f));
  if (mine.length) ok = gc('storage', 'cp', ...mine, `${r}/`) !== null && ok;
  const listed = gc('storage', 'ls', `${r}/`);
  if (listed === null) ok = false;
  const ours = new Set(each((p, e) => `${p}${host}${e}`));
  const theirs = (listed ?? '').split('\n').map((u) => u.trim()).filter((u) => u && !u.endsWith('/'))
    .filter((u) => { const b = u.slice(u.lastIndexOf('/') + 1); return !ours.has(b) && each((p, e) => [p, e]).some(([p, e]) => b.startsWith(p) && b.endsWith(e)) && !LOCAL_LOGS.some((p) => b.startsWith(p)); });
  if (theirs.length) ok = gc('storage', 'cp', ...theirs, `${L}/`) !== null && ok;
  console.log(`tracegate sync: ${ok ? 'ledger exchanged with' : 'PARTIAL exchange with'} ${remote}`);
  if (!ok) process.exitCode = 1;
  return ok;
}
