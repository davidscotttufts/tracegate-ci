// Who a process is, and whose child it is: the two questions the broker asks about
// the process on the other end of a lease.
//
// IDENTITY. A pid is reused once its process exits, so "pid 4242 is alive" does not
// mean the lease holder that was pid 4242 is. A process is (pid, start time): on Linux
// the start time is field 22 of /proc/<pid>/stat (clock ticks since boot, exact); on
// macOS and other Unixes it is `ps -o lstart=` read in UTC and the C locale (to the
// second). A pid reused within the same second as its predecessor started is the one
// case this cannot tell apart, which is far below the rate at which pids wrap.
//
// ANCESTRY. A request from a descendant of a running lease holder is part of that
// lease's work (I2). The chain of parent pids is read from /proc on Linux, and from one
// `ps -A -o pid=,ppid=` elsewhere. Either may fail (a sandbox, a missing `ps`); the
// callers then fall back to what they did without it.
//
// Every reader returns null when it cannot answer: callers must treat null as "unknown",
// never as "no".
//
// BLOCKING. `ps` can take seconds on a loaded machine (each call has a 3 s timeout).
// The broker answers every client from one event loop, so while it serves it uses the
// async readers (startOfAsync, stillRunningAsync, ancestorsOfAsync), and `ps -A` is
// shared for PS_CACHE_MS between callers. The sync readers are for start-up, before
// the socket opens, and for tests.
//
// Every reader takes an optional { platform, ps } so a test can stand in for the
// platform and for `ps` (ps(args) → stdout string, or null when it failed).
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const PS_ENV = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
const PS_TIMEOUT_MS = 3000;
export const PS_CACHE_MS = 1000;
const psSync = (args) => {
  const r = spawnSync('ps', args, { encoding: 'utf8', env: PS_ENV, timeout: PS_TIMEOUT_MS });
  return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : null;
};
const psAsync = (args) => new Promise((resolve) => {
  execFile('ps', args, { encoding: 'utf8', env: PS_ENV, timeout: PS_TIMEOUT_MS, maxBuffer: 16 << 20 }, (err, stdout) => resolve(err || typeof stdout !== 'string' ? null : stdout));
});
const platformOf = (o) => o?.platform ?? process.platform;

/** `/proc/<pid>/stat` → { ppid, start }. Pure. The command name may hold spaces and parens. */
export function parseProcStat(text) {
  if (typeof text !== 'string') return null;
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const f = text.slice(close + 2).split(' '); // f[0] is field 3 (state)
  const ppid = Number(f[1]); const start = f[19];
  return Number.isInteger(ppid) && start ? { ppid, start: `t${start}` } : null;
}

/** `ps -A -o pid=,ppid=` → Map pid → ppid. Pure. */
export function parsePsParents(text) {
  const m = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const x = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (x) m.set(Number(x[1]), Number(x[2]));
  }
  return m;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/**
 * A process's start time as an opaque string, or null when it is not running or the
 * platform cannot say. Two reads of the same process compare equal; a reused pid does not.
 */
const procStart = (pid) => { try { return parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))?.start ?? null; } catch { return null; } };
const lstartOf = (out) => { const s = out?.trim().replace(/\s+/g, ' '); return s ? `l${s}` : null; };
export function startOf(pid, o = {}) {
  if (!(Number.isInteger(pid) && pid > 0)) return null;
  if (platformOf(o) === 'linux' && !o.ps) return procStart(pid);
  if (!alive(pid)) return null;
  return lstartOf((o.ps ?? psSync)(['-o', 'lstart=', '-p', String(pid)]));
}
/** startOf, without blocking the event loop on `ps`. */
export async function startOfAsync(pid, o = {}) {
  if (!(Number.isInteger(pid) && pid > 0)) return null;
  if (platformOf(o) === 'linux' && !o.ps) return procStart(pid);
  if (!alive(pid)) return null;
  return lstartOf(await (o.ps ?? psAsync)(['-o', 'lstart=', '-p', String(pid)]));
}

