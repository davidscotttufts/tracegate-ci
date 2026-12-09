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
//            repository (then nothing about packages is known; Phase 3).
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
const FS_SYNC = ['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'openSync', 'accessSync', 'opendirSync', 'createReadStream'];
const FS_CB = ['readFile', 'readdir', 'stat', 'lstat', 'access', 'open', 'opendir'];
const FSP = ['readFile', 'readdir', 'stat', 'lstat', 'access', 'open', 'opendir'];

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
  constructor(code, external = null) {
    this.len = code.length;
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
    this.mappings = map?.mappings?.split(';') ?? null;
  }
  /** Original 1-based source line for a 0-based offset into the code, or null. */
  originalLine(offset) {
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
 * @param {{ afterAll: Function, expect: { getState(): { testPath?: string } }, repoRoot: string, srcPrefix: string }} o
 *   srcPrefix is the repo-relative source directory with a trailing `/` (e.g. `packages/api/src/`).
 */
export async function installRecorder({ afterAll, expect, repoRoot, srcPrefix }) {
  if (!process.env.TRACEGATE_RECORD) return;
  const st = await recorderState({ repoRoot, srcPrefix });
  // Module evaluation for this test file happens AFTER the setup files load, so
  // from here on, reads and executed functions belong to this file.
  // Coverage is NOT reset here: the previous file's afterAll take already reset
  // it, and whatever ran in between (its teardown, these setup files) is then
  // counted for this file. That can only ADD functions to a footprint, i.e. cause
  // extra runs, never hide one; and it saves one coverage take per file.
  st.reads.clear(); st.keyReads.clear(); if (st.git) { st.git.used = false; st.git.subprocess = false; }
  afterAll(() => takeFootprint(st, expect.getState().testPath ?? ''));
}

/** The recorder's per-worker state, created once (a runner adapter's own setup uses it). */
export async function recorderState({ repoRoot, srcPrefix, callCount = false }) {
  const g = globalThis;
  if (!g.__tracegate) g.__tracegate = await init(process.env.TRACEGATE_RECORD, repoRoot, srcPrefix, callCount);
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
      if (!file.startsWith(st.srcPrefix) || /\.(test|spec)\.tsx?$/.test(file)) continue; // test-side modules are tracked whole
      const mm = st.modules.get(path.join(st.repoRoot, file));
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
      exec[file] = { code: mm.sha, offs };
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

async function init(outDir, repoRoot, srcPrefix, callCount = false) {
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
  // A test that runs `git` on this repository reads its history (runsGitHere). A test
  // that runs any other process is opaque (isGitCommand): its footprint says so, and it
  // is never reused across a change.
  const git = { used: false, subprocess: false };
  for (const [n, kind] of [['spawn', 'argv'], ['spawnSync', 'argv'], ['execFile', 'argv'], ['execFileSync', 'argv'], ['exec', 'shell'], ['execSync', 'shell'], ['fork', 'argv']]) {
    const orig = cp[n];
    if (typeof orig !== 'function') continue;
    cp[n] = function (file, args, opts, ...rest) {
      try {
        if ((n === 'fork' || !isGitCommand(kind, file)) && !git.subprocess && calledFromRepo(new Error().stack, repoRoot)) git.subprocess = true;
        else if (!git.used && runsGitHere(kind, file, args, opts, repoRoot, realpath)) git.used = true;
      } catch { /* recording must never change behaviour */ }
      return orig.call(this, file, args, opts, ...rest);
    };
  }
  // Named imports of builtins (`import { readFileSync } from 'node:fs'`) bind the
  // ORIGINAL function unless this runs after patching. Without it a trace can
  // report zero repo reads where a real app test reads hundreds of files.
  syncBuiltinESMExports();

  fs.mkdirSync(path.join(outDir, 'raw'), { recursive: true });
  return { session, reads, keyReads: new Map(), git, modules, repoRoot, srcPrefix, outDir, write, pkgReads, get pkgsKnown() { return st0.pkgsKnown; } };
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
