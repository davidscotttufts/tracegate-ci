// Where the broker lives, and its configuration.
//
// ONE BROKER PER MACHINE (scope `machine`, the default after 0.10.x). Every repo
// and every worktree on this host, for this user, talks to the same broker, so a
// daemon in one repo yields to a gate in another and the machine's capacity is
// handed out once. Its state is $HOME/.tracegate/broker/<host>/ (events.jsonl,
// broker.pid, broker.log, advice-cache/). It is per host because what it learns
// (durations, memory per worker) and the capacity it hands out are properties of
// one machine, and a home directory may sit on storage several machines share.
// The socket lives in the OS temp dir (per user on macOS), named by the user id
// and a hash of that directory, because unix socket paths are limited to ~104
// bytes on macOS.
//
// What a broker LEARNS is still per ledger: every job carries the ledger it came
// from, and durations and memory are keyed by (class, label, ledger), so two repos'
// "gate main" never share an estimate. `tracegate queue` shows each job's repo.
//
// The first broker to start reads ITS repo's config (capacity, classes, adaptive,
// advisor) and keeps it until it exits. A client whose own config says otherwise
// gets a warning naming the repo that started the broker; it is not refused.
//
// THE HOST NAME IS PINNED PER MACHINE. A host name is not stable: macOS renames a
// machine `MacBook-Pro-4` when another on the network claims its name. Both the
// directory and the socket are named by it, so a rename used to start a second broker
// beside the first: two queues on one machine. Now the name used is the one this
// machine had when its broker first ran, recorded under a hash of a stable machine id
// (IOPlatformUUID on macOS, /etc/machine-id on Linux, or TRACEGATE_MACHINE_ID) in
// <base>/.machines/<hash>. Until a rename it is the current host name, so the directory
// and socket are byte for byte what 0.11.x used. With no machine id the current host
// name is used, as before. After a rename, an older broker found on the socket named by
// the NEW host name (the one an older client would start) is used and named, never run
// beside (client.mjs); a current broker also answers on that name for older clients.
//
// Scope `ledger` (TRACEGATE_BROKER_SCOPE=ledger, or "broker": {"scope": "ledger"})
// restores the old layout exactly: state in <ledger>/broker/<host>/ and the socket
// keyed by that directory, so a ledger-scoped client still finds a broker an older
// version started. Such a broker sees only its own ledger's work.
//
// tracegate.config.json:
//   "broker": {
//     "scope": "machine" | "ledger",     default machine (see above)
//     "capacity": 8,                     tokens; default: this host's cores (a container's
//                                        CPU quota counts). A number, or a share of the
//                                        cores: "75%".
//     "idleMinutes": 30,                 exit after this long with nothing to do (0 = never)
//     "adaptive": { "mode": "on" | "shadow" | "off", ... }   see src/broker/adapt.mjs
//     "hosts": { "<host>": { "capacity": …, "adaptive": {…} } }   per-machine overrides
//     "classes": { "gate": { "priority": 50, "preemptible": false }, ... }   merged over the defaults
//     "advisor": { "command": "…", "mode": "shadow" | "enforce", "version": "1" }
//     "log": { "maxMB": 16, "keep": 2 }    rotate events.jsonl past maxMB, keeping `keep`
//                                        rotated files (events.jsonl.1 …); see server.mjs
//   }
// Environment: TRACEGATE_BROKER_SCOPE (machine|ledger), TRACEGATE_BROKER_DIR,
// TRACEGATE_BROKER_SOCKET, TRACEGATE_BROKER_CAPACITY, TRACEGATE_BROKER_ADAPTIVE
// (off|shadow|on), TRACEGATE_BROKER_SAMPLE_FILE (sampler.mjs), TRACEGATE_BROKER_IDLE_MIN
// (over idleMinutes; the installed service sets 0), TRACEGATE_MACHINE_ID (a stable id
// for this machine, when the platform has none or a container shares one),
// TRACEGATE_BROKER_LOG_MAX_MB, TRACEGATE_BROKER_LOG_KEEP. An explicit
// TRACEGATE_BROKER_DIR or TRACEGATE_BROKER_SOCKET wins over the scope.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ctx, resolveHost } from '../config.mjs';
import { resolvePolicy } from './adapt.mjs';
import { DEFAULT_CLASSES } from './core.mjs';
import { parseCgroupCpu } from './sampler.mjs';

