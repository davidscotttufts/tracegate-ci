// The Tracegate recorder: per test file, what the file actually touched.
//
// A vitest setup file (src/vitest-setup.mjs) calls `installRecorder(...)` when
// `TRACEGATE_RECORD=<dir>` is set. For each test file it writes one raw
// footprint to `<dir>/raw/`:
//   exec   — per source module, the V8 start offsets of every EXECUTED function,
//            plus the hash of the compiled text they index into;
//   loaded — every repo module the file evaluated;
//   reads  — every repo path the worker read, listed or stat'ed (symlinks resolved);
//   pkgs   — every installed package (`<dir>/node_modules/<name>`) the worker had
//            loaded or read so far, or null when a node_modules lies outside the
//            repository (then nothing about packages is known; Phase 3);
//   boot   — with the start-up split on (TRACEGATE_PHASES=1, or a lane's
//            `startup.record`): the same facts per WINDOW (import, the app's boot,
//            the test), the entries read in each, and the boot digests. See
//            installWindows.
// `tracegate ingest` turns these into ledger entries after the run.
//
// It never changes what a test sees: no mocks, no return values, no timing it
// can avoid. Plain JS with node builtins only.
//
// HOW COVERAGE IS MAPPED WITHOUT A DEBUGGER. V8 reports function offsets into the
// script it compiled. Vitest compiles each module with
//     vm.runInThisContext(`'use strict';async (<args>)=>{{<code>\n}}`, { filename })
// through its DEFAULT `vm` import, so a property patch on `vm.runInThisContext`
// sees that exact text at call time. The recorder writes each distinct text
// once (by hash), and ingest maps each executed function's offset back to a
// source line through the text's inline source map (the wrapper shifts line 0
// only). Alternatives that were measured and rejected: `Debugger.enable` +
// `getScriptSource` roughly doubled wall time; capturing the transform cache's
// `readFileSync` saw nothing, because vitest binds `readFileSync` before any
// setup file runs; mapping inside the worker cost most of a second per file.
//
// Nothing is assumed: a module with no captured text, or whose text length does
// not match V8's script, is reported as `unmapped`, and the predictor treats any
// change to an unmapped module the test loaded as "run". A vitest upgrade that
// moves this seam degrades to SAFE, and ingest prints the unmapped share so it
// is noticed.
import { Session } from 'node:inspector/promises';
import cp from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import vm from 'node:vm';
import { promisify } from 'node:util';
import { pkgOf } from './pkg.mjs';

const WRAP_HEAD = "'use strict';async (";

/** The source map vitest's module runner holds for a module id, or null. Read-only:
 *  it looks the module up in the worker's evaluated-module registry. */
function runnerSourceMap(id) {
  try {
    const reg = globalThis.__vitest_worker__?.evaluatedModules;
    if (!reg || typeof id !== 'string') return null;
    const mod = reg.getModuleById?.(id) ?? reg.idToModuleMap?.get(id);
    const sm = mod?.meta?.sourceMap ?? mod?.meta?.map;
    return sm && (typeof sm === 'string' || typeof sm.mappings === 'string') ? sm : null;
  } catch { return null; }
}
// A copy READS its source (the first argument), so cp and copyFile count as reads.
// glob is wrapped apart (recGlob): its first argument is a pattern, not a path.
const FS_SYNC = ['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'openSync', 'accessSync', 'opendirSync', 'createReadStream', 'cpSync', 'copyFileSync'];
const FS_CB = ['readFile', 'readdir', 'stat', 'lstat', 'access', 'open', 'opendir', 'cp', 'copyFile'];
const FSP = ['readFile', 'readdir', 'stat', 'lstat', 'access', 'open', 'opendir', 'cp', 'copyFile'];
const GLOBS = [['fs', 'globSync'], ['fs', 'glob'], ['fsp', 'glob']];

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64I = new Int8Array(128).fill(-1); for (let i = 0; i < 64; i++) B64I[B64.charCodeAt(i)] = i;

/** Decode one generated line of a v3 `mappings` string into [genCol, srcIdx, srcLine][] (absolute). */
function decodeLine(seg, state) {
  const out = [];
  let col = 0;
  for (const s of seg.split(',')) {
    if (!s) continue;
    const vals = []; let v = 0, shift = 0;
    for (let i = 0; i < s.length; i++) {
      const d = B64I[s.charCodeAt(i)];
      v += (d & 31) << shift;
      if (d & 32) { shift += 5; continue; }
      vals.push(v & 1 ? -(v >>> 1) : v >>> 1); v = 0; shift = 0;
    }
    col += vals[0];
    if (vals.length >= 4) { state.src += vals[1]; state.line += vals[2]; out.push([col, state.src, state.line]); }
  }
  return out;
}

/** A compiled module's text: its line table and inline source map. */
export class ModuleMap {
  /** `external`: the module's source map when the text carries none inline (vitest
   *  ≥ 5.1.1 inlines it only with an inspector open; the recorder then writes the
   *  runner's map beside the text). The inline map wins when both exist. */
  constructor(code, external = null, { raw = false } = {}) {
    this.len = code.length;
    // `raw`: the text IS the source file (a keyed module Node loaded natively, outside
    // the runner's transform): an offset's line is its line in the file.
    this.raw = raw;
    // vitest's wrapper is prepended to line 0; the source map describes <code>.
    this.prefix = code.startsWith(WRAP_HEAD) ? code.indexOf(')=>{{') + 5 : 0;
    const ls = [0];
    for (let i = code.indexOf('\n'); i !== -1; i = code.indexOf('\n', i + 1)) ls.push(i + 1);
    this.lineStarts = Uint32Array.from(ls);
    this.lines = null; // decoded lazily: index → [genCol, srcIdx, srcLine][]
    const at = code.lastIndexOf('//# sourceMappingURL=data:application/json');
    const m = at >= 0 ? /^\/\/# sourceMappingURL=data:application\/json[^,]*,([A-Za-z0-9+/=]+)/.exec(code.slice(at)) : null;
    let map = null;
    if (m) { try { map = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')); } catch { map = null; } }
    if (!map && external) { try { map = typeof external === 'string' ? JSON.parse(external) : external; } catch { map = null; } }
    this.mappings = raw ? null : map?.mappings?.split(';') ?? null;
  }
  get mapped() { return this.raw || !!this.mappings; }
  /** Original 1-based source line for a 0-based offset into the code, or null. */
  originalLine(offset) {
    if (this.raw) {
      let lo = 0, hi = this.lineStarts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.lineStarts[mid] <= offset) lo = mid; else hi = mid - 1; }
      return lo + 1;
    }
    if (!this.mappings) return null;
    if (!this.lines) {
      // Decoding is stateful across lines, so decode all once.
      const st = { src: 0, line: 0 };
      this.lines = this.mappings.map((seg) => decodeLine(seg, st));
    }
    let lo = 0, hi = this.lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.lineStarts[mid] <= offset) lo = mid; else hi = mid - 1; }
    const col = offset - this.lineStarts[lo] - (lo === 0 ? this.prefix : 0);
    const segs = this.lines[lo] ?? [];
    let best = null;
    for (const s of segs) { if (s[0] <= col) best = s; else break; }
    if (!best && segs.length) best = segs[0];
    return best ? best[2] + 1 : null;
  }
}

