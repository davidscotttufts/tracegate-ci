// Who a process is: the question the broker asks about the process on the other end
// of a lease.
//
// IDENTITY. A pid is reused once its process exits, so "pid 4242 is alive" does not
// mean the lease holder that was pid 4242 is. A process is (pid, start time): on Linux
// the start time is field 22 of /proc/<pid>/stat (clock ticks since boot, exact); on
// macOS and other Unixes it is `ps -o lstart=` read in UTC and the C locale (to the
// second). A pid reused within the same second as its predecessor started is the one
// case this cannot tell apart, which is far below the rate at which pids wrap.
//
// Every reader returns null when it cannot answer: callers must treat null as "unknown",
// never as "no".
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const PS_ENV = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
const ps = (args) => {
  const r = spawnSync('ps', args, { encoding: 'utf8', env: PS_ENV, timeout: 3000 });
  return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : null;
};

/** `/proc/<pid>/stat` → { ppid, start }. Pure. The command name may hold spaces and parens. */
export function parseProcStat(text) {
  if (typeof text !== 'string') return null;
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const f = text.slice(close + 2).split(' '); // f[0] is field 3 (state)
  const ppid = Number(f[1]); const start = f[19];
  return Number.isInteger(ppid) && start ? { ppid, start: `t${start}` } : null;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/**
 * A process's start time as an opaque string, or null when it is not running or the
 * platform cannot say. Two reads of the same process compare equal; a reused pid does not.
 */
export function startOf(pid) {
  if (!(Number.isInteger(pid) && pid > 0)) return null;
  if (process.platform === 'linux') {
    try { return parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))?.start ?? null; } catch { return null; }
  }
  if (!alive(pid)) return null;
  const out = ps(['-o', 'lstart=', '-p', String(pid)]);
  const s = out?.trim().replace(/\s+/g, ' ');
  return s ? `l${s}` : null;
}

/**
 * Is the process that was `pid`, started at `start`, still running?
 * true / false, or null when it cannot be told (no start recorded, and the platform
 * cannot read one either). A recorded start that cannot be read now means it is gone.
 */
export function stillRunning(pid, start) {
  if (!(Number.isInteger(pid) && pid > 0)) return false;
  if (!alive(pid)) return false;
  if (!start) return null;
  const now = startOf(pid);
  return now === null ? false : now === start;
}

