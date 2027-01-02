// Configuration, paths and constants for Tracegate.
//
// Everything here is resolved LAZILY (on first use) and cached, so a caller (the
// self-test, say) can point the tool at another checkout by setting environment
// variables before its first call. `resetContext()` drops the cache.
//
// Environment (all optional):
//   TRACEGATE_ROOT          the repository to work on (default: git toplevel of cwd)
//   TRACEGATE_CONFIG        config file (default: <root>/tracegate.config.json)
//   TRACEGATE_LEDGER        ledger directory (default: <git common dir>/tracegate)
//   TRACEGATE_HOST          host name used in log file names (see resolveHost below)
//   TRACEGATE_ROLES_STORE   the role store URL, over "roles.store" (src/role/)
//   TRACEGATE               mode for every lane: off|shadow|enforce|auto (default auto)
//   TRACEGATE_<LANE>        mode for one lane (upper-cased, non-alphanumerics → _)
//   TRACEGATE_MAX_AGE_HOURS footprint age limit (default 72)
//   TRACEGATE_INGEST_BUDGET_S  ingest time budget in seconds (default 300)
//   TRACEGATE_TEST_LIST     newline-separated test files (skips `vitest list`)
//   TRACEGATE_RED_ESCALATE  on|off: may a Red Reader escalation raise a flake to a hole (default on)
//   TRACEGATE_DEPS          off|shadow|auto: the dependency rule for lockfile changes (default auto)
//   TRACEGATE_CONDUCTOR     off|shadow|order: fail-first ordering (default shadow)
//   TRACEGATE_PRUNE         off: no automatic ledger pruning (`tracegate prune` still works)
//   TRACEGATE_TRAIN_BASE    a merge train's base commit: a red `run` re-checks its `real`
//                           files there too (run.mjs recheckAtBase; set by `train run`)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The directory of this package (where the CLI lives). */
export const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Bump whenever the meaning of a stored footprint changes. A footprint's derived
// facts (its constant list, its function keys) are computed at ingest, so one
// ingested under an older rule can silently SKIP an edit the new rule would catch:
// footprints of another version are never reused.
export const FP_VERSION = 1;

export const DEFAULTS = Object.freeze({
  // ≥ `verified` predictions checked against a real result (a file predicted
  // reusable that then ran), on ≥ `verifiedRuns` distinct trees, spanning ≥ `days`
  // days, and no un-triaged miss in the last `missSuspendDays` days. The real
  // evidence is the 10-commit floor, not the 1000: predictions made on one commit
  // share its footprints and its change, so they are correlated and do not count as
  // 1000 independent trials (no "rule of three" bound follows from them). The 1000
  // only keeps a commit with few reusable files from carrying the bar.
  // `observations` (runs, verified or not) is no longer a default; set, it is an
  // extra floor.
  entryBar: { days: 14, verified: 1000, verifiedRuns: 10 },
  // Share of reusable verdicts re-run anyway, uniformly at random, under enforce.
  audit: 0.05,
  // A miss suspends enforcement for this long, whatever the lane's entry bar.
  missSuspendDays: 14,
  // A footprint cannot see the wall clock, so a verdict can go stale with no
  // change at all (a date bomb). Never reuse one older than this.
  maxAgeHours: 72,
  // A lane whose last COMPLETE full run is older than this runs whole (shadow),
  // so the full miss sweep over every reusable verdict happens at least this often.
  // 0 disables the backstop.
  fullRunMaxHours: 24,
  // Footprints kept per test file (newest first). Several are what let a tree
  // that merges two branches reuse the footprint recorded at either branch head.
  keepPerTest: 6,
  // Ingest stops recording after this many seconds; the rest simply run next time.
  ingestBudgetSeconds: 300,
  // Phase 1b: an escalated `real` opinion on a MISS, at or above this confidence,
  // raises the runner's `flake` to `hole` (the stricter verdict wins; a person's
  // later triage still has the last word).
  red: {
    escalate: true, escalateMinConfidence: 0.7,
    // Phase 1c: a red run re-runs each failing file alone at the same tree. Misses
    // are always re-run; other files up to maxFiles, each within timeoutS, all
    // within budgetS. `mode: 'off'` (or TRACEGATE_RED_RECHECK=off) re-runs misses only.
    recheck: { mode: 'on', maxFiles: 10, timeoutS: 300, budgetS: 900 },
    // When a pass alone counts as `load` (red.mjs contentionOf). Free swap counts
    // only where the OS gives no memory-pressure level.
    contention: { loadPerCore: 1.5, swapFreeMinMB: 1024 },
  },
  // Phase 3: on a lockfile change, a test whose footprint loaded no changed
  // package keeps its verdict. `auto` enforces that only after `bar` lockfile runs
  // scored it with no failure among the files it would have reused.
  deps: { mode: 'auto', bar: { runs: 3, days: 1 } },
  // Phase 2: fail-first ordering. `shadow` scores it; `order` hands vitest the order.
  conductor: { mode: 'shadow' },
  // Silence guard: a change that skips, focuses or deletes tests. `shadow` logs it;
  // `enforce` makes the run red until a person allows it (src/silence.mjs).
  silence: { mode: 'shadow', base: 'main' },
});