/**
 * Does this child-process call run `git` against the repository under test? Tests that
 * read commit history (`git log`, `git show`, a release-notes check) depend on every new
 * commit, an input no file read shows. A `git` run in a directory OUTSIDE the repository
 * (a test's own temp repo) is not this repository's history and does not count.
 *   kind  'argv' (spawn, execFile and their Sync forms: file, args, options)
 *         or 'shell' (exec, execSync: a command string, options)
 * Exported for the tests. Never throws.
 */
export function runsGitHere(kind, file, args, opts, repoRoot, realpath = fs.realpathSync.native) {
  try {
    let argv;
    if (kind === 'shell') {
      if (typeof file !== 'string' || !/(^|[\s;&|(`])git(\s|$)/.test(file)) return false;
      argv = file.trim().split(/\s+/);
      const at = argv.findIndex((w) => /(^|\/)git$/.test(w));
      argv = argv.slice(at);
    } else {
      if (typeof file !== 'string' || !/(^|\/)git$/.test(file)) return false;
      argv = [file, ...(Array.isArray(args) ? args.map(String) : [])];
    }
    // Options: exec(cmd, options); spawn(file, args, options), or spawn(file, options).
    const cand = kind === 'shell' ? args : !Array.isArray(args) && args && typeof args === 'object' ? args : opts;
    const o = cand && typeof cand === 'object' ? cand : {};
    const env = o.env ?? process.env;
    let dir = path.resolve(typeof o.cwd === 'string' ? o.cwd : o.cwd instanceof URL ? o.cwd.pathname : process.cwd());
    const c = argv.indexOf('-C');
    if (c > 0 && argv[c + 1]) dir = path.resolve(dir, argv[c + 1]);
    if (typeof env.GIT_DIR === 'string' && env.GIT_DIR) dir = path.resolve(dir, env.GIT_DIR);
    let r; try { r = realpath(dir); } catch { r = dir; }
    return r === repoRoot || r.startsWith(repoRoot + '/');
  } catch { return false; }
}

/**
 * Is this child-process call a `git` run? A git run is judged by runsGitHere alone;
 * any other process is opaque: what it reads and runs happens in another process, which
 * this recorder cannot see (a test that runs `node scripts/check-x.mjs` depends on
 * check-x.mjs and on everything it reads). Exported for the tests. Never throws.
 */
export function isGitCommand(kind, file) {
  try {
    if (kind === 'shell') return typeof file === 'string' && /^\s*(\S*\/)?git(\s|$)/.test(file) && !/[;&|`$(<>]/.test(file);
    return typeof file === 'string' && /(^|\/)git$/.test(file);
  } catch { return false; }
}

/**
 * Did repository code (the test, or the code under test) make this call? The runner's own
 * tooling spawns too (a transform service), from frames that are all in node_modules or
 * node internals. A call counts when any frame is a repo file outside node_modules, so a
 * test that spawns through a library (execa) still counts. Exported for the tests.
 */
export function calledFromRepo(stack, repoRoot) {
  try {
    for (const line of String(stack).split('\n').slice(1)) {
      const m = line.match(/(?:\(|\s)(?:file:\/\/)?(\/[^():]+):\d+:\d+\)?\s*$/);
      if (!m) continue;
      const f = decodeURI(m[1]);
      if ((f === repoRoot || f.startsWith(repoRoot + '/')) && !f.includes('/node_modules/') && !f.endsWith('/recorder.mjs')) return true;
    }
    return false;
  } catch { return false; }
}

/**
 * Install the recorder for the current test file. A no-op unless
 * `TRACEGATE_RECORD` is set.
 * @param {{ afterAll: Function, beforeAll?: Function, expect: { getState(): { testPath?: string } }, repoRoot: string, srcPrefix: string,
 *   keyed?: RegExp, phases?: boolean, warm?: boolean, bootDigest?: (app: unknown) => string, bootDigestFile?: string }} o
 *   srcPrefix is the repo-relative source directory with a trailing `/` (e.g. `packages/api/src/`).
 *   keyed:   repo paths OUTSIDE srcPrefix whose functions are keyed like src (a lane's
 *            `startup.keyed`). Other modules outside src are tracked whole, as before.
 *   phases:  record the START-UP SPLIT (default: TRACEGATE_PHASES=1). Each file's footprint
 *            also says which functions, reads and entries happened only during start-up:
 *            module import (closed by a `beforeAll` mark, so pass `beforeAll`) and the app's
 *            boot function, if it calls the boot marks (see init). Costs call-count coverage.
 *   warm:    the runner reuses one worker for many files WITHOUT isolation (vitest
 *            `isolate: false`); default TRACEGATE_WARM=1. See installWindows.
 *   bootDigest(app): a string that stands for what the boot built; compared at selection.
 *   bootDigestFile: the repo path of the module that computes it (never a dependence).
 */
export async function installRecorder({ afterAll, beforeAll, expect, repoRoot, srcPrefix, keyed, phases, warm, bootDigest, bootDigestFile }) {
  if (!process.env.TRACEGATE_RECORD) return;
  const ph = typeof phases === 'boolean' ? phases : process.env.TRACEGATE_PHASES === '1';
  const wm = typeof warm === 'boolean' ? warm : process.env.TRACEGATE_WARM === '1';
  // Call counts with phases: binary coverage reports a function only in the FIRST window
  // it runs in, which would hide one that ran during start-up AND in the test from the
  // test window, and let the split skip an edit to it. Set once per worker.
  const st = await recorderState({ repoRoot, srcPrefix, callCount: ph, keyed, phases: ph });
  // Module evaluation for this test file happens AFTER the setup files load, so
  // from here on, reads and executed functions belong to this file.
  // Coverage is NOT reset here: the previous file's afterAll take already reset
  // it, and whatever ran in between (its teardown, these setup files) is then
  // counted for this file. That can only ADD functions to a footprint, i.e. cause
  // extra runs, never hide one; and it saves one coverage take per file.
  st.reads.clear(); st.keyReads.clear(); if (st.git) { st.git.used = false; st.git.subprocess = false; }
  if (!st.phases && !wm) { afterAll(() => takeFootprint(st, expect.getState().testPath ?? '')); return; }
  installWindows(st, { afterAll, beforeAll, expect, warm: wm, bootDigest, bootDigestFile });
}

/** The recorder's per-worker state, created once (a runner adapter's own setup uses it). */
export async function recorderState({ repoRoot, srcPrefix, callCount = false, keyed = null, phases = false, nativeSrc = false }) {
  const g = globalThis;
  if (!g.__tracegate) g.__tracegate = await init(process.env.TRACEGATE_RECORD, repoRoot, srcPrefix, callCount, keyed, phases && callCount, nativeSrc);
  return g.__tracegate;
}

/** Take one test file's footprint and write it to `<outDir>/raw/`. */
export async function takeFootprint(st, testPath) {
  {
    const { result } = await st.session.post('Profiler.takePreciseCoverage');
    const filePrefix = 'file://' + st.repoRoot + '/';
    const loaded = [];
    const exec = {};
    const unmapped = [];
    // Packages: every script in the result, not only those that ran in this file.
    // A module is evaluated once per worker, so this is everything the worker has
    // loaded: a superset, which can only cause runs.
    const pkgs = new Set(st.pkgReads); let pkgsKnown = st.pkgsKnown;
    for (const s of result) {
      if (!s.url.startsWith('file://') || !s.url.includes('/node_modules/')) continue;
      const abs = decodeURIComponent(s.url.slice(7)).split('?')[0];
      const k = pkgOf(abs, st.repoRoot);
      if (k) pkgs.add(k); else pkgsKnown = false; // a node_modules outside the repo
    }
    for (const s of result) {
      if (!s.url.startsWith(filePrefix) || s.url.includes('/node_modules/')) continue;
      const file = decodeURIComponent(s.url.slice(filePrefix.length)).split('?')[0];
      loaded.push(file);
      if (!st.keyed(file)) continue; // test-side modules are tracked whole
      const mm = st.modules.get(path.join(st.repoRoot, file)) ?? st.rawModule(file);
      // functions[0] must be the script itself (offset 0 to the text's length),
      // and the worker must have compiled exactly one text for the file. V8
      // reuses a compiled script for identical source (Jest compiles each module
      // again for every test file). In binary mode such a script's functions are
      // reported ONCE, never again (MEASURED: a function run in file 1 and again
      // in file 3 is absent from file 3's take), so the Jest environment uses
      // call counts, where every take reports every function, reset to zero.
      const r0 = s.functions[0]?.ranges[0];
      if (!mm || mm.variants.size !== 1 || r0?.startOffset !== 0 || r0.endOffset !== mm.len) { unmapped.push(file); continue; }
      const offs = [];
      for (let i = 1; i < s.functions.length; i++) {
        const r0 = s.functions[i].ranges[0];
        if (r0 && r0.count > 0) offs.push(r0.startOffset);
      }
      exec[file] = { code: mm.sha, offs, ...(mm.raw ? { raw: true } : {}) };
    }
    const testFile = testPath.startsWith(st.repoRoot + '/') ? testPath.slice(st.repoRoot.length + 1) : testPath;
    const out = { v: 2, testFile, node: process.version, platform: process.platform, arch: process.arch, loaded: [...new Set(loaded)].sort(), exec, unmapped, reads: [...st.reads].sort(), pkgs: pkgsKnown ? [...pkgs].sort() : null };
    if (st.git?.used) out.git = true;
    // Always written: a footprint without it (an older recorder) is treated as opaque.
    out.subprocess = !!st.git?.subprocess;
    if (st.keyReads.size) out.keyReads = Object.fromEntries([...st.keyReads].sort(([a], [b]) => (a < b ? -1 : 1)).map(([f, ks]) => [f, [...ks].sort()]));
    const name = createHash('sha256').update(testFile).digest('hex').slice(0, 24) + '.json';
    st.write(path.join(st.outDir, 'raw', name), JSON.stringify(out));
  }
}

// ── windows: the start-up split and warm workers ─────────────────────────────
// With phases on, a test file's coverage is taken in WINDOWS:
//   imp   module import, up to the end-of-import mark (a setup-file beforeAll) or the
//         first boot 'start' mark, whichever comes first;
//   boot  inside the app's boot function, between its 'start' and 'end' marks;
//   test  everything else.
// A take reports a script's top-level function only in the window that ran it
// (MEASURED: after a reset, a later window lists the inner functions that ran and
// omits the top level). That function is what gives the script's length, which is
// how a script is matched to its text. So a window is folded raw, by scriptId, and
// lengths are resolved once at afterAll from whichever window saw each top level.
// Resolved that way, the UNION of the windows is what one take would have reported,
// and that union is the footprint today's rule reads; the split is extra data.
function newAcc() { return { loaded: new Set(), scripts: new Map(), pkgs: new Set(), pkgsUnknown: false }; }
function mergeAcc(dst, src) {
  for (const f of src.loaded) dst.loaded.add(f);
  for (const k of src.pkgs) dst.pkgs.add(k);
  if (src.pkgsUnknown) dst.pkgsUnknown = true;
  for (const [id, e] of src.scripts) {
    let d = dst.scripts.get(id);
    if (!d) { d = { file: e.file, offs: new Set() }; dst.scripts.set(id, d); }
    for (const v of e.offs) d.offs.add(v);
  }
}
function fold(st, result, acc) {
  const filePrefix = 'file://' + st.repoRoot + '/';
  for (const s of result) {
    if (!s.url.startsWith('file://')) continue;
    if (s.url.includes('/node_modules/')) {
      const k = pkgOf(decodeURIComponent(s.url.slice(7)).split('?')[0], st.repoRoot);
      if (k) acc.pkgs.add(k); else acc.pkgsUnknown = true; // a node_modules outside the repo
      continue;
    }
    if (!s.url.startsWith(filePrefix)) continue;
    const file = decodeURIComponent(s.url.slice(filePrefix.length)).split('?')[0];
    if (file === st.bootDigestFile) continue; // the digest's own module (see the boot marks)
    acc.loaded.add(file);
    if (!st.keyed(file)) continue; // test-side modules are tracked whole
    const r0 = s.functions[0]?.ranges[0];
    if (r0 && r0.startOffset === 0) st.lens.set(s.scriptId, r0.endOffset);
    let e = acc.scripts.get(s.scriptId);
    if (!e) { e = { file, offs: new Set() }; acc.scripts.set(s.scriptId, e); }
    for (let i = 1; i < s.functions.length; i++) {
      const r = s.functions[i].ranges[0];
      if (r && r.count > 0) e.offs.add(r.startOffset);
    }
    // functions[0] is an inner function when the top level is absent: count it too.
    if (r0 && r0.startOffset !== 0 && r0.count > 0) e.offs.add(r0.startOffset);
  }
}
/** Resolve folded windows to { loaded, exec, unmapped, pkgs, pkgsUnknown } against the module map. */
function resolveAcc(st, ...accs) {
  const all = newAcc(); for (const a of accs) mergeAcc(all, a);
  const exec = new Map(); const unmapped = new Set();
  for (const [id, e] of all.scripts) {
    const mm = st.modules.get(path.join(st.repoRoot, e.file)) ?? st.rawModule(e.file);
    // As in takeFootprint: exactly one text for the module, and the length V8 saw.
    if (!mm || mm.variants.size !== 1 || mm.len !== st.lens.get(id)) { unmapped.add(e.file); continue; }
    let o = exec.get(e.file);
    if (!o) { o = { code: mm.sha, offs: new Set(), ...(mm.raw ? { raw: true } : {}) }; exec.set(e.file, o); }
    for (const v of e.offs) o.offs.add(v);
  }
  for (const f of unmapped) exec.delete(f);
  return { loaded: all.loaded, exec, unmapped, pkgs: all.pkgs, pkgsUnknown: all.pkgsUnknown };
}
const execJson = (r) => Object.fromEntries([...r.exec].sort(([a], [b]) => (a < b ? -1 : 1)).map(([f, e]) => [f, { code: e.code, offs: [...e.offs].sort((x, y) => x - y), ...(e.raw ? { raw: true } : {}) }]));
const entriesJson = (m) => Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([src, keys]) => [src, [...keys].sort()]));
const addAll = (into, from) => { for (const x of from) into.add(x); return into; };

/** How long a file's coverage takes may take before the file is recorded as "no
 *  footprint" (it then runs next time). Under vitest's default 30 s hook timeout. */
function takeBudgetMs() {
  const n = Number(process.env.TRACEGATE_TAKE_BUDGET_MS);
  return Number.isFinite(n) && n > 0 ? n : 20_000;
}

/**
 * The windowed recorder for one test file (phases, a warm worker, or both).
 *
 * WARM WORKERS. Without isolation a worker evaluates a module once for all the files it
 * runs, and binary coverage reports a function only in the first take after it ran. So
 * an earlier file's modules and functions are part of a later file's starting state but
 * never show up in its own windows. A warm file's footprint is therefore its own windows
 * PLUS everything the worker recorded before it (modules, functions, reads, key reads,
 * entries, packages, git and subprocess use): a superset, which can only cause extra
 * runs, never hide one. Under the split that inherited state is TEST phase, never
 * start-up, so a change to it is never absorbed. A file whose recording was lost (a
 * take that did not settle, or an afterAll that never ran) breaks that chain: every
 * later file of the worker then records no footprint, and runs next time.
 */
function installWindows(st, { afterAll, beforeAll, expect, warm, bootDigest, bootDigestFile }) {
  if (st.cum === undefined) {
    st.warm = warm; st.cum = newAcc(); st.cumReads = new Set(); st.cumEntries = new Map(); st.cumKeyReads = new Map();
    st.cumGit = false; st.cumSubprocess = false; st.cumPkgsUnknown = false; st.lens = new Map();
  }
  // A warm file whose afterAll never ran (a collection error, or every test skipped)
  // left its state in this worker but never reached the carried state below.
  if (st.warm && st.fileOpen) { st.cumBroken = true; st.cumBrokenWhy = 'an earlier file in this warm worker never finished recording (its afterAll did not run)'; }
  st.fileOpen = true;
  // Script lengths are facts of a script, and a warm worker keeps its scripts.
  if (!st.warm) st.lens = new Map();
  st.bootDigest = st.phases ? bootDigest : undefined;
  st.bootDigestFile = bootDigestFile;
  st.test = newAcc(); st.boot = newAcc(); st.imp = newAcc();
  st.testReads = new Set(); st.bootReads = new Set(); st.impReads = new Set();
  st.bootN = 0; st.digests = []; st.bootErr = null; st.pending = []; st.impDone = false;
  st.phase = 'imp'; st.entries = { imp: new Map(), boot: new Map(), test: new Map() };
  if (st.phases && typeof beforeAll === 'function') beforeAll(() => st.markImportEnd());

  afterAll(async () => {
    const testPath = expect.getState().testPath ?? '';
    const testFile = testPath.startsWith(st.repoRoot + '/') ? testPath.slice(st.repoRoot.length + 1) : testPath;
    const name = createHash('sha256').update(testFile).digest('hex').slice(0, 24) + '.json';
    // A recorder must never turn a passing file red, so the wait for the takes is
    // BOUNDED. A file whose takes do not settle in time gets an explicit "no footprint"
    // record (ingest then drops its footprints, so it runs next time).
    const budgetMs = takeBudgetMs();
    const TIMEOUT = Symbol('timeout');
    let timer;
    const settled = await Promise.race([
      Promise.all(st.pending).then(() => st.session.post('Profiler.takePreciseCoverage')),
      new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), budgetMs); }),
    ]).finally(() => clearTimeout(timer));
    if (settled === TIMEOUT && st.warm) st.cumBroken = true;
    if (settled === TIMEOUT || (st.warm && st.cumBroken)) {
      const reason = settled === TIMEOUT
        ? `coverage takes did not settle within ${budgetMs} ms (${st.pending.length} mark take(s) pending)`
        : `${st.cumBrokenWhy ?? 'an earlier file in this warm worker recorded no footprint'}, so this file's starting state is unknown`;
      process.stderr.write(`tracegate: ${testFile}: no footprint recorded: ${reason}\n`);
      st.write(path.join(st.outDir, 'raw', name), JSON.stringify({ v: 2, testFile, node: process.version, noFootprint: { reason } }));
      st.fileOpen = false;
      return;
    }
    fold(st, settled.result, st.test);
    addAll(st.testReads, st.reads);
    const mine = [st.test, st.boot, st.imp];
    const all = resolveAcc(st, ...mine, ...(st.warm ? [st.cum] : []));
    const keyReads = new Map([...st.keyReads].map(([f, ks]) => [f, new Set(ks)]));
    if (st.warm) for (const [f, ks] of st.cumKeyReads) addAll(keyReads.get(f) ?? keyReads.set(f, new Set()).get(f), ks);
    // Packages, as in takeFootprint: every package script the worker has, plus every
    // package read as a file in this worker (both per worker, so a superset).
    const pkgsUnknown = !st.pkgsKnown || all.pkgsUnknown || (st.warm && st.cumPkgsUnknown);
    const pkgs = addAll(new Set(all.pkgs), st.pkgReads);
    const reads = addAll(addAll(addAll(new Set(st.testReads), st.bootReads), st.impReads), st.warm ? st.cumReads : []);
    const out = { v: 2, testFile, node: process.version, platform: process.platform, arch: process.arch, loaded: [...all.loaded].sort(), exec: execJson(all), unmapped: [...all.unmapped].sort(), reads: [...reads].sort(), pkgs: pkgsUnknown ? null : [...pkgs].sort() };
    if (st.git.used || (st.warm && st.cumGit)) out.git = true;
    out.subprocess = !!st.git.subprocess || (st.warm && st.cumSubprocess);
    if (keyReads.size) out.keyReads = Object.fromEntries([...keyReads].sort(([a], [b]) => (a < b ? -1 : 1)).map(([f, ks]) => [f, [...ks].sort()]));
    if (st.warm) out.warm = true;
    if (st.phases && (st.bootN || st.impDone)) {
      // The split. In a warm worker what earlier files left behind is TEST phase.
      const test = new Map([...st.entries.test].map(([k, v]) => [k, new Set(v)]));
      if (st.warm) for (const [src, keys] of st.cumEntries) addAll(test.get(src) ?? test.set(src, new Set()).get(src), keys);
      out.boot = {
        n: st.bootN,
        exec: execJson(resolveAcc(st, st.boot)),
        testExec: execJson(resolveAcc(st, st.test, ...(st.warm ? [st.cum] : []))),
        impExec: execJson(resolveAcc(st, st.imp)),
        reads: [...st.bootReads].sort(),
        testReads: [...addAll(new Set(st.testReads), st.warm ? st.cumReads : [])].sort(),
        impReads: [...st.impReads].sort(),
        digests: st.digests,
        entries: { imp: entriesJson(st.entries.imp), boot: entriesJson(st.entries.boot), test: entriesJson(test) },
        ...(st.bootErr ? { error: st.bootErr } : {}),
      };
    }
    st.write(path.join(st.outDir, 'raw', name), JSON.stringify(out));
    if (st.warm) {
      for (const acc of mine) mergeAcc(st.cum, acc);
      addAll(st.cumReads, reads);
      for (const m of Object.values(st.entries)) for (const [src, keys] of m) addAll(st.cumEntries.get(src) ?? st.cumEntries.set(src, new Set()).get(src), keys);
      for (const [f, ks] of st.keyReads) addAll(st.cumKeyReads.get(f) ?? st.cumKeyReads.set(f, new Set()).get(f), ks);
      if (pkgsUnknown) st.cumPkgsUnknown = true;
      if (st.git.used) st.cumGit = true;
      if (st.git.subprocess) st.cumSubprocess = true;
    }
    st.fileOpen = false;
  });
}