/** This host's cores: the available parallelism, within a container's CPU quota. */
export function hostCapacity() {
  const n = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  let quota = null;
  if (process.platform === 'linux') { try { quota = parseCgroupCpu(fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8')); } catch { /* no cgroup v2 */ } }
  return quota === null ? n : Math.max(1, Math.min(n, quota));
}

// The socket protocol (docs/design/broker.md §5.2). Bump it when a client needs
// something an older broker would silently ignore. 1: everything up to 0.10.x (its
// brokers send no number). 2 (after 0.10.x): ledger/repo on requests, `onDemand`.
// 3 (after 0.11.1): `reattach` after a broker restart; leases survive a restart while
// their holder lives; nesting is checked against process ancestry.
export const PROTOCOL = 3;
// The first protocol whose broker keeps a running lease across its own restart.
export const REATTACH_PROTOCOL = 3;
// The oldest client protocol this broker serves. A client without a number is 1.
export const MIN_CLIENT_PROTOCOL = 1;
// A client that cannot use the broker on its socket exits with this (sysexits EX_PROTOCOL).
export const EX_PROTOCOL = 76;

/** This package's version, or null when the broker files are vendored without package.json. */
export function packageVersion() {
  try { return JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? null; } catch { return null; }
}

const hostName = () => { try { return ctx().host; } catch { return resolveHost(process.env).host; } };

export const SCOPES = Object.freeze(['machine', 'ledger']);

/** `machine` (one broker per host, the default) or `ledger` (one per ledger, as in 0.10.x). */
export function brokerScope() {
  let fromConfig;
  try { fromConfig = ctx().broker?.scope; } catch { /* not in a repo */ }
  const v = String(process.env.TRACEGATE_BROKER_SCOPE || fromConfig || 'machine').trim().toLowerCase();
  if (!SCOPES.includes(v)) throw new Error(`broker scope must be one of ${SCOPES.join(', ')} (got ${JSON.stringify(v)}, from ${process.env.TRACEGATE_BROKER_SCOPE ? 'TRACEGATE_BROKER_SCOPE' : 'broker.scope in the config'})`);
  return v;
}

let platformId; // cached: one read per process
/** A stable id for this machine, or null. TRACEGATE_MACHINE_ID wins. Never logged or sent raw. */
export function machineId() {
  if (process.env.TRACEGATE_MACHINE_ID) return String(process.env.TRACEGATE_MACHINE_ID);
  if (platformId !== undefined) return platformId;
  platformId = null;
  if (process.platform === 'darwin') {
    const r = spawnSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 3000 });
    const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(r.stdout ?? '');
    if (m) platformId = m[1];
  } else if (process.platform === 'linux') {
    for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) { platformId = v; break; } } catch { /* next */ }
    }
  }
  return platformId;
}

/** The key a machine id is filed under: a hash, so the id itself never lands on disk. Pure. */
export const machineKeyOf = (id) => crypto.createHash('sha256').update(`tracegate-machine\u0000${id}`).digest('hex').slice(0, 16);

const NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;
/**
 * The host name this machine's broker files under `base` are named by: the one it had
 * when they were first used, pinned in <base>/.machines/<key>. The current host name
 * when there is no machine id (as before), or when the pin cannot be read or written.
 * An explicit TRACEGATE_HOST wins over the pin (and writes none).
 *
 * To re-pin after a rename (to name the broker by the new host name): stop the broker
 * once its jobs end (`tracegate broker stop`), delete <base>/.machines/, and the next
 * broker pins the current name. Or set TRACEGATE_HOST everywhere the broker is used.
 */
export function pinnedHostName(base) {
  const now = hostName();
  // An explicit TRACEGATE_HOST is a choice, not a guess: it wins over the pin.
  // A config `hostEnv` name does NOT: a process started without that variable (a
  // launchd job, say) would name the broker differently and start a second one.
  if (process.env.TRACEGATE_HOST) return now;
  const osName = resolveHost({ TRACEGATE_TEST_HOSTNAME: process.env.TRACEGATE_TEST_HOSTNAME }).host;
  const id = machineId();
  if (!id) return osName;
  const pin = path.join(base, '.machines', machineKeyOf(id));
  try { const v = fs.readFileSync(pin, 'utf8').trim(); if (NAME_RE.test(v)) return v; } catch { /* not pinned yet */ }
  try {
    fs.mkdirSync(path.dirname(pin), { recursive: true });
    fs.writeFileSync(pin, osName + '\n', { flag: 'wx' }); // first writer wins
  } catch { /* a racing writer pinned it, or the base is read-only */ }
  try { const v = fs.readFileSync(pin, 'utf8').trim(); if (NAME_RE.test(v)) return v; } catch { /* fall through */ }
  return osName;
}

const scopeBase = () => (brokerScope() === 'ledger' ? path.join(ctx().ledger, 'broker') : path.join(os.homedir(), '.tracegate', 'broker'));

export function brokerDir() {
  if (process.env.TRACEGATE_BROKER_DIR) return path.resolve(process.env.TRACEGATE_BROKER_DIR);
  const base = scopeBase();
  return path.join(base, pinnedHostName(base));
}

/**
 * Which ledger (and so which repo) this process works for, or nulls outside a repo.
 * Sent with every request: the broker keys what it learns by it, and shows `repo`.
 */