// Inputs every test in a lane depends on. A change to any of them runs the whole
// lane. Lane patterns are relative to the lane directory, root patterns to the
// repository root. `*` matches within one path segment; a trailing `/` matches a
// directory and everything under it. The config ADDS to these, never removes:
// a missing global input is a silent hole, an extra one only costs runs.
export const DEFAULT_LANE_GLOBALS = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock',
  'vitest.config.*', 'vitest.workspace.*', 'vitest.setup.*', 'vite.config.*', 'tsconfig*.json'];
export const DEFAULT_ROOT_GLOBALS = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock',
  '.nvmrc', '.node-version', '.tool-versions', 'tracegate.config.json'];
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'];

/** Join repo-relative path parts, posix-style, with no leading `./`. */
export function rel(...parts) {
  const p = path.posix.normalize(path.posix.join(...parts.filter((x) => x !== '' && x !== '.')));
  return p === '.' ? '' : p.replace(/^\.\//, '').replace(/\/$/, '');
}

/** Compile one glob-ish pattern (see DEFAULT_LANE_GLOBALS) to a regex source. */
export function patternSource(pat) {
  const dir = pat.endsWith('/');
  const body = (dir ? pat.slice(0, -1) : pat).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
  return dir ? `${body}/` : `${body}$`;
}

/**
 * The machine's own host name. TRACEGATE_TEST_HOSTNAME stands in for os.hostname()
 * in tests that fake a rename: unlike TRACEGATE_HOST (an explicit choice, which wins
 * over the broker's pinned name), it is what the OS would say.
 */
export const osHostname = () => process.env.TRACEGATE_TEST_HOSTNAME || os.hostname();
/** A host name as used in file names: first label, [A-Za-z0-9_-] only. Pure. */
export const hostNameOf = (h) => (String(h ?? '').split('.')[0] || 'host').replace(/[^A-Za-z0-9_-]/g, '_');
/**
 * The name this machine's per-host ledger files (`full-<host>.tsv`, `misses-<host>.tsv`,
 * …) are written under, and where it came from. In order:
 *   1. TRACEGATE_HOST, an explicit choice;
 *   2. the first set variable among the config's `hostEnv` (a name or a list of
 *      names), so an adopter can reuse a host name it already pins elsewhere, e.g.
 *      `"hostEnv": "MY_BUS_HOST"`;
 *   3. on macOS, the computer's LocalHostName (System Settings > General > Sharing), which the
 *      user sets and no network changes;
 *   4. os.hostname() without its domain suffix.
 * Every value goes through hostNameOf. os.hostname() alone is not stable on a Mac: it comes
 * from the network ("MacBook-Pro-2" one day, "Mac" or "name.attlocal.net" the next; MEASURED
 * 2026-12-06 and 2026-12-22), which splits one machine's history across two file names.
 * TRACEGATE_TEST_HOSTNAME stands in for the OS's answer (3 and 4) in tests. Pure over its
 * inputs, with the LocalHostName lookup passed in.
 */
export function resolveHost(env = process.env, cfg = {}, { localHostName = macLocalHostName } = {}) {
  if (env.TRACEGATE_HOST) return { host: hostNameOf(env.TRACEGATE_HOST), from: 'TRACEGATE_HOST' };
  for (const k of [cfg?.hostEnv ?? []].flat()) {
    if (typeof k === 'string' && k && env[k]) return { host: hostNameOf(env[k]), from: k };
  }
  if (env.TRACEGATE_TEST_HOSTNAME) return { host: hostNameOf(env.TRACEGATE_TEST_HOSTNAME), from: 'os.hostname()' };
  const local = localHostName();
  if (local) return { host: hostNameOf(local), from: 'LocalHostName' };
  return { host: hostNameOf(os.hostname()), from: 'os.hostname()' };
}

let localName;
/** macOS's LocalHostName, read once (null elsewhere, or if scutil has none). */
export function macLocalHostName() {
  if (localName !== undefined) return localName;
  localName = null;
  if (process.platform === 'darwin') {
    try { localName = execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { /* not set */ }
  }
  return localName;
}
export const isTestFile = (p) => /\.(test|spec)\.tsx?$/.test(p);
export const isTsFile = (p) => /\.tsx?$/.test(p);

let _ctx = null;
export function resetContext() { _ctx = null; }

function gitAt(root, ...a) {
  return execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
}

function buildLane(name, raw, cfg) {
  const dir = rel(raw.dir ?? '.');
  const src = rel(dir, raw.src ?? 'src');
  const laneGlobals = [...DEFAULT_LANE_GLOBALS, ...(raw.globals ?? [])].map((g) => '^' + (dir ? `${dir.replace(/[.+?^${}()|[\]\\]/g, '\\$&')}/` : '') + patternSource(g));
  const rootGlobals = [...DEFAULT_ROOT_GLOBALS, ...(cfg.rootGlobals ?? []), ...(raw.rootGlobals ?? [])].map((g) => '^' + patternSource(g));
  const bar = { ...DEFAULTS.entryBar, ...(cfg.entryBar ?? {}), ...(raw.entryBar ?? {}) };
  return {
    name,
    dir,
    srcPrefix: src ? src + '/' : '',
    global: new RegExp(`(${[...laneGlobals, ...rootGlobals].join('|')})`),
    bar,
    lockfile: raw.lockfile ?? null,
    runner: raw.runner ?? 'vitest',
    tests: Array.isArray(raw.tests) ? raw.tests : null,
    testsExclude: Array.isArray(raw.testsExclude) ? raw.testsExclude : [],
    preSelect: typeof raw.preSelect === 'string' && raw.preSelect.trim() ? raw.preSelect : null,
    keyedExtract: typeof raw.keyedExtract === 'string' && raw.keyedExtract.trim() ? raw.keyedExtract : null,
    replayExclude: (raw.replayExclude ?? []).map((g) => new RegExp('^' + (dir ? `${dir}/` : '') + patternSource(g))),
    startup: startupOf(raw.startup, cfg),
  };
}

// The start-up split (src/predictor.mjs decideStartup): a second selection rule beside
// today's, which judges a test by what it depended on AFTER start-up. Off unless a lane
// has a `startup` block. Its own entry bar is stricter than any lane's.
export const STARTUP_BAR = Object.freeze({ observations: 10, days: 7, earlyAudit: 0.2, auditFloor: 0.1, phasedMin: 0.5 });
export const STARTUP_RULES = ['off', 'shadow', 'auto', 'enforce'];
function startupOf(raw, cfg) {
  if (!raw || typeof raw !== 'object') return null;
  const re = (src, what) => {
    if (src === undefined || src === null || src === '') return null;
    try { return new RegExp(src); } catch (e) { throw new Error(`startup.${what}: not a regular expression (${e.message})`); }
  };
  const entries = {};
  for (const [file, e] of Object.entries(raw.entries ?? {})) {
    if (!e || typeof e.section !== 'string' || !e.section) throw new Error(`startup.entries["${file}"]: needs a "section"`);
    entries[rel(file)] = { section: e.section, files: typeof e.files === 'string' && e.files ? rel(e.files) + '/' : null };
  }
  const rule = String(process.env.TRACEGATE_STARTUP || raw.rule || 'shadow').toLowerCase();
  if (!STARTUP_RULES.includes(rule)) throw new Error(`startup.rule: ${rule} is not one of ${STARTUP_RULES.join('|')}`);
  return {
    rule,
    // Record the phases by default in this lane (TRACEGATE_PHASES=1|0 overrides).
    record: raw.record === true,
    // Repo paths OUTSIDE the lane's src whose functions are keyed like src (root-relative globs).
    keyed: Array.isArray(raw.keyed) && raw.keyed.length ? new RegExp(`^(${raw.keyed.map(patternSource).join('|')})`) : null,
    // Whole-app tests, matched on their SOURCE text: they keep today's rule.
    kit: re(raw.kit, 'kit'),
    entries,
    bar: { ...STARTUP_BAR, ...(cfg.startupBar ?? {}), ...(raw.bar ?? {}) },
  };
}

/** The resolved context: root, ledger, config, lanes, settings. */
export function ctx() {
  if (_ctx) return _ctx;
  // Realpath'd: V8 reports script URLs and vitest reports test paths with
  // symlinks resolved, and every repo-relative path is computed against this.
  const root = fs.realpathSync.native(path.resolve(process.env.TRACEGATE_ROOT || gitAt(process.cwd(), 'rev-parse', '--show-toplevel').trim()));
  const common = path.resolve(root, gitAt(root, 'rev-parse', '--git-common-dir').trim());
  const cfgPath = process.env.TRACEGATE_CONFIG ? path.resolve(process.env.TRACEGATE_CONFIG) : path.join(root, 'tracegate.config.json');
  let cfg = {};
  let configFound = false;
  if (fs.existsSync(cfgPath)) { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); configFound = true; }
  const lanesRaw = cfg.lanes && Object.keys(cfg.lanes).length ? cfg.lanes : { default: { dir: '.', src: 'src' } };
  const lanes = {};
  for (const [n, l] of Object.entries(lanesRaw)) lanes[n] = buildLane(n, l, cfg);
  const num = (env, key) => (process.env[env] !== undefined && process.env[env] !== '' ? Number(process.env[env]) : cfg[key] ?? DEFAULTS[key]);
  const ledger = process.env.TRACEGATE_LEDGER
    ? path.resolve(process.env.TRACEGATE_LEDGER)
    : cfg.ledger ? path.resolve(root, cfg.ledger) : path.join(common, 'tracegate');
  _ctx = {
    root,
    ledger,
    configPath: cfgPath,
    configFound,
    lanes,
    entryBar: { ...DEFAULTS.entryBar, ...(cfg.entryBar ?? {}) },
    audit: cfg.audit ?? DEFAULTS.audit,
    missSuspendDays: cfg.missSuspendDays ?? DEFAULTS.missSuspendDays,
    maxAgeHours: num('TRACEGATE_MAX_AGE_HOURS', 'maxAgeHours'),
    fullRunMaxHours: cfg.fullRunMaxHours ?? DEFAULTS.fullRunMaxHours,
    keepPerTest: cfg.keepPerTest ?? DEFAULTS.keepPerTest,
    ingestBudgetSeconds: num('TRACEGATE_INGEST_BUDGET_S', 'ingestBudgetSeconds'),
    ...(() => { const h = resolveHost(process.env, cfg); return { host: h.host, hostFrom: h.from }; })(),
    sync: cfg.sync ?? null,
    bus: cfg.bus ?? null, // the release bus reads it (src/bus.mjs)
    roles: cfg.roles ?? null, // cross-machine roles read it (src/role/)
    pool: cfg.pool ?? null, // `tracegate pool join` reads its device template (src/role/pool-join.mjs)
    commonDir: common,
    daemon: cfg.daemon ?? null, // `tracegate daemon` reads it (src/daemon.mjs)
    prune: cfg.prune ?? null, // `tracegate prune` reads it (src/prune.mjs)
    broker: cfg.broker ?? null, // the broker reads it (src/broker/paths.mjs)
    landAll: cfg.landAll ?? null, // `tracegate land-all` reads it (src/landall.mjs)
    drafts: cfg.drafts ?? null, // `tracegate drafts` reads it (src/drafts/report.mjs)
    remote: cfg.remote ?? null, // `tracegate remote` and `train run --remote-gate` read it (src/remote-config.mjs)
    train: cfg.train ?? null, // `train add` reads its size limits (src/train.mjs sizeCheck)
    red: { ...DEFAULTS.red, ...(cfg.red ?? {}), ...(process.env.TRACEGATE_RED_ESCALATE ? { escalate: process.env.TRACEGATE_RED_ESCALATE !== 'off' } : {}),
      recheck: { ...DEFAULTS.red.recheck, ...(cfg.red?.recheck ?? {}), ...(process.env.TRACEGATE_RED_RECHECK ? { mode: process.env.TRACEGATE_RED_RECHECK } : {}) },
      contention: { ...DEFAULTS.red.contention, ...(cfg.red?.contention ?? {}) } },
    deps: { ...DEFAULTS.deps, ...(cfg.deps ?? {}), bar: { ...DEFAULTS.deps.bar, ...(cfg.deps?.bar ?? {}) }, ...(process.env.TRACEGATE_DEPS ? { mode: process.env.TRACEGATE_DEPS } : {}) },
    conductor: { ...DEFAULTS.conductor, ...(cfg.conductor ?? {}), ...(process.env.TRACEGATE_CONDUCTOR ? { mode: process.env.TRACEGATE_CONDUCTOR } : {}) },
    silence: { ...DEFAULTS.silence, ...(cfg.silence ?? {}), ...(process.env.TRACEGATE_SILENCE ? { mode: process.env.TRACEGATE_SILENCE } : {}) },
  };
  return _ctx;
}

export const git = (...a) => gitAt(ctx().root, ...a);

/** A lane by name; with no name and exactly one lane, that lane. */
export function lane(name) {
  const { lanes } = ctx();
  const names = Object.keys(lanes);
  const n = name && name !== true ? name : names.length === 1 ? names[0] : null;
  if (!n) throw new Error(`--lane is required (${names.join('|')})`);
  const l = lanes[n];
  if (!l) throw new Error(`unknown lane ${n} (${names.join('|')})`);
  return l;
}

// The Vitest versions whose module-evaluation seam the recorder is tested
// against (examples/vitest-matrix.sh). Keep in step with peerDependencies.vitest.
export const VITEST_TESTED = { min: [4, 1], belowMajor: 6 };

/** The Vitest version installed for a lane, or null when none resolves. */
export function vitestVersion(ln) {
  try {
    const req = createRequire(path.join(ctx().root, ln.dir, 'package.json'));
    return JSON.parse(fs.readFileSync(req.resolve('vitest/package.json'), 'utf8')).version;
  } catch { return null; }
}

/** Is a Vitest version inside the tested range? */
export function vitestTested(v) {
  const [maj, min] = String(v).split('.').map(Number);
  if (!Number.isInteger(maj) || !Number.isInteger(min)) return false;
  return maj < VITEST_TESTED.belowMajor && (maj > VITEST_TESTED.min[0] || (maj === VITEST_TESTED.min[0] && min >= VITEST_TESTED.min[1]));
}

/** The lane's lockfile: configured, else the first that exists in the lane dir, then the root. */
export function lockfileOf(ln, exists = (p) => fs.existsSync(path.join(ctx().root, p))) {
  if (ln.lockfile) return rel(ln.lockfile);
  for (const base of ln.dir ? [ln.dir, ''] : ['']) for (const f of LOCKFILES) { const p = rel(base, f); if (exists(p)) return p; }
  return null;
}

/**
 * The lane a runner's worker records for: `TRACEGATE_LANE` when set (`tracegate
 * run` sets it), else the lane whose directory is the working directory, else
 * the only lane. Returns what the recorder needs: { repoRoot, srcPrefix, keyed?, phases }.
 */
export function laneTarget() {
  const c = ctx();
  const lanes = Object.values(c.lanes);
  let ln = null;
  if (process.env.TRACEGATE_LANE) ln = c.lanes[process.env.TRACEGATE_LANE];
  if (!ln) {
    let cwd = process.cwd(); try { cwd = fs.realpathSync.native(cwd); } catch { /* as is */ }
    const here = path.relative(c.root, cwd).split(path.sep).join('/');
    ln = lanes.find((l) => l.dir === here) ?? (lanes.length === 1 ? lanes[0] : null);
  }
  if (!ln) throw new Error(`tracegate: cannot tell which lane ${process.cwd()} is; set TRACEGATE_LANE`);
  // The start-up split, when the lane has one: keyed paths outside src, and whether the
  // phases are recorded by default (TRACEGATE_PHASES=1|0 overrides either way).
  const env = process.env.TRACEGATE_PHASES;
  const phases = env === '1' ? true : env === '0' ? false : !!ln.startup?.record;
  return { repoRoot: c.root, srcPrefix: ln.srcPrefix, ...(ln.startup?.keyed ? { keyed: ln.startup.keyed } : {}), phases };
}