async function init(outDir, repoRoot, srcPrefix, callCount = false, keyed = null, phases = false, nativeSrc = false) {
  // The root as V8 reports it in script URLs: symlinks resolved (macOS /tmp is one).
  try { repoRoot = fs.realpathSync.native(repoRoot); } catch { /* keep as given */ }
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  // callCount:false + detailed:false is V8's cheapest coverage mode: function
  // granularity, executed or not — exactly what a footprint needs. In this
  // ("binary") mode a function is reported as executed only in the first take
  // after it ran; that is why there is exactly one take per test file. It is
  // right only when every test file evaluates fresh scripts (Vitest). A runner
  // that reuses compiled scripts across files asks for call counts (callCount).
  await session.post('Profiler.startPreciseCoverage', { callCount: !!callCount, detailed: false });

  const reads = new Set();
  const pkgReads = new Set(); // packages read as files (data, package.json), per worker
  const st0 = { pkgsKnown: true };
  const modules = new Map(); // absolute source path → { len, sha }
  const realCache = new Map();
  const realpath = fs.realpathSync.native;
  const write = fs.writeFileSync; // captured before wrapping, so our own writes are not reads
  const readOwn = fs.readFileSync; // likewise: the recorder's own reads are not the test's
  const prefixRoot = repoRoot + '/';
  const rec = (p) => {
    try {
      if (typeof p !== 'string' && !(p instanceof URL)) return;
      const abs = path.resolve(p instanceof URL ? p.pathname : p);
      let r = realCache.get(abs);
      if (r === undefined) {
        try { r = realpath(abs); } catch { r = abs; } // a probe of a missing path is still an input
        realCache.set(abs, r);
      }
      if (r.startsWith(prefixRoot) && !r.includes('/node_modules/')) reads.add(r.slice(prefixRoot.length));
      // A package read as a file is an input of the package's. A read in a dot
      // directory (`.vite` caches) is not a package; one outside the repo is unknown.
      else if (r.includes('/node_modules/')) { const k = pkgOf(r, repoRoot); if (k) pkgReads.add(k); else if (!r.startsWith(prefixRoot)) st0.pkgsKnown = false; }
    } catch { /* tracing must never change behaviour */ }
  };
  const codesDir = path.join(outDir, 'codes');
  fs.mkdirSync(codesDir, { recursive: true });
  // Vitest compiles through runInThisContext; Jest (30) through compileFunction,
  // looked up on the node:vm module at call time, with the module's code as its
  // body. Either way the text V8 reports offsets into is the text seen here.
  for (const fnName of ['runInThisContext', 'runInContext', 'compileFunction']) {
    const orig = vm[fnName];
    vm[fnName] = function (code, ...rest) {
      try {
        const opts = fnName === 'runInThisContext' ? rest[0] : rest[1];
        let file = typeof opts === 'object' && opts ? opts.filename : typeof opts === 'string' ? opts : null;
        if (typeof file === 'string' && file.startsWith('file://')) file = decodeURIComponent(file.slice(7));
        // Isolation re-evaluates every module for every test file, with the SAME
        // text (the tree must not change mid-run), so each module's text is
        // hashed and written once per worker and only its id is kept after that.
        // Every distinct text is kept as a variant: a module compiled with two
        // different texts in one worker cannot be mapped (which text did V8 run?).
        const prev = typeof file === 'string' ? modules.get(file) : undefined;
        if (typeof code === 'string' && typeof file === 'string' && file.startsWith(prefixRoot) && prev?.ref !== code) {
          const sha = createHash('sha1').update(code).digest('hex');
          const p = path.join(codesDir, sha + '.js');
          if (!fs.existsSync(p)) { const tmp = `${p}.${process.pid}`; write(tmp, code); fs.renameSync(tmp, p); }
          // vitest ≥ 5.1.1 inlines a module's source map only when an inspector is
          // open; the module runner still holds it (`meta.sourceMap`, the fetch
          // result). Written beside the text, never into it: V8's offsets are into
          // the text as compiled, so the text must stay byte-identical.
          const mp = path.join(codesDir, sha + '.map.json');
          if (!code.includes('//# sourceMappingURL=data:application/json') && !fs.existsSync(mp)) {
            const sm = runnerSourceMap(opts?.filename);
            if (sm) { const tmp = `${mp}.${process.pid}`; write(tmp, typeof sm === 'string' ? sm : JSON.stringify(sm)); fs.renameSync(tmp, mp); }
          }
          const variants = prev?.variants ?? new Set(); variants.add(sha);
          modules.set(file, { len: code.length, sha, ref: code, variants });
        }
      } catch { /* recording must never change behaviour */ }
      return orig.call(this, code, ...rest);
    };
  }
  const wrap = (obj, names) => {
    for (const n of names) {
      const orig = obj[n];
      if (typeof orig !== 'function') continue;
      obj[n] = function (p, ...rest) {
        rec(p);
        return orig.call(this, p, ...rest);
      };
    }
  };
  wrap(fs, FS_SYNC);
  wrap(fs, FS_CB);
  wrap(fsp, FSP);
  // glob(pattern | patterns, { cwd }): the directory a pattern starts in (its static
  // prefix) is read, like readdir, so a change anywhere under it counts. Inside a
  // package it is a read of that package, unless the pattern can leave it (`**`, or a
  // nested node_modules). Outside node_modules, a pattern that can descend into one
  // (it names node_modules, or a bounded walk under its base finds one, or cannot
  // finish) reads packages no one can name: the file's package list becomes unknown.
  const readdirOwn = fs.readdirSync;
  const nmUnder = new Map();
  const hasNodeModulesUnder = (dir) => {
    if (nmUnder.has(dir)) return nmUnder.get(dir);
    let found = false; let seen = 0; const stack = [dir];
    while (stack.length && !found) {
      const d = stack.pop();
      if (++seen > 4000) { found = true; break; } // could not finish: assume it can
      let ents; try { ents = readdirOwn.call(fs, d, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) { if (!e.isDirectory()) continue; if (e.name === 'node_modules') { found = true; break; } if (e.name !== '.git') stack.push(path.join(d, e.name)); }
    }
    nmUnder.set(dir, found);
    return found;
  };
  const MAGIC = /[*?[\]{}!()+@]/;
  const recGlob = (patterns, opts) => {
    try {
      const cwd = opts && typeof opts === 'object' && typeof opts.cwd === 'string' ? opts.cwd : opts?.cwd instanceof URL ? opts.cwd.pathname : process.cwd();
      for (const pat of Array.isArray(patterns) ? patterns : [patterns]) {
        if (typeof pat !== 'string') { st0.pkgsKnown = false; continue; }
        const abs = path.resolve(cwd, pat);
        const segs = abs.split('/');
        const i = segs.findIndex((x) => MAGIC.test(x));
        const base = i < 0 ? abs : segs.slice(0, i).join('/') || '/';
        const rest = i < 0 ? '' : segs.slice(i).join('/');
        rec(base);
        if (base.includes('/node_modules/') || base.endsWith('/node_modules')) {
          const k = pkgOf(base + '/', repoRoot);
          if (!k || rest.includes('**') || /(^|\/)node_modules(\/|$)/.test(rest)) st0.pkgsKnown = false;
        } else if (/node_modules/.test(rest) || (rest && rest.includes('**') && hasNodeModulesUnder(base))) {
          st0.pkgsKnown = false;
        }
      }
    } catch { /* tracing must never change behaviour */ }
  };
  for (const [where, n] of GLOBS) {
    const obj = where === 'fs' ? fs : fsp;
    const orig = obj[n];
    if (typeof orig !== 'function') continue;
    obj[n] = function (pattern, ...rest) { recGlob(pattern, typeof rest[0] === 'function' ? undefined : rest[0]); return orig.call(this, pattern, ...rest); };
  }
  // A test that runs `git` on this repository reads its history (runsGitHere). A test
  // that runs any other process is opaque (isGitCommand): its footprint says so, and it
  // is never reused across a change.
  const git = { used: false, subprocess: false };
  for (const [n, kind] of [['spawn', 'argv'], ['spawnSync', 'argv'], ['execFile', 'argv'], ['execFileSync', 'argv'], ['exec', 'shell'], ['execSync', 'shell'], ['fork', 'argv']]) {
    const orig = cp[n];
    if (typeof orig !== 'function') continue;
    const note = (file, args, opts) => {
      try {
        if ((n === 'fork' || !isGitCommand(kind, file)) && !git.subprocess && calledFromRepo(new Error().stack, repoRoot)) git.subprocess = true;
        else if (!git.used && runsGitHere(kind, file, args, opts, repoRoot, realpath)) git.used = true;
      } catch { /* recording must never change behaviour */ }
    };
    const wrapped = function (file, args, opts, ...rest) { note(file, args, opts); return orig.call(this, file, args, opts, ...rest); };
    // execFile and exec carry util.promisify.custom, which makes promisify() resolve
    // {stdout, stderr}. A wrapper without it promisifies generically and resolves a
    // bare string, so recording changed what a test's own code saw. Keep the custom
    // form, wrapped so a promisified call is recorded too.
    const custom = orig[promisify.custom];
    if (typeof custom === 'function') {
      Object.defineProperty(wrapped, promisify.custom, {
        value: function (file, args, opts, ...rest) { note(file, args, opts); return custom.call(this, file, args, opts, ...rest); },
        enumerable: false, writable: false, configurable: true,
      });
    }
    cp[n] = wrapped;
  }
  // Named imports of builtins (`import { readFileSync } from 'node:fs'`) bind the
  // ORIGINAL function unless this runs after patching. Without it a trace can
  // report zero repo reads where a real app test reads hundreds of files.
  syncBuiltinESMExports();

  fs.mkdirSync(path.join(outDir, 'raw'), { recursive: true });
  const keyedRe = keyed instanceof RegExp ? keyed : null;
  const raws = new Map();
  const st = { session, reads, keyReads: new Map(), git, modules, repoRoot, srcPrefix, outDir, write, pkgReads, phases,
    get pkgsKnown() { return st0.pkgsKnown; },
    // A module whose functions are keyed: the lane's src, or a `keyed` path elsewhere.
    // Test files are tracked whole wherever they live.
    keyed: (file) => !/\.(test|spec)\.tsx?$/.test(file) && (file.startsWith(srcPrefix) || (!!keyedRe && keyedRe.test(file))),
    // A keyed module Node loaded natively (no runner text) maps by its own source:
    // offset = character in the file. Marked `raw` so ingest applies no source map.
    // `nativeSrc` (the plain-Node runner, where no runner compiles anything) extends
    // that to the lane's src; under Vitest and Jest only `keyed` paths load natively.
    rawModule: (file) => {
      if (!/\.[cm]?js$/.test(file)) return null;
      if (!(keyedRe && keyedRe.test(file)) && !(nativeSrc && file.startsWith(srcPrefix))) return null;
      if (raws.has(file)) return raws.get(file);
      let m = null;
      try {
        const code = readOwn.call(fs, path.join(repoRoot, file), 'utf8');
        const sha = createHash('sha1').update(code).digest('hex');
        const p = path.join(codesDir, sha + '.js');
        if (!fs.existsSync(p)) { const tmp = `${p}.${process.pid}`; write(tmp, code); fs.renameSync(tmp, p); }
        m = { len: code.length, sha, raw: true, variants: new Set([sha]) };
      } catch { m = null; }
      raws.set(file, m);
      return m;
    } };
  if (!phases) return st;
  // The END OF IMPORT. Registered per file as a setup-file beforeAll, so it runs after
  // the test file's module graph evaluated and before its own hooks. It closes the
  // import window exactly as a first boot 'start' would, and is a no-op if the file
  // already booted during import (top-level await).
  st.markImportEnd = () => {
    try {
      if (!st.test || st.impDone || st.bootN > 0 || st.phase !== 'imp') return;
      st.impDone = true; st.phase = 'test';
      addAll(st.impReads, reads); reads.clear();
      st.pending.push(session.post('Profiler.takePreciseCoverage').then(({ result }) => fold(st, result, st.imp), (e) => { st.bootErr = String(e?.message ?? e); }));
    } catch (e) { st.bootErr = String(e?.message ?? e); }
  };
  // ENTRY-LEVEL reads. App code calls `globalThis.__tracegateEntry?.(source, key)` where
  // it consults one entry of a source that start-up built: a data file it parsed once
  // (source = its repo path, key = the entry) or any other start-up registry (source =
  // a name of your choice, key = the entry, '*' = it enumerated the whole source).
  // Filed under the window it ran in; only TEST-phase entries become dependences.
  globalThis.__tracegateEntry = (source, key) => {
    try {
      if (!st.entries || typeof source !== 'string' || typeof key !== 'string') return;
      const m = st.entries[st.phase] ?? st.entries.test;
      let set = m.get(source); if (!set) m.set(source, (set = new Set()));
      set.add(key);
    } catch { /* recording must never change behaviour */ }
  };
  // The BOOT MARKS: the app calls `globalThis.__tracegateBoot?.('start')` on entry to its
  // boot function and `('end', app)` on return. Synchronous: never awaits, never throws,
  // returns nothing, so the boot's scheduling is exactly what it is without them. A take
  // snapshots AND resets at the call, even un-awaited. At 'end' the lane's digest runs
  // SYNCHRONOUSLY between two takes and that window is DISCARDED with its reads: no other
  // code can run inside a synchronous call, so it holds exactly the digest's own calls,
  // and it reads the app as boot left it.
  globalThis.__tracegateBoot = (phase, app) => {
    try {
      if (!st.test) return; // before the first test file's install
      if (phase !== 'start' && phase !== 'end') return;
      // The first 'start' closes the import window; a later one closes a test body.
      const first = phase === 'start' && !st.impDone && st.bootN === 0;
      if (first) st.impDone = true;
      st.phase = phase === 'start' ? 'boot' : 'test';
      const target = first ? st.imp : phase === 'start' ? st.test : st.boot;
      addAll(first ? st.impReads : phase === 'start' ? st.testReads : st.bootReads, reads); reads.clear();
      st.pending.push(session.post('Profiler.takePreciseCoverage').then(({ result }) => fold(st, result, target), (e) => { st.bootErr = String(e?.message ?? e); }));
      if (phase !== 'end') return;
      st.bootN++;
      if (!st.bootDigest) return;
      let d;
      try { d = String(st.bootDigest(app)); } catch (e) { d = `error: ${e?.message ?? e}`; }
      st.pending.push(session.post('Profiler.takePreciseCoverage').then(() => {}, () => {})); // the digest's window: discarded
      reads.clear();
      st.digests.push(d);
    } catch (e) { st.bootErr = String(e?.message ?? e); }
  };
  return st;
}

/**
 * Keyed inputs: tell Tracegate that the current test read `key` of the data file
 * `file` (a repo path, absolute or relative to the root). A plugin that serves a
 * table to tests by key (an i18n catalog through `t()`, a feature-flag file) calls
 * it on every lookup. A change to that file then re-runs only the tests that read a
 * key whose value changed; a test with no recorded keys for it keeps the whole-file
 * rule. Only JSON files are compared by key. A no-op unless the recorder is on.
 *
 * Call it only for files your plugin reads on the test's behalf: a test that reads
 * the file in full itself (imports the JSON, or reads it with fs) must not be
 * narrowed to the keys the plugin saw. An imported JSON file is detected and keeps
 * the whole-file rule; a direct fs read cannot be told apart.
 */
export function recordKeyRead(file, key) {
  const st = globalThis.__tracegate;
  if (!st?.keyReads || typeof file !== 'string' || typeof key !== 'string' || !key) return;
  const root = st.repoRoot + '/';
  const rel = path.isAbsolute(file) ? (file.startsWith(root) ? file.slice(root.length) : null) : file.replace(/^\.\//, '');
  if (!rel || rel.startsWith('../')) return;
  let ks = st.keyReads.get(rel);
  if (!ks) st.keyReads.set(rel, (ks = new Set()));
  ks.add(key);
}