/**
 * Is the process that was `pid`, started at `start`, still running?
 * true / false, or null when it cannot be told: no start was recorded, or the start
 * time cannot be read now (`ps` missing, failing or timing out) though the pid is
 * alive. Unknown is never "no": a caller that ends a lease on it would take a live
 * holder's tokens because `ps` hiccuped.
 */
const verdictOf = (now, start) => (now === null ? null : now === start);
export function stillRunning(pid, start, o = {}) {
  if (!(Number.isInteger(pid) && pid > 0)) return false;
  if (!alive(pid)) return false;
  if (!start) return null;
  return verdictOf(startOf(pid, o), start);
}
/** stillRunning, without blocking the event loop on `ps`. */
export async function stillRunningAsync(pid, start, o = {}) {
  if (!(Number.isInteger(pid) && pid > 0)) return false;
  if (!alive(pid)) return false;
  if (!start) return null;
  const now = await startOfAsync(pid, o);
  // It may have exited while `ps` ran: that is a "no", not an unknown.
  if (now === null && !alive(pid)) return false;
  return verdictOf(now, start);
}

/**
 * The pids above `pid` (its parent, grandparent, … up to but excluding 1), nearest
 * first, or null when the chain cannot be read. `parents` (a Map pid → ppid) may be
 * passed in for tests.
 */
const procPpid = (p) => { try { return parseProcStat(fs.readFileSync(`/proc/${p}/stat`, 'utf8'))?.ppid ?? null; } catch { return null; } };
export function ancestorsOf(pid, parents = null, o = {}) {
  if (!(Number.isInteger(pid) && pid > 1)) return null;
  let ppidOf;
  if (parents) ppidOf = (p) => parents.get(p) ?? null;
  else if (platformOf(o) === 'linux' && !o.ps) {
    ppidOf = procPpid;
    if (ppidOf(pid) === null) return null;
  } else {
    const out = (o.ps ?? psSync)(['-A', '-o', 'pid=,ppid=']);
    if (out === null) return null;
    const m = parsePsParents(out);
    if (!m.has(pid)) return null;
    ppidOf = (p) => m.get(p) ?? null;
  }
  return chainOf(pid, ppidOf);
}

// One `ps -A` serves every caller for PS_CACHE_MS, and callers that arrive while it
// runs share it: a burst of requests costs one ps, not one each.
let psTable = null; // { at, promise }
const parentsTable = (o) => {
  if (o.ps) return Promise.resolve(o.ps(['-A', '-o', 'pid=,ppid='])).then((out) => (out === null ? null : parsePsParents(out)));
  const now = Date.now();
  if (psTable && now - psTable.at < PS_CACHE_MS) return psTable.promise;
  const t = { at: now, promise: psAsync(['-A', '-o', 'pid=,ppid=']).then((out) => (out === null ? null : parsePsParents(out))) };
  psTable = t;
  // A failed read is not kept: the next caller asks again.
  t.promise.then((m) => { if (m === null && psTable === t) psTable = null; });
  return t.promise;
};
/** ancestorsOf, without blocking the event loop on `ps`. */
export async function ancestorsOfAsync(pid, o = {}) {
  if (!(Number.isInteger(pid) && pid > 1)) return null;
  if (platformOf(o) === 'linux' && !o.ps) return ancestorsOf(pid, null, o);
  const m = await parentsTable(o);
  if (!m) return null;
  // A pid newer than the cached table is not in it: read once more, fresh.
  if (!m.has(pid)) {
    if (o.ps) return null;
    psTable = null;
    const fresh = await parentsTable(o);
    if (!fresh?.has(pid)) return null;
    return chainOf(pid, (p) => fresh.get(p) ?? null);
  }
  return chainOf(pid, (p) => m.get(p) ?? null);
}

function chainOf(pid, ppidOf) {
  const chain = [];
  const seen = new Set([pid]);
  for (let p = ppidOf(pid); p !== null && p > 1 && !seen.has(p) && chain.length < 512; p = ppidOf(p)) { chain.push(p); seen.add(p); }
  return chain;
}