export function ledgerIdentity() {
  try {
    const ledger = ctx().ledger;
    // <clone>/.git/tracegate → "clone"; a configured ledger dir → its own name.
    let d = ledger;
    if (path.basename(d) === 'tracegate') d = path.dirname(d);
    if (path.basename(d) === '.git') d = path.dirname(d);
    return { ledger, repo: path.basename(d) || ledger };
  } catch { return { ledger: null, repo: null }; }
}

/** A capacity setting: a positive integer, or a share of this host's cores ("75%"). */
export function capacityOf(v, cores = hostCapacity()) {
  if (Number.isInteger(v) && v > 0) return v;
  const m = /^(\d+(?:\.\d+)?)%$/.exec(String(v ?? '').trim());
  if (m && Number(m[1]) > 0) return Math.max(1, Math.floor((cores * Number(m[1])) / 100));
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// The socket for a broker directory named by `host`. Scope `ledger`, or an explicit
// directory, keeps the old name byte for byte (a hash of the directory), so it still
// reaches a broker an older version started there. Machine scope: one name per (user,
// host), short enough for the macOS limit.
function socketFor(dir, host) {
  if (process.env.TRACEGATE_BROKER_DIR || brokerScope() === 'ledger') return path.join(os.tmpdir(), `tracegate-${crypto.createHash('sha256').update(dir).digest('hex').slice(0, 12)}.sock`);
  const uid = typeof process.getuid === 'function' ? process.getuid() : os.userInfo().username;
  const h = crypto.createHash('sha256').update(`machine\u0000${host}\u0000${uid}\u0000${dir}`).digest('hex').slice(0, 10);
  return path.join(os.tmpdir(), `tracegate-m${uid}-${h}.sock`);
}

export function socketPath() {
  if (process.env.TRACEGATE_BROKER_SOCKET) return path.resolve(process.env.TRACEGATE_BROKER_SOCKET);
  const dir = brokerDir();
  return socketFor(dir, path.basename(dir));
}

/**
 * The socket an older tracegate-ci (≤ 0.11.1) computes now: named by the CURRENT host
 * name. Null when it is the same as socketPath() (no rename since the name was pinned),
 * or when the socket or directory is set explicitly.
 */
export function legacySocketPath() {
  if (process.env.TRACEGATE_BROKER_SOCKET || process.env.TRACEGATE_BROKER_DIR) return null;
  const dir = path.join(scopeBase(), hostName());
  const legacy = socketFor(dir, hostName());
  return legacy === socketPath() ? null : legacy;
}

/** events.jsonl rotation: { maxBytes, keep }. Env wins over the config; defaults 16 MB, 2. */
export function logLimits(raw = {}) {
  const mb = Number(process.env.TRACEGATE_BROKER_LOG_MAX_MB || raw.log?.maxMB || 16);
  const keep = Number(process.env.TRACEGATE_BROKER_LOG_KEEP ?? raw.log?.keep ?? 2);
  return {
    maxBytes: Number.isFinite(mb) && mb > 0 ? Math.max(1024, Math.round(mb * 1024 * 1024)) : 16 * 1024 * 1024,
    keep: Number.isInteger(keep) && keep >= 1 && keep <= 50 ? keep : 2,
  };
}

// A minute count, or null when unset or not a non-negative number: `abc` would
// otherwise become NaN, and a NaN idle limit is neither "off" nor a number of minutes.
const idleMinutesOf = (v) => {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

export function brokerConfig() {
  let raw = {};
  try { raw = ctx().broker ?? {}; } catch { /* not in a repo: defaults */ }
  // One committed config serves every machine: a host's own block wins.
  const mine = raw.hosts?.[hostName()] ?? {};
  const capacity = capacityOf(process.env.TRACEGATE_BROKER_CAPACITY) ?? capacityOf(mine.capacity) ?? capacityOf(raw.capacity) ?? hostCapacity();
  const adaptive = resolvePolicy({ ...(raw.adaptive ?? {}), ...(mine.adaptive ?? {}), ...(process.env.TRACEGATE_BROKER_ADAPTIVE ? { mode: process.env.TRACEGATE_BROKER_ADAPTIVE } : {}) });
  const classes = { ...DEFAULT_CLASSES };
  for (const [k, v] of Object.entries(raw.classes ?? {})) classes[k] = { ...(DEFAULT_CLASSES[k] ?? { priority: 30, preemptible: false }), ...v };
  return { capacity, classes, adaptive, host: hostName(), scope: brokerScope(), idleMinutes: idleMinutesOf(process.env.TRACEGATE_BROKER_IDLE_MIN) ?? idleMinutesOf(raw.idleMinutes) ?? 30, advisor: raw.advisor ?? null, log: logLimits(raw) };
}
