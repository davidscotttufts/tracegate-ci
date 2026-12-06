// The predictor: test-impact selection from OBSERVED footprints.
//
// Every recorded vitest run deposits, per test file, a FOOTPRINT: the functions
// it executed, the modules it loaded and the repo files it read (recorder.mjs).
// A file's last green verdict is still valid on a later tree when nothing in its
// footprint changed in between, so a run only has to execute the files whose
// footprint a change touches.
//
// MODES (TRACEGATE / TRACEGATE_<LANE>):
//   shadow   run EVERYTHING; predict, then check the prediction.
//   enforce  run only what the prediction says, plus a uniform random AUDIT
//            sample of the files it would reuse. An audited file that fails is a MISS.
//   auto     (default) enforce once the lane has cleared its entry bar, else shadow.
//   off      do nothing.
// ENTRY BAR: ≥ P VERIFIED predictions (files predicted reusable that then ran and
// reported a result) on ≥ R distinct trees, spanning ≥ D days, and no un-triaged
// miss in the last missSuspendDays. A run that predicted nothing proves nothing, so
// runs alone do not count. A miss — a file predicted reusable that then FAILED — is
// a hole in the footprint. It drops `auto` back to shadow by itself, because the
// bar is re-checked on every run. No human has to notice.
//
// It can never turn a red into a green: a failing file's footprints are dropped,
// a tree that moved during the run is refused at ingest, footprints older than
// maxAgeHours are never reused, and any predictor error means "run".
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ctx, git, lane, lockfileOf, isTestFile, isTsFile, vitestTested, vitestVersion, FP_VERSION, STARTUP_BAR } from './config.mjs';
import { entryChanges, STARTUP_SHADOW_HEADER, STARTUP_MISSES_HEADER } from './startup.mjs';
import { depsBar, depsOnlyPackageJson, lockDiff, repoKey } from './deps.mjs';
import { model } from './model.mjs';
import { fullRunCounts, readPacket } from './red.mjs';
import { ModuleMap } from './recorder.mjs';
import { runnerOf } from './runners/index.mjs';
import {
  appendTsv, dropFps, getBlob, ledgerDir, otherHostNames, putBlob, readFps, readTsv, verifiedOf, writeFp,
  DEPS_HEADER, FULL_HEADER, FULLRED_HEADER, MISSES_HEADER, REASONS_HEADER, SEAM_HEADER, SHADOW_HEADER, TRIAGE_HEADER,
} from './ledger.mjs';

// ── replay state ─────────────────────────────────────────────────────────────
// `replay` (replay.mjs) evaluates decide() at a past head AS OF that run's clock,
// using only footprints recorded before it, optionally with some changed paths
// removed or the lockfile ignored. Nothing on a normal run path sets it.
export const REPLAY = { at: null, drop: null, ignoreLock: false };
const nowMs = () => (REPLAY.at === null ? Date.now() : REPLAY.at);
export const showAt = (commit, p) => { try { return git('show', `${commit}:${p}`); } catch { return null; } };
export const fpsFor = (ln, testFile) => readFps(ln, testFile, REPLAY.at);

export const head = () => git('rev-parse', 'HEAD').trim();
/**
 * The commit a selection predicts against. With uncommitted changes to tracked
 * files the tests run on the WORKING TREE, so that is what is compared: a commit
 * of it from `git stash create`, which writes no ref and no stash entry. Untracked
 * files need nothing: a new test has no footprint, and a new module is only
 * loaded through a tracked file that changed. `at` is null when the snapshot
 * fails (mid-merge, say): then nothing may be reused.
 */
export function treeUnderTest() {
  const H = head();
  if (!git('status', '--porcelain', '--untracked-files=no').trim()) return { head: H, at: H, dirty: false };
  try {
    const at = git('-c', 'user.name=tracegate', '-c', 'user.email=tracegate@localhost', 'stash', 'create').trim();
    return { head: H, at: at || H, dirty: !!at };
  } catch { return { head: H, at: null, dirty: true }; }
}
const hash16 = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
/** The lane's lockfile hash on the working tree ('none' without one). */
export function lockHash(laneName) {
  const ln = lane(laneName);
  const f = lockfileOf(ln);
  if (!f) return 'none';
  try { return hash16(fs.readFileSync(path.join(ctx().root, f))); } catch { return 'none'; }
}
/** The lane's lockfile hash at a commit ('none' without one). */
export function lockHashAt(laneName, commit) {
  const ln = lane(laneName);
  const f = lockfileOf(ln, (p) => showAt(commit, p) !== null);
  if (!f) return 'none';
  try { return hash16(execFileSync('git', ['-C', ctx().root, 'show', `${commit}:${f}`], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return 'none'; }
}

// The lane's test files, from THE RUNNER ITSELF (src/runners/). A hand-written pattern was wrong
// twice in practice (it missed whole test directories), and under enforce a file
// the selector does not know about would never run at all. If this fails,
// select fails, and the lane runs whole.
export function allTestFiles(ln) {
  if (process.env.TRACEGATE_TEST_LIST) return process.env.TRACEGATE_TEST_LIST.split('\n').filter(Boolean);
  const r = runnerOf(ln);
  const files = r.list(ln).map((f) => path.relative(ctx().root, fs.realpathSync.native(f)).split(path.sep).join('/'));
  if (!files.length) throw new Error(`${r.name} listed no test files in ${ln.dir || '.'}`);
  return files;
}

// ── ingest: raw footprints + verdicts → ledger ───────────────────────────────
export function ingest(o) {
  const ln = lane(o.lane);
  const run = o.run; if (!run || run === true) throw new Error('--run <dir> is required');
  const H = head();
  // A footprint is attributed to a commit, so it must describe THAT commit: a
  // dirty tree or a HEAD that moved during the run records nothing.
  const dirty = git('status', '--porcelain', '--untracked-files=no').trim();
  if (dirty) { console.log(`tracegate ingest (${ln.name}): working tree has uncommitted changes — nothing recorded.`); return { recorded: 0, refused: 'dirty' }; }
  if (o['expect-head'] && o['expect-head'] !== true && o['expect-head'] !== H) { console.log(`tracegate ingest (${ln.name}): HEAD moved during the run — nothing recorded.`); return { recorded: 0, refused: 'moved' }; }
  const results = loadResults(run, ln);
  const rawDir = path.join(run, 'raw');
  const raws = fs.existsSync(rawDir) ? fs.readdirSync(rawDir).filter((f) => f.endsWith('.json')) : [];
  const lock = lockHash(ln.name);
  const c = ctx();
  // Phase 3: packages the vitest main process loaded (vitest-reporter.mjs). Absent
  // or null = unknown, and the dependency rule does not apply to this run's footprints.
  let runnerPkgs = null; try { runnerPkgs = JSON.parse(fs.readFileSync(path.join(run, 'runner-pkgs.json'), 'utf8')); } catch { /* not recorded */ }
  const runnerBlob = Array.isArray(runnerPkgs) ? putBlob(runnerPkgs) : null;
  _fileInfo.clear(); refFiles.clear();
  let recorded = 0, dropped = 0, noVerdict = 0, unmapped = 0, mapped = 0, overBudget = 0, noFootprint = 0, phased = 0;
  // A hard time budget, so ingest never holds the end of a run for long.
  // Footprints written before the budget runs out are complete and valid; the
  // rest are simply not recorded this time (their files run next time).
  const budgetMs = 1000 * Number(o['budget-s'] ?? c.ingestBudgetSeconds);
  const t0 = Date.now();
  for (const f of raws) {
    if (Date.now() - t0 > budgetMs) { overBudget++; continue; }
    let raw; try { raw = JSON.parse(fs.readFileSync(path.join(rawDir, f), 'utf8')); } catch { continue; }
    const verdict = results.get(raw.testFile);
    if (!verdict) { noVerdict++; continue; }
    if (verdict.status !== 'passed') { dropFps(ln.name, raw.testFile); dropped++; continue; } // a red file must run next time
    // The recorder could not take this file's coverage in time (or a warm worker lost
    // its chain). No footprint is evidence of nothing: drop the older ones, so it runs.
    if (raw.noFootprint) { dropFps(ln.name, raw.testFile); noFootprint++; continue; }
    const keys = {}; const idents = new Set();
    for (const [file, ex] of Object.entries(raw.exec)) {
      // raw v2: { code: <sha of the compiled text>, offs: [V8 start offsets] },
      // mapped here, once per module per run, instead of in every test worker.
      // raw v1 (an array) is already source start lines.
      const startLines = Array.isArray(ex) ? ex : mapOffsets(run, ex);
      if (!startLines) { raw.unmapped.push(file); continue; }
      const fi = fileInfo(ln, file);
      if (!fi) continue;
      const ks = new Set();
      for (const l of startLines) {
        for (const k of fi.m.fnsStartingAt(l)) {
          ks.add(k);
          for (const w of fi.spanIdents(k)) idents.add(w);
        }
      }
      keys[file] = [...ks].sort();
    }
    unmapped += raw.unmapped.length; mapped += Object.keys(keys).length;
    // Reference closure: a referenced constant pulls in the names its initializer
    // uses. "Referenced" = named by an executed function, by any line of a
    // test-side module (assertions over a source table), or by a non-function
    // top-level statement of a loaded source module (`registerAll(FEATURES)`).
    // The last two are per-FILE facts, computed once per ingest (fileInfo) and
    // asked by name through refFiles, never re-scanned per test: rescanning every
    // loaded file per test made ingest take minutes on a large lane.
    const loaded = new Set(raw.loaded);
    const defs = [];
    const reads = new Set(raw.reads);
    const imported = new Set(); // JSON a module imports is read whole, whatever keys a plugin saw
    for (const file of raw.loaded) {
      const fi = isTsFile(file) ? fileInfo(ln, file) : null;
      if (!fi) continue;
      for (const d of fi.defs) defs.push(d);
      for (const j of fi.jsonImports) { reads.add(j); imported.add(j); }
    }
    // Every file a plugin reported is at least a whole-file input. It is narrowed to its
    // keys only when they can be compared: JSON natively, anything else through the
    // lane's `keyedExtract` command. An imported JSON was read whole.
    const reported = Object.entries(raw.keyReads ?? {}).filter(([, ks]) => Array.isArray(ks) && ks.length);
    for (const [f] of reported) reads.add(f);
    const keyed = reported.filter(([f]) => (f.endsWith('.json') ? !imported.has(f) : !!ln.keyedExtract));
    const referenced = (name) => {
      if (idents.has(name)) return true;
      const files = refFiles.get(name);
      if (files) for (const fl of files) if (loaded.has(fl)) return true;
      return false;
    };
    const consts = new Set();
    let grew = true;
    while (grew) {
      grew = false;
      for (const [file, name, initIdents] of defs) {
        const id = `${file}::${name}`;
        if (consts.has(id) || !referenced(name)) continue;
        consts.add(id); grew = true;
        for (const w of initIdents) idents.add(w);
      }
    }
    // The start-up split, when the recorder took one. Extra data: today's rule never
    // reads it, and a failure here only leaves the footprint unsplit.
    let bootFp = null;
    if (raw.boot) { try { bootFp = bootFields(ln, run, raw); phased++; } catch { bootFp = null; } }
    writeFp(ln.name, {
      v: FP_VERSION, lane: ln.name, testFile: raw.testFile, commit: H, node: raw.node, lock,
      // Where it ran (platformMismatch): ingest runs on the machine the recorder ran on.
      platform: raw.platform ?? process.platform, arch: raw.arch ?? process.arch,
      loaded: putBlob(raw.loaded), reads: putBlob([...reads].sort()), unmapped: raw.unmapped,
      ...(Array.isArray(raw.pkgs) && runnerBlob ? { pkgs: putBlob(raw.pkgs), runnerPkgs: runnerBlob } : {}),
      ...(keyed.length ? { keyReads: putBlob(Object.fromEntries(keyed)) } : {}),
      ...(raw.git ? { git: true } : {}),
      subprocess: raw.subprocess !== false,
      keys, consts: [...consts].sort(), durationMs: verdict.durationMs, recordedAt: new Date().toISOString(), host: c.host,
      ...(raw.warm ? { warm: true } : {}),
      ...(bootFp ? { boot: bootFp } : {}),
    });
    recorded++;
  }
  const share = mapped + unmapped ? (100 * unmapped / (mapped + unmapped)).toFixed(1) : '0.0';
  console.log(`tracegate ingest (${ln.name}): ${recorded} footprint(s) at ${H.slice(0, 9)} in ${Math.round((Date.now() - t0) / 1000)} s; ${dropped} dropped (not green); ${noVerdict} without a verdict; unmapped modules ${share}%.`);
  if (noFootprint) console.log(`tracegate ingest (${ln.name}): ${noFootprint} file(s) had no footprint (the recorder's coverage takes did not settle in time, or a warm worker lost an earlier file); they will run next time.`);
  if (phased) console.log(`tracegate ingest (${ln.name}): ${phased} footprint(s) carry the start-up split.`);
  if (overBudget) console.log(`tracegate ingest (${ln.name}): time budget (${budgetMs / 1000} s) reached — ${overBudget} file(s) not recorded this run; they will simply run next time.`);
  if (mapped + unmapped) appendTsv('seam-', SEAM_HEADER, [new Date().toISOString(), ln.name, H.slice(0, 12), share, vitestVersion(ln) ?? '']);
  if (Number(share) > SEAM_DEGRADED_PCT) {
    const v = vitestVersion(ln);
    const where = v ? `vitest ${v}${vitestTested(v) ? '' : ' (outside the tested range)'}` : 'this vitest';
    console.log(`\x1b[33mtracegate: DEGRADED TO SAFE — ${share}% of loaded modules could not be mapped; ${where} may have moved the recorder's seam (see src/recorder.mjs; \`tracegate doctor\` checks it). Predictions stay safe (unmapped ⇒ run) but get coarse.\x1b[0m`);
  }
  return { recorded, dropped, noVerdict, overBudget, noFootprint, phased, unmappedPct: Number(share) };
}

// Per-file facts for one ingest: the tree is fixed, so each file is read, parsed
// and scanned ONCE however many test files loaded it.
const _fileInfo = new Map();
const refFiles = new Map(); // identifier → files whose "always-running" text names it
const IDENT = /[A-Za-z_$][\w$]*/g;
function fileInfo(ln, file) {
  if (_fileInfo.has(file)) return _fileInfo.get(file);
  let fi = null;
  // Only a MISSING file may yield no info. A model() failure (no TypeScript
  // install, say) must throw: an empty key set reads as "executed nothing", and
  // every change to that file would then be skipped. Without this, a checkout
  // with no TypeScript silently turned several self-test RUN cases into SKIP.
  let src = null;
  try { src = fs.readFileSync(path.join(ctx().root, file), 'utf8'); } catch { /* not in this tree */ }
  if (src !== null) {
    const m = model(src, file);
    const testSide = !file.startsWith(ln.srcPrefix) || isTestFile(file);
    const always = new Set();
    m.lines.forEach((text, i) => {
      if (!testSide && !m.keysAt(i + 1).includes('<top>')) return;
      for (const w of text.match(IDENT) ?? []) always.add(w);
    });
    // Only TS modules hold references. A JSON module also reaches the executed
    // set (vitest evaluates it through the same vm path) and parses as one big
    // expression whose every word would look like a reference.
    if (isTsFile(file)) for (const w of always) { let s = refFiles.get(w); if (!s) refFiles.set(w, (s = [])); s.push(file); }
    const spanIdentCache = new Map();
    fi = {
      m,
      defs: [...m.consts].map(([name, init]) => [file, name, init.match(IDENT) ?? []]),
      jsonImports: m.jsonImports.map((j) => path.posix.normalize(path.posix.join(path.posix.dirname(file), j))),
      spanIdents(k) {
        let r = spanIdentCache.get(k);
        if (!r) {
          const sp = m.spanOf(k); const set = new Set();
          if (sp) for (let i = sp.s; i <= sp.e; i++) for (const w of m.lines[i - 1]?.match(IDENT) ?? []) set.add(w);
          spanIdentCache.set(k, (r = [...set]));
        }
        return r;
      },
    };
  }
  _fileInfo.set(file, fi);
  return fi;
}

// ── the start-up split, ingest side (src/startup.mjs) ────────────────────────
// Keys executed per window, mapped like `exec`. The start-up-only part is what the test
// touched only inside start-up. testConsts is the constant closure of the TEST phase
// alone (the same rule as `consts`, seeded only by test-phase code and by test-side
// files). Stored as one blob; extra data that today's rule never reads.
function phaseKeys(ln, run, execObj, idents, failed) {
  const out = {};
  for (const [file, ex] of Object.entries(execObj ?? {})) {
    const startLines = Array.isArray(ex) ? ex : mapOffsets(run, ex);
    const fi = startLines ? fileInfo(ln, file) : null;
    if (!fi) { failed?.add(file); continue; }
    const ks = new Set();
    for (const l of startLines) for (const k of fi.m.fnsStartingAt(l)) { ks.add(k); if (idents) for (const w of fi.spanIdents(k)) idents.add(w); }
    out[file] = [...ks].sort();
  }
  return out;
}
/** App source: the lane's src (not tests), or a keyed path outside it. Start-up wiring
 *  when it runs during import; a test file or helper evaluated then is the test's own. */
function isAppSource(ln, p) {
  if (isTestFile(p)) return false;
  if (p.startsWith(ln.srcPrefix)) return !/(^|\/)(__tests__|test|tests)\//.test(p.slice(ln.srcPrefix.length));
  return !!ln.startup?.keyed?.test(p);
}
const TEST_SIDE_READ = /(^|\/)(__tests__|test|tests|fixtures)\/|\.(test|spec)\.tsx?$/;
function bootFields(ln, run, raw) {
  const b = raw.boot;
  const testIdents = new Set();
  const testUnmapped = new Set();
  const testKeys = phaseKeys(ln, run, b.testExec, testIdents, testUnmapped);
  const bootKeys = phaseKeys(ln, run, b.exec, null);
  // The IMPORT window: app source evaluated on import is start-up wiring (an app whose
  // features register as their modules evaluate). A test file or test helper evaluated
  // then is the test's own code.
  const impBoot = {}, impTest = {};
  for (const [file, e] of Object.entries(b.impExec ?? {})) (isAppSource(ln, file) ? impBoot : impTest)[file] = e;
  const merge = (into, from) => { for (const [file, ks] of Object.entries(from)) into[file] = [...new Set([...(into[file] ?? []), ...ks])].sort(); };
  merge(bootKeys, phaseKeys(ln, run, impBoot, null));
  merge(testKeys, phaseKeys(ln, run, impTest, testIdents, testUnmapped));
  const keys = {};
  for (const [file, ks] of Object.entries(bootKeys)) {
    if (testUnmapped.has(file)) continue; // the test window could not be read: nothing of it is start-up only
    const t = new Set(testKeys[file] ?? []);
    const only = ks.filter((k) => !t.has(k));
    if (only.length) keys[file] = only;
  }
  // Import-time reads of test fixtures stay test reads; the rest (manifests, schemas
  // read as modules evaluate) are start-up reads.
  const testReads = new Set(b.testReads ?? []);
  for (const r of b.impReads ?? []) if (TEST_SIDE_READ.test(r)) testReads.add(r);
  const reads = [...new Set([...(b.reads ?? []), ...(b.impReads ?? [])])].filter((r) => !testReads.has(r)).sort();
  const loaded = new Set(raw.loaded);
  const defs = [];
  for (const file of raw.loaded) { const fi = isTsFile(file) ? fileInfo(ln, file) : null; if (fi) for (const d of fi.defs) defs.push(d); }
  // A constant is test-used when a function the TEST phase ran names it, or a loaded
  // test-side file names it. App source that names it from start-up code is start-up
  // wiring, which the digest stands for.
  const testConsts = new Set();
  const referenced = (name) => { if (testIdents.has(name)) return true; const fl = refFiles.get(name); if (fl) for (const f of fl) if (loaded.has(f) && !isAppSource(ln, f)) return true; return false; };
  for (let grew = true; grew;) {
    grew = false;
    for (const [file, name, initIdents] of defs) {
      const id = `${file}::${name}`;
      if (testConsts.has(id) || !referenced(name)) continue;
      testConsts.add(id); grew = true;
      for (const w of initIdents) testIdents.add(w);
    }
  }
  const ds = b.digests ?? [];
  const digest = !b.error && ds.length && ds.length === b.n && !ds.some((d) => String(d).startsWith('error:'))
    ? crypto.createHash('sha256').update(ds.join('\n')).digest('hex').slice(0, 32) : null;
  // Entry reads made in the TEST phase. Import-window entries are start-up's: the
  // recorder cannot tell the caller, so a test file's own import-time entry reads are
  // filed as start-up too (a known gap, see docs/guide.md).
  const entries = b.entries?.test ?? null;
  return { n: b.n, digest, only: putBlob({ keys, reads, testFiles: Object.keys(testKeys).sort(), testConsts: [...testConsts].sort(), ...(entries ? { entries } : {}) }) };
}

const _maps = new Map();
function mapOffsets(run, ex) {
  const mk = run + '\0' + ex.code + (ex.raw ? '\0raw' : '');
  let mm = _maps.get(mk);
  if (mm === undefined) {
    try {
      let ext = null; try { ext = fs.readFileSync(path.join(run, 'codes', ex.code + '.map.json'), 'utf8'); } catch { /* inline, or none */ }
      mm = new ModuleMap(fs.readFileSync(path.join(run, 'codes', ex.code + '.js'), 'utf8'), ext, { raw: !!ex.raw });
    } catch { mm = null; }
    _maps.set(mk, mm);
  }
  if (!mm || !mm.mapped) return null;
  const lines = new Set();
  for (const off of ex.offs) { if (off < mm.prefix) continue; const l = mm.originalLine(off); if (l) lines.add(l); }
  return [...lines];
}

/** How many recorded modules in a run's raw footprints map to source, and how many do not
 *  (`tracegate doctor`'s seam canary; ingest counts the same way). */
export function seamShare(run) {
  let mapped = 0, unmapped = 0;
  const rawDir = path.join(run, 'raw');
  for (const f of fs.existsSync(rawDir) ? fs.readdirSync(rawDir).filter((x) => x.endsWith('.json')) : []) {
    let raw; try { raw = JSON.parse(fs.readFileSync(path.join(rawDir, f), 'utf8')); } catch { continue; }
    unmapped += raw.unmapped.length;
    for (const ex of Object.values(raw.exec)) (Array.isArray(ex) || mapOffsets(run, ex) ? mapped++ : unmapped++);
  }
  return { mapped, unmapped };
}

/** Per-file verdicts from the runner's JSON results (`<run>/results.json`). */
export function loadResults(run, ln = null) {
  const out = new Map();
  let j; try { j = JSON.parse(fs.readFileSync(path.join(run, 'results.json'), 'utf8')); } catch { return out; }
  const root = ctx().root;
  for (const r of runnerOf(ln ?? { runner: 'vitest' }).parseResults(j)) {
    let name = r.name; try { name = fs.realpathSync.native(name); } catch { /* as reported */ }
    out.set(path.relative(root, name).split(path.sep).join('/'), { status: r.status, durationMs: r.durationMs });
  }
  return out;
}

// ── decide: may this file's verdict be reused on tree H? ─────────────────────
const _changes = new Map();
export function clearChangeCache() { _changes.clear(); _depsBar.clear(); }
function changesSince(C, H) {
  const ck = C + '..' + H + (REPLAY.drop ? ' -' + REPLAY.drop.source : '');
  if (_changes.has(ck)) return _changes.get(ck);
  let res;
  try {
    git('cat-file', '-e', C + '^{commit}');
    res = git('diff', '--no-renames', '--name-status', C, H).trim().split('\n').filter(Boolean)
      .map((l) => { const [st, p] = l.split('\t'); return { st, path: p, keys: null }; })
      .filter((c) => !(REPLAY.drop && REPLAY.drop.test(c.path)));
  } catch { res = null; } // commit gone (garbage-collected) → unknown → run
  _changes.set(ck, res);
  return res;
}

function changedKeys(C, H, ch) {
  if (ch.keys) return ch.keys;
  const keys = new Set();
  const diff = git('diff', '-U0', C, H, '--', ch.path);
  let pre = null, post = null;
  // A missing side is an add or a delete. A model() error is NOT: it propagates,
  // and select turns it into "run" (predictor error) instead of "nothing changed".
  const before = showAt(C, ch.path), after = showAt(H, ch.path);
  if (before !== null) pre = model(before, ch.path);
  if (after !== null) post = model(after, ch.path);
  // Hunks with their text, so a modified line can be narrowed to the columns that
  // actually changed (common prefix/suffix). A line diff alone cannot tell
  // `bar()` → `bar() + 1` (inside a callback) from an edit to the call around it.
  const hunks = diff.split(/^(?=@@ )/m).filter((h) => h.startsWith('@@'));
  for (const h of hunks) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(h);
    const oldStart = +m[1], oldN = m[2] === undefined ? 1 : +m[2], newStart = +m[3], newN = m[4] === undefined ? 1 : +m[4];
    const body = h.split('\n').slice(1);
    const removed = body.filter((l) => l.startsWith('-')).map((l) => l.slice(1));
    const added = body.filter((l) => l.startsWith('+')).map((l) => l.slice(1));
    const paired = Math.min(removed.length, added.length);
    for (let i = 0; i < Math.max(oldN, newN, 1); i++) {
      let r0 = 0, r1 = Infinity, a0 = 0, a1 = Infinity;
      if (i < paired) {
        const o = removed[i], n = added[i];
        let p = 0; while (p < o.length && p < n.length && o[p] === n[p]) p++;
        let q = 0; while (q < o.length - p && q < n.length - p && o[o.length - 1 - q] === n[n.length - 1 - q]) q++;
        r0 = p; r1 = o.length - q; a0 = p; a1 = n.length - q;
      }
      // Each side contributes only the characters it actually has: an insertion is
      // described by the new side, a deletion by the old side, an edit by both.
      // An old-side value import is tagged <import-old:SPEC>: dropping or editing
      // it can stop a side-effect module evaluating or reorder vi.mock, so it
      // always invalidates, even when SPEC was loaded.
      if (pre && i < oldN && r1 > r0) for (const k of pre.keysAt(oldStart + i, r0, r1)) keys.add(k.startsWith('<import:') ? `<import-old:${k.slice(8)}` : k);
      if (post && i < newN && a1 > a0) for (const k of post.keysAt(newStart + i, a0, a1)) keys.add(k);
    }
  }
  ch.keys = keys;
  return keys;
}

// Phase 3: what a lockfile change changed between two commits (cached per pair).
const _lockDiffs = new Map();
function lockDiffBetween(ln, C, H) {
  const lf = lockfileOf(ln, (p) => showAt(H, p) !== null);
  if (!lf) return null;
  const k = `${lf}\0${C}\0${H}`;
  if (!_lockDiffs.has(k)) {
    const d = lockDiff(showAt(C, lf), showAt(H, lf));
    _lockDiffs.set(k, d && { lockfile: lf, changed: new Set([...d.changed].map((x) => repoKey(lf, x))), native: d.native.map((x) => repoKey(lf, x)), versions: d.versions });
  }
  return _lockDiffs.get(k);
}
export function clearLockDiffCache() { _lockDiffs.clear(); }

/**
 * The dependency rule for one footprint whose lockfile hash differs (deps.mjs).
 * Returns { reason } when the file must run, or { covered } (the lockfile path and
 * any dependency-only package.json edits that the rule has accounted for).
 */
export function depsVerdict(ln, fp, H) {
  if (ctx().deps.mode === 'off') return { reason: 'lockfile changed' };
  const d = lockDiffBetween(ln, fp.commit, H);
  if (!d) return { reason: 'lockfile changed' };
  // A lockfile change that changed NO installed package (a release bumping the
  // root's own version, say) is not a dependency change at all: nothing any test
  // could have loaded moved. It needs neither the footprint's package lists nor the
  // rule's bar. `inert` keeps it out of the dependency rule's scoring.
  if (d.changed.size === 0 && d.native.length === 0) return { covered: d.lockfile, inert: true };
  if (!fp.pkgs || !fp.runnerPkgs) return { reason: 'lockfile changed (this footprint has no package lists)' };
  if (d.native.length) return { reason: `lockfile changed: a package with native code (${d.native[0]})` };
  let pkgs, runner; try { pkgs = new Set(getBlob(fp.pkgs)); runner = new Set(getBlob(fp.runnerPkgs)); } catch { return { reason: 'footprint blob missing' }; }
  for (const k of d.changed) if (runner.has(k)) return { reason: `lockfile changed: ${k} (loaded by the vitest process)` };
  for (const k of d.changed) if (pkgs.has(k)) return { reason: `lockfile changed: package ${k}` };
  return { covered: d.lockfile };
}

/** Is one footprint still valid on H? Returns null if valid, else the reason. `info.deps` is set when the dependency rule alone made it valid. */
/**
 * A verdict holds only on the os and cpu it was proven on: native bindings in
 * node_modules (esbuild, rollup, sharp, …) differ per platform, and no footprint
 * records them, so a ledger synced from a Linux machine must not let a macOS run reuse
 * its greens. A footprint with no platform (recorded by 0.12.0 or earlier) counts as this
 * machine's only when this host wrote it; a synced one without it never does.
 */
export function platformMismatch(fp, host = ctx().host, platform = process.platform, arch = process.arch) {
  const mine = !fp.host || fp.host === host;
  const p = fp.platform ?? (mine ? platform : null), a = fp.arch ?? (mine ? arch : null);
  return p === platform && a === arch ? null : `platform ${p ?? '?'}-${a ?? '?'} → ${platform}-${arch}${mine ? '' : ` (from ${fp.host})`}`;
}

export function invalidates(ln, testFile, fp, H, nodeVersion, lock, info = {}, ph = null) {
  if (fp.v !== FP_VERSION) return 'footprint format changed';
  if (fp.node !== nodeVersion) return `node ${fp.node} → ${nodeVersion}`;
  { const pm = platformMismatch(fp); if (pm) return pm; }
  let covered = null; let inert = false;
  if (fp.lock !== lock && !REPLAY.ignoreLock) {
    const dv = depsVerdict(ln, fp, H);
    if (dv.reason) return dv.reason;
    covered = dv.covered;
    inert = !!dv.inert;
  }
  const maxAge = ctx().maxAgeHours;
  const ageH = (nowMs() - Date.parse(fp.recordedAt)) / 3_600_000;
  if (!(ageH <= maxAge)) return `footprint older than ${maxAge} h (time-dependent tests)`;
  if (fp.commit === H) return null;
  // A test that ran `git` on this repository read its history (recorder.mjs
  // runsGitHere), and any other commit is new history. No file read shows that.
  if (fp.git) return `runs git: history changed since ${fp.commit.slice(0, 9)}`;
  // A test that ran another process depends on what that process read and ran, which
  // no footprint shows (recorder.mjs isGitCommand). A footprint with no answer (from a
  // recorder before 0.10.6) is treated the same way.
  if (fp.subprocess !== false) return 'runs a subprocess (its inputs are not recorded)';
  const ch = changesSince(fp.commit, H);
  if (!ch) return `footprint commit ${fp.commit.slice(0, 9)} unavailable`;
  let loaded, reads, keyReads = {};
  try { loaded = new Set(getBlob(fp.loaded)); reads = getBlob(fp.reads); if (fp.keyReads) keyReads = getBlob(fp.keyReads); } catch { return 'footprint blob missing'; }
  const consts = new Set(fp.consts);
  // The start-up split (`ph`, decideStartup), on a footprint that carries it. Every
  // branch it adds only ABSORBS a change that today's rule would run on; what it
  // absorbed is then reused only on an equal boot digest (the end of this function).
  let boot = null;
  if (ph && fp.boot?.only) {
    try { const b = getBlob(fp.boot.only); boot = { keys: b.keys ?? {}, reads: new Set(b.reads ?? []), testFiles: new Set(b.testFiles ?? []), testConsts: new Set(b.testConsts ?? []), entries: b.entries ?? null }; } catch { return 'footprint blob missing'; }
  }
  let absorbed = null;
  const absorb = (why) => { absorbed ??= why; };
  for (const c of ch) {
    const p = c.path;
    // A test FILE under a global directory (a setup dir's own __tests__) is not a
    // setup input: nothing loads it but itself, and if another test does load
    // it, the loaded-module check below still catches it. Treating it as global
    // made one edit to such a test re-run nearly a whole lane.
    // The dependency rule accounted for the lockfile, and for a package.json edit
    // that only moves dependency fields; any other edit to either is still global.
    // Only the GLOBAL rule is waived: a test that loaded or read the file itself
    // (one that reads the lockfile as data, say) still runs below.
    const waived = covered && (p === covered || (path.posix.basename(p) === 'package.json' && depsOnlyPackageJson(showAt(fp.commit, p), showAt(H, p))));
    if (!waived && ln.global.test(p) && !isTestFile(p)) return `global input ${p}`;
    if (p === testFile) return 'the test file changed';
    if (keyReads[p] && c.st !== 'D' && dataOnlyChange(ln, p, loaded, fp, H, c)) {
      // Keyed input (recordKeyRead): only the values this test looked up matter. It
      // comes before the loaded-module rule, because a table written as code (an i18n
      // module) is also a loaded module; but only for an edit to its data. An edit to
      // its code (a plural rule, a top-level call) falls through to the module rule.
      const moved = changedKey(ln, p, keyReads[p], fp.commit, H);
      if (moved === null) continue;
      return `read key ${moved} in ${p}`;
    }
    if (loaded.has(p)) {
      const isSrc = p.startsWith(ln.srcPrefix) && isTsFile(p) && !isTestFile(p);
      // The split judges keyed app code outside src per function, when it was keyed.
      const keyedOut = !isSrc && !!boot && !!ln.startup?.keyed?.test(p) && !isTestFile(p) && !!(fp.keys[p] || boot.keys[p]);
      if (!isSrc && !keyedOut) return `loaded module ${p}`;
      if (c.st === 'D') return `loaded module deleted ${p}`;
      if ((fp.unmapped ?? []).includes(p)) return `unmapped module ${p}`;
      const exec = fp.keys[p] ?? [];
      // Module-level text is start-up only when the test phase used nothing of p.
      const moduleBootOnly = !!boot && !boot.testFiles.has(p) && ![...boot.testConsts].some((id) => id.startsWith(p + '::'));
      for (const k of changedKeys(fp.commit, H, c)) {
        if (k === '<blank>' || k === '<import>') continue;
        if (k.startsWith('<import-old:')) return `import ${k.slice(12, -1)} removed or changed in ${p}`;
        if (k.startsWith('<import:')) return `value import ${k.slice(8, -1)} added or changed in ${p}`;
        if (k === '<top>' && moduleBootOnly) { absorb(`top-level change in ${p}`); continue; }
        if (k === '<top>') return `top-level change in ${p}`;
        if (boot && k.startsWith('<const:') && consts.has(`${p}::${k.slice(7, -1)}`) && !boot.testConsts.has(`${p}::${k.slice(7, -1)}`)) { absorb(`constant ${k.slice(7, -1)} in ${p}`); continue; }
        if (k.startsWith('<const:')) { if (consts.has(`${p}::${k.slice(7, -1)}`)) return `constant ${k.slice(7, -1)} in ${p}`; continue; }
        if (boot && exec.includes(k) && (boot.keys[p] ?? []).includes(k)) { absorb(`executed function ${k} in ${p}`); continue; }
        if (exec.includes(k)) return `executed function ${k} in ${p}`;
      }
      continue;
    }
    if (boot) {
      // An entry-level source read only by start-up: judged by the entries the test
      // read AFTER start-up. Read whole in the test phase, it is a plain read below.
      const ent = ln.startup?.entries?.[p];
      if (ent && reads.includes(p) && boot.reads.has(p)) {
        const changed = entryChanges(ent, showAt(fp.commit, p), showAt(H, p), ch.map((x) => x.path));
        if (changed === null) return `entry source ${p} unreadable`;
        const hit = (boot.entries?.[p] ?? []).find((k) => k === '*' || changed.has(k) || changed.has('*'));
        if (hit) return `entry ${hit} of ${p}`;
        absorb(`entry source ${p}`); continue;
      }
      const hits = reads.filter((r) => r === p || p.startsWith(r + '/'));
      if (hits.length && hits.every((r) => boot.reads.has(r))) { absorb(`read input ${p}`); continue; }
    }
    for (const r of reads) if (r === p || p.startsWith(r + '/')) return `read input ${p}`;
  }
  if (boot?.entries) {
    for (const [src, mine] of Object.entries(boot.entries)) {
      const ent = ln.startup?.entries?.[src];
      // An entry source also changes through the files it stands for, even when the
      // source file itself did not change.
      if (ent) {
        if (ent.files && !ch.some((x) => x.path === src)) {
          const changed = entryChanges(ent, '{}', '{}', ch.map((x) => x.path));
          const hit = changed && mine.find((k) => changed.has(k) || (k === '*' && changed.size));
          if (hit) return `entry ${hit} of ${src} (its files changed)`;
        }
      } else if (absorbed && mine.length) return `start-up change (${absorbed}) may change ${src}, which the test read after start-up`;
    }
  }
  if (absorbed) {
    if (!fp.boot?.digest || !ph.digestNow) return `start-up only (${absorbed}), but no boot digest to compare`;
    if (fp.boot.digest !== ph.digestNow) return `start-up only (${absorbed}), and the boot outcome changed`;
  }
  if (covered && !inert) info.deps = true;
  return null;
}

/** The first of `keys` whose value differs in file `p` between two commits, or null
 *  when none does. The key `*` means the test read the whole table: any edit counts.
 *  JSON is parsed here; any other file goes through the lane's `keyedExtract` command
 *  (the file's text on stdin, a JSON object of its values on stdout). A file that cannot
 *  be read that way at either side is one change ('*'). A key is looked up as a whole
 *  property name first (i18n keys hold dots), then as a dotted path. */
function changedKey(ln, p, keys, from, to) {
  const ta = showAt(from, p), tb = showAt(to, p);
  if (keys.includes('*') && ta !== tb) return '*';
  let a, b;
  try { a = valuesOf(ln, p, ta); b = valuesOf(ln, p, tb); } catch { return '*'; }
  const get = (o, k) => {
    if (o && typeof o === 'object' && Object.hasOwn(o, k)) return o[k];
    let v = o; for (const part of k.split('.')) { if (v === null || typeof v !== 'object' || !Object.hasOwn(v, part)) return undefined; v = v[part]; }
    return v;
  };
  for (const k of keys) if (JSON.stringify(get(a, k)) !== JSON.stringify(get(b, k))) return k;
  return null;
}

/** Did the edit to keyed file `p` touch only data? A non-module file is all data. In a
 *  loaded TypeScript module, every changed part must be a constant, a blank line or a
 *  type-only import; a model error is not data. */
function dataOnlyChange(ln, p, loaded, fp, H, c) {
  if (!loaded.has(p) || !isTsFile(p)) return true;
  try { return [...changedKeys(fp.commit, H, c)].every((k) => k === '<blank>' || k === '<import>' || k.startsWith('<const:')); } catch { return false; }
}

const _values = new Map(); // (lane, file, text hash) → values: one extractor run per table version
function valuesOf(ln, p, text) {
  if (text === null) return null;
  if (p.endsWith('.json')) return JSON.parse(text);
  if (!ln.keyedExtract) throw new Error('no keyedExtract');
  const k = `${ln.name}\0${p}\0${hash16(text)}`;
  if (_values.has(k)) return _values.get(k);
  const r = spawnSync(ln.keyedExtract, { shell: true, cwd: ctx().root, input: text, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 << 20, env: { ...process.env, TRACEGATE_KEYED_FILE: p }, stdio: ['pipe', 'pipe', 'inherit'] });
  if (r.error || r.status !== 0) throw new Error(`keyedExtract failed on ${p}`);
  const v = JSON.parse(r.stdout);
  if (!v || typeof v !== 'object') throw new Error('keyedExtract printed no object');
  _values.set(k, v);
  return v;
}

// The dependency rule's bar, read once per selection rather than once per file.
const _depsBar = new Map();
const depsBarOf = (l) => { if (!_depsBar.has(l)) _depsBar.set(l, depsBar(l)); return _depsBar.get(l); };

/** May testFile's last green verdict be reused on tree H? */
export function decide(testFile, H, nodeVersion, lock, laneName, ph = null) {
  const ln = lane(laneName);
  const fps = fpsFor(ln.name, testFile);
  if (!fps.length) return { run: true, reason: 'no footprint' };
  let first = null; let viaDeps = null;
  for (const fp of fps) {
    const info = {};
    const why = invalidates(ln, testFile, fp, H, nodeVersion, lock, info, ph);
    const after = ph && fp.boot?.only ? ' after start-up' : '';
    if (!why && info.deps) {
      // Valid only through the dependency rule: reuse it once that rule has met its
      // own bar; until then it runs, and the run scores what it would have reused.
      if (depsBarOf(ln.name).ok) return { run: false, deps: true, reason: `green at ${fp.commit.slice(0, 9)}; the lockfile changed, but no package it loaded did`, from: fp.commit, durationMs: fp.durationMs };
      viaDeps ??= fp; continue;
    }
    if (!why) return { run: false, reason: fp.commit === H ? 'green at this commit' : `green at ${fp.commit.slice(0, 9)}, nothing it depends on${after} changed`, from: fp.commit, durationMs: fp.durationMs };
    first ??= why;
  }
  if (viaDeps) return { run: true, depsWouldReuse: true, reason: 'lockfile changed (the dependency rule would reuse this; its bar is not met yet)' };
  return { run: true, reason: first };
}

// ── the start-up split, selection side (src/startup.mjs) ─────────────────────
// Whole-app tests (they enumerate a registry: a route table, every store, a catalog)
// read what start-up built through no per-entry accessor, so the split cannot see
// which entries they depend on: they keep today's rule. Matched on the test's source.
const _kit = new Map();
export function isKitTest(ln, testFile) {
  if (!ln.startup?.kit) return false;
  const k = `${ln.name}\0${testFile}`;
  if (!_kit.has(k)) { let t = ''; try { t = fs.readFileSync(path.join(ctx().root, testFile), 'utf8'); } catch { /* gone: not kit */ } _kit.set(k, ln.startup.kit.test(t)); }
  return _kit.get(k);
}
/**
 * May testFile's verdict be reused on tree H under the start-up split? decide()'s shape
 * plus `phased` (a kept footprint carries the split; without one the verdict is
 * today's) and `kit`. `digestNow`: the boot digest at H, or null (absorbs nothing).
 */
export function decideStartup(testFile, H, nodeVersion, lock, laneName, digestNow = null) {
  const ln = lane(laneName);
  const phased = fpsFor(ln.name, testFile).some((fp) => fp.boot?.only);
  if (isKitTest(ln, testFile)) return { ...decide(testFile, H, nodeVersion, lock, ln.name), phased, kit: true };
  return { ...decide(testFile, H, nodeVersion, lock, ln.name, { digestNow: digestNow || null }), phased };
}
/**
 * The split's OWN entry bar, stricter than any lane's: ≥ bar.observations runs in which
 * at least bar.phasedMin of the files were judged on a split footprint, over ≥ bar.days,
 * and NO miss of its own in the suspension window (only a `flake` triage lifts one; an
 * untriaged miss or a re-check that timed out suspends it). Its reuses are audited at
 * bar.earlyAudit until the lane's default bar would have been met, never below
 * bar.auditFloor, and never below the lane's rate.
 */
export function startupBar(laneName) {
  const ln = lane(laneName);
  const c = ctx();
  const b = ln.startup?.bar ?? STARTUP_BAR;
  const obs = readTsv('startup-shadow-').filter((r) => r.lane === ln.name && Number(r.files) > 0 && Number(r.phased) / Number(r.files) >= b.phasedMin);
  const vs = [...readTsv('triage-'), ...(c.red.escalate ? readTsv('escalations-') : [])].filter((t) => t.verdict === 'flake' || t.verdict === 'hole');
  vs.sort((x, y) => String(x.at).localeCompare(String(y.at)));
  const latest = new Map(); for (const t of vs) latest.set(`${t.lane}\0${t.file}\0${t.head}`, t.verdict);
  const misses = readTsv('startup-misses-').filter((r) => r.lane === ln.name && latest.get(`${r.lane}\0${r.file}\0${r.head}`) !== 'flake');
  const now = Date.now(), dayMs = 86_400_000;
  const recent = misses.filter((m) => (now - Date.parse(m.at)) / dayMs < c.missSuspendDays);
  const first = obs.length ? Math.min(...obs.map((r) => Date.parse(r.at))) : now;
  const spanDays = (now - first) / dayMs;
  const suspended = recent.length > 0;
  const ok = obs.length >= b.observations && spanDays >= b.days && !suspended;
  const auditRate = Math.max(spanDays < c.entryBar.days ? b.earlyAudit : c.audit, b.auditFloor);
  return { ok, observations: obs.length, spanDays: +spanDays.toFixed(1), suspended, missesTotal: misses.length, recentMisses: recent.length, auditRate, bar: b };
}
/**
 * Does the split SELECT this run? Only when the lane itself enforces and the split's
 * rule says so: `enforce`, or `auto` with its own bar met. Otherwise it is computed
 * beside today's rule and logged (shadow); `off` drops it.
 */
export function startupDecision(laneName, laneMode = effectiveMode(laneName)) {
  const ln = lane(laneName);
  if (!ln.startup) return { mode: 'off', why: 'the lane has no start-up split' };
  const want = ln.startup.rule;
  if (want === 'off') return { mode: 'off', why: 'startup.rule is off' };
  if (laneMode !== 'enforce') return { mode: 'shadow', why: `the lane is in ${laneMode}` };
  if (want === 'shadow' || want === 'enforce') return { mode: want, why: `startup.rule is ${want}` };
  const b = startupBar(ln.name);
  if (b.ok) return { mode: 'enforce', why: 'its own entry bar is met' };
  return { mode: 'shadow', why: b.suspended ? `suspended by ${b.recentMisses} recent miss(es) of its own` : `its own entry bar is not met (${b.observations}/${b.bar.observations} observations over ${b.spanDays}/${b.bar.days} days)` };
}
/** The split's decisions for one run; null on any failure (it never fails a run). */
function startupDecisions(ln, files, T, lock, today, sd, digestNow) {
  const t0 = Date.now();
  try {
    const decisions = {};
    let run = 0, phased = 0, kit = 0, todayRun = 0;
    for (const f of files) {
      let d;
      try { d = T.at ? decideStartup(f, T.at, process.version, lock, ln.name, digestNow) : { run: true, reason: 'uncommitted changes not snapshotted' }; } catch (e) { d = { run: true, reason: `predictor error: ${e.message}` }; }
      decisions[f] = { run: d.run, reason: d.reason, ...(d.from ? { from: d.from } : {}), ...(d.durationMs !== undefined ? { durationMs: d.durationMs } : {}), ...(d.deps ? { deps: true } : {}), ...(d.depsWouldReuse ? { depsWouldReuse: true } : {}), ...(d.phased ? { phased: true } : {}), ...(d.kit ? { kit: true } : {}) };
      if (d.run) run++;
      if (d.phased) phased++;
      if (d.kit) kit++;
      if (today[f]?.run) todayRun++;
    }
    console.log(`tracegate (${ln.name}): start-up split ${sd.mode === 'enforce' ? 'SELECTS this run' : '(shadow, decides nothing)'} — it would run ${run} of ${files.length} files (today's rule: ${todayRun}); ${phased} judged on a split footprint; ${kit} whole-app test(s) keep today's rule; ${digestNow ? 'boot digest given' : 'no boot digest, so start-up changes are not absorbed'} (${Math.round((Date.now() - t0) / 1000)} s).`);
    return decisions;
  } catch (e) {
    console.log(`tracegate (${ln.name}): start-up split failed (ignored, today's rule selects): ${e.message}`);
    return null;
  }
}

// ── seam ─────────────────────────────────────────────────────────────────────
/** Above this unmapped share an ingest is DEGRADED: still safe (unmapped ⇒ run),
 *  but its predictions are coarse, so it says nothing about what enforce would do. */
export const SEAM_DEGRADED_PCT = 5;
/** The lane's latest ingest seam reading, or null if none was recorded. */
export function seamOf(laneName) {
  const rows = readTsv('seam-').filter((r) => r.lane === laneName);
  const r = rows[rows.length - 1];
  if (!r) return null;
  const pct = Number(r.unmapped_pct);
  return { at: r.at, head: r.head, unmappedPct: pct, vitest: r.vitest || null, degraded: pct > SEAM_DEGRADED_PCT };
}

// ── mode + entry bar ─────────────────────────────────────────────────────────
/** The run-count bar before verified predictions were counted (v0.11.1 and earlier). */
export const LEGACY_OBSERVATIONS = 20;
/** What the bar still needs besides days, in words (empty when only days, or nothing, are left). */
export function barNeeds(b) {
  const need = [];
  const left = (want, have) => Math.max(0, (want ?? 0) - have);
  if (left(b.bar.verified, b.verified)) need.push(`${left(b.bar.verified, b.verified)} verified prediction(s)`);
  if (left(b.bar.verifiedRuns, b.verifiedRuns)) need.push(`${left(b.bar.verifiedRuns, b.verifiedRuns)} tree(s) with one`);
  if (left(b.bar.observations, b.observations)) need.push(`${left(b.bar.observations, b.observations)} observation(s)`);
  return need;
}
export function entryBar(laneName) {
  const ln = lane(laneName);
  const c = ctx();
  // A run whose ingest was DEGRADED (the seam moved) is not an observation: its
  // coarse predictions say nothing about how the recorder would select once enforcing.
  const degraded = new Set(readTsv('seam-').filter((r) => r.lane === ln.name && Number(r.unmapped_pct) > SEAM_DEGRADED_PCT).map((r) => r.head));
  const all = readTsv('shadow-').filter((r) => r.lane === ln.name && (r.mode === 'shadow' || r.mode === 'enforce'));
  const obs = all.filter((r) => !degraded.has(r.head));
  // A miss triaged as a flake (`tracegate triage ... --verdict flake`) is a test
  // problem, not a footprint hole: it does not suspend enforcement. A `hole` does.
  // The LATEST verdict for a (lane, file, head) decides. A Red Reader escalation
  // (Phase 1b, `escalations-`) is a `hole` that comes after the runner's own
  // recheck `flake`; a person who later says `flake` again overrides it.
  const verdicts = [...readTsv('triage-'), ...(ctx().red.escalate ? readTsv('escalations-') : [])]
    .filter((t) => t.verdict === 'flake' || t.verdict === 'hole').sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const last = new Map(); for (const t of verdicts) last.set(`${t.lane}\0${t.file}\0${t.head}`, t.verdict);
  const flakes = new Set([...last].filter(([, v]) => v === 'flake').map(([k]) => k));
  const misses = readTsv('misses-').filter((r) => r.lane === ln.name && !flakes.has(`${r.lane}\0${r.file}\0${r.head}`));
  const now = Date.now(), day = 86_400_000;
  const first = obs.length ? Math.min(...obs.map((r) => Date.parse(r.at))) : now;
  const bar = ln.bar;
  const recentMiss = misses.some((m) => now - Date.parse(m.at) < c.missSuspendDays * day);
  const spanDays = (now - first) / day;
  // The evidence: predictions checked against a real result, and on how many
  // distinct trees. Re-running one tree, or one run with a huge lane, is one sample
  // of the footprint's quality, not many.
  const verified = obs.reduce((a, r) => a + verifiedOf(r), 0);
  const verifiedRuns = new Set(obs.filter((r) => verifiedOf(r) > 0).map((r) => r.head)).size;
  // `observations` is no longer a default; set explicitly, it is still a floor.
  const runFloor = bar.observations ?? 0;
  const evidence = verified >= bar.verified && verifiedRuns >= bar.verifiedRuns && obs.length >= runFloor;
  // UPGRADE: a lane that already enforced under the run-count bar (an enforce row
  // after its last counted miss) keeps that bar, provided it verified at least one
  // prediction. Never looser than the bar it entered on; a miss ends it.
  const lastMiss = misses.reduce((a, m) => (m.at > a ? m.at : a), '');
  const grandfathered = obs.some((r) => r.mode === 'enforce' && r.at > lastMiss)
    && obs.length >= (bar.observations ?? LEGACY_OBSERVATIONS) && verified >= 1;
  const ok = spanDays >= bar.days && (evidence || grandfathered) && !recentMiss;
  // An early entry (a lane bar shorter than the default) audits harder until the
  // default bar would have been met.
  const auditRate = spanDays < c.entryBar.days && bar.earlyAudit !== undefined ? bar.earlyAudit : c.audit;
  return { ok, spanDays: +spanDays.toFixed(1), observations: obs.length, verified, verifiedRuns, grandfathered: grandfathered && !evidence, degradedExcluded: all.length - obs.length, recentMiss, missesTotal: misses.length, auditRate, bar };
}

// The full miss sweep over every reusable verdict needs a FULL run. A backstop
// that lives outside the gate (a nightly job, say) can silently never complete
// on a busy machine, so the backstop lives in the run itself: a lane whose last
// COMPLETE full run (`full-<host>.tsv`) is older than fullRunMaxHours runs whole.
//
// What counts as complete: a whole-lane run at exactly HEAD's tree in which every
// file passed, OR in which every file that failed passed when re-run ALONE at the
// same tree, on a machine shown to be quiet (class `unexplained-pass-alone`, red.mjs
// fullRunCounts). Such a run still swept every reusable verdict: the files that
// passed were checked, and the files that failed had their footprints dropped, so
// they run in every later gate until they are green. Without that, one flaky file
// that fails every full run deadlocks the lane in full runs (MEASURED in an adopter,
// 2026-12-06: 67 h with no full run counted, every gate ~2 h instead of 9–25 min).
// A red run that does not count is logged in `fullred-<host>.tsv`, so the deadlock
// is visible (fullRedStreak).
export function lastFullHours(laneName) {
  const at = readTsv('full-').filter((r) => r.lane === laneName).map((r) => Date.parse(r.at)).filter(Number.isFinite);
  return at.length ? (Date.now() - Math.max(...at)) / 3_600_000 : Infinity;
}
/**
 * The red whole-lane runs since the lane's last complete full run: { n, since,
 * failing } (failing: every file that failed in any of them, sorted). n is 0 when
 * the newest whole-lane run counted.
 */
export function fullRedStreak(laneName) {
  const t = (r) => Date.parse(r.at);
  const lastFull = Math.max(-Infinity, ...readTsv('full-').filter((r) => r.lane === laneName).map(t).filter(Number.isFinite));
  const reds = readTsv('fullred-').filter((r) => r.lane === laneName && t(r) > lastFull).sort((a, b) => t(a) - t(b));
  const failing = [...new Set(reds.flatMap((r) => String(r.failing ?? '').split(',').filter(Boolean)))].sort();
  return { n: reds.length, since: reds[0]?.at ?? null, failing };
}
/** The deadlock line, or '' under 2 consecutive red full runs. Pure. */
export function streakLine(s, max = 5) {
  if (!s || s.n < 2) return '';
  const files = s.failing.length ? `${s.failing.slice(0, max).join(', ')}${s.failing.length > max ? ` (+${s.failing.length - max} more)` : ''}` : 'no test file recorded';
  return `${s.n} consecutive full runs red since ${s.since}; enforce held off; failing: ${files}`;
}
const modeEnv = (laneName) => process.env[`TRACEGATE_${laneName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] || process.env.TRACEGATE || 'auto';
export function modeDecision(laneName) {
  const ln = lane(laneName);
  const want = modeEnv(ln.name).toLowerCase();
  if (['off', 'shadow', 'enforce'].includes(want)) return { mode: want, why: 'set by TRACEGATE' };
  if (!entryBar(ln.name).ok) return { mode: 'shadow', why: 'entry bar not met' };
  const maxH = ctx().fullRunMaxHours;
  if (!maxH) return { mode: 'enforce', why: 'entry bar met' };
  const h = lastFullHours(ln.name);
  if (h >= maxH) {
    const streak = streakLine(fullRedStreak(ln.name));
    return { mode: 'shadow', full: true, why: `last complete full run ${Number.isFinite(h) ? `${Math.round(h)}h ago` : 'never recorded'} (≥ ${maxH}h)${streak ? `: ${streak}` : ''} — this run executes the whole lane so the miss sweep happens` };
  }
  return { mode: 'enforce', why: `entry bar met; last complete full run ${Math.round(h)}h ago` };
}
export function effectiveMode(laneName) { return modeDecision(laneName).mode; }
/**
 * Record a COMPLETE whole-lane run. Call it only after one: green, or red only on
 * files that each passed alone on a quiet machine (`flaky`, which run.mjs checks).
 * With `packet` (`full-done --lane l --packet <id>`, for a gate that runs the lane
 * itself), the red packet must show that (red.mjs fullRunCounts); otherwise the run
 * is logged as a red full run, nothing counts, and the exit code is 1.
 */
export function fullDone(o) {
  const ln = lane(o.lane);
  let flaky = [o.flaky ?? []].flat().filter(Boolean);
  if (o.packet && o.packet !== true) {
    const p = readPacket(o.packet);
    const H = head();
    const v = p.lane !== ln.name ? { ok: false, why: `packet ${p.id} is for lane ${p.lane}`, files: [] }
      : !(p.head === H || H.startsWith(p.head)) ? { ok: false, why: `packet ${p.id} is at ${String(p.head).slice(0, 12)}, HEAD is ${H.slice(0, 12)}`, files: [] }
        : fullRunCounts(p);
    if (!v.ok) { fullRed({ lane: ln.name, failing: v.files, why: v.why }); process.exitCode = 1; return false; }
    flaky = v.files;
  }
  appendTsv('full-', FULL_HEADER, [new Date().toISOString(), ln.name, head().slice(0, 12), flaky.join(',')]);
  console.log(`tracegate (${ln.name}): full run recorded${flaky.length ? ` (red only on ${flaky.length} file(s) that passed alone on a quiet machine: ${flaky.join(', ')}; still red, still to fix)` : ''} — later runs may enforce for ${ctx().fullRunMaxHours}h.`);
  return true;
}
/** Log a whole-lane run that was red and did NOT count as a full run. */
export function fullRed(o) {
  const ln = lane(o.lane);
  const failing = [o.failing ?? []].flat().filter(Boolean);
  appendTsv('fullred-', FULLRED_HEADER, [new Date().toISOString(), ln.name, head().slice(0, 12), failing.join(','), o.why ?? '']);
  console.log(`tracegate (${ln.name}): not recorded as a full run — ${o.why || 'it was red'}.`);
  const line = streakLine(fullRedStreak(ln.name));
  if (line) console.log(`\x1b[33mtracegate (${ln.name}): ${line}.\x1b[0m`);
}

// ── select: the files this run must execute ──────────────────────────────────
// Why a file runs, with the per-test detail (which function, which constant)
// folded away, so a run can say WHICH changed file drove a wide selection.
export function reasonKey(r) {
  return String(r)
    .replace(/^executed function .* in (\S+)$/, 'executed code in $1')
    .replace(/^constant \S+ in (\S+)$/, 'constant in $1')
    .replace(/^read key .* in (\S+)$/, 'read keys in $1')
    .replace(/^runs git: .*$/, 'runs git (history changed)')
    .replace(/^footprint commit \S+ unavailable$/, 'footprint commit unavailable')
    .replace(/^lockfile changed: package \S+$/, 'lockfile changed: a package it loaded')
    .replace(/^predictor error: [\s\S]*/, 'predictor error');
}
export const REASONS_TOP = 10;

/** Run a lane's pre-select hook: the selection as JSON on stdin, test files to add on
 *  stdout (repo-relative, one per line). { files } or { error }. */
function preSelectHook(ln, input) {
  const r = spawnSync(ln.preSelect, { shell: true, cwd: ctx().root, input: JSON.stringify(input), encoding: 'utf8', timeout: 120_000, maxBuffer: 64 << 20, stdio: ['pipe', 'pipe', 'inherit'] });
  if (r.error) return { error: r.error.code === 'ETIMEDOUT' ? 'timed out' : r.error.message };
  if (r.status !== 0) return { error: `exit ${r.status}` };
  const files = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const inLane = new Set(input.files);
  const outside = files.filter((f) => !inLane.has(f));
  if (outside.length) return { error: `named ${outside.length} file(s) that are not test files of the lane, e.g. ${outside[0]}` };
  return { files };
}
export function select(o) {
  const ln = lane(o.lane);
  const run = o.run; if (!run || run === true) throw new Error('--run <dir> is required');
  const mode = o.mode && o.mode !== true ? o.mode : effectiveMode(ln.name);
  if (mode === 'shadow') { const d = modeDecision(ln.name); if (d.full) console.log(`tracegate (${ln.name}): running the FULL lane — ${d.why}.`); }
  let auditRate = o.audit === undefined ? entryBar(ln.name).auditRate : Number(o.audit);
  const T = treeUnderTest(); const H = T.head; const lock = lockHash(ln.name);
  if (T.dirty) console.log(`tracegate (${ln.name}): uncommitted changes — ${T.at ? `predicting against the working tree (${T.at.slice(0, 9)})` : 'the working tree could not be snapshotted, so every file runs'}.`);
  _depsBar.clear();
  const files = allTestFiles(ln);
  const out = { lane: ln.name, mode, head: H, ...(T.dirty ? { tree: T.at } : {}), at: new Date().toISOString(), auditRate, decisions: {} };
  const selected = [];
  const why = new Map();
  let reuse = 0, audit = 0;
  const today = {};
  for (const f of files) {
    let d; try { d = T.at ? decide(f, T.at, process.version, lock, ln.name) : { run: true, reason: 'uncommitted changes not snapshotted' }; } catch (e) { d = { run: true, reason: `predictor error: ${e.message}` }; }
    today[f] = d;
  }
  // The start-up split: beside today's rule (shadow), or in its place once it has
  // earned that. --boot-digest (or TRACEGATE_BOOT_DIGEST) is the boot outcome at this
  // tree; without one the split absorbs no start-up change.
  const sd = startupDecision(ln.name, mode);
  const digestNow = typeof o['boot-digest'] === 'string' ? o['boot-digest'] : process.env.TRACEGATE_BOOT_DIGEST || null;
  const startup = sd.mode === 'off' ? null : startupDecisions(ln, files, T, lock, today, sd, digestNow);
  out.rule = sd.mode === 'enforce' && startup ? 'startup' : 'today';
  if (startup) out.startup = startup;
  if (out.rule === 'startup') {
    out.today = Object.fromEntries(Object.entries(today).map(([f, d]) => [f, { run: d.run, reason: d.reason }]));
    if (o.audit === undefined) out.auditRate = auditRate = Math.max(auditRate, startupBar(ln.name).auditRate);
  }
  for (const f of files) {
    const d = { ...(out.rule === 'startup' ? startup[f] : today[f]) };
    if (!d.run) {
      reuse++;
      // Uniform and independent of the prediction's reason, so the miss rate it
      // measures is an unbiased estimate over every reused verdict.
      if (mode === 'enforce' && Math.random() < auditRate) { d.audit = true; audit++; }
    }
    out.decisions[f] = d;
    if (d.run) { const k = reasonKey(d.reason); why.set(k, (why.get(k) ?? 0) + 1); }
    if (mode !== 'enforce' || d.run || d.audit) selected.push(f);
  }
  // The lane's pre-select hook may ADD files to an enforce selection, never remove
  // one. A hook that fails, times out or names a file outside the lane runs the lane whole.
  if (mode === 'enforce' && ln.preSelect) {
    const h = preSelectHook(ln, { lane: ln.name, head: H, tree: T.at, files, selected: [...selected], reused: files.filter((f) => !selected.includes(f)) });
    const add = h.error ? files.filter((f) => !selected.includes(f)) : h.files.filter((f) => !selected.includes(f));
    for (const f of add) {
      out.decisions[f] = { ...out.decisions[f], run: true, reason: h.error ? `pre-select hook failed: ${h.error}` : 'pre-select hook', hook: true };
      reuse--; // every added file was a reused verdict: audited ones are already selected
      selected.push(f);
      const k = h.error ? 'pre-select hook failed' : 'pre-select hook'; why.set(k, (why.get(k) ?? 0) + 1);
    }
    if (h.error) console.log(`tracegate (${ln.name}): the pre-select hook failed (${h.error}), so every file runs.`);
    else if (add.length) console.log(`tracegate (${ln.name}): the pre-select hook added ${add.length} file(s).`);
  }
  const top = [...why].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, REASONS_TOP);
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'predict.json'), JSON.stringify(out));
  fs.writeFileSync(path.join(run, 'selected.txt'), selected.map((f) => path.join(ctx().root, f)).join('\n') + (selected.length ? '\n' : ''));
  appendTsv('reasons-', REASONS_HEADER, [out.at, ln.name, mode, H.slice(0, 12), files.length, files.length - reuse, JSON.stringify(top)]);
  const bar = entryBar(ln.name);
  if (sd.mode !== 'off') console.log(`tracegate (${ln.name}): selection rule ${out.rule === 'startup' ? 'the start-up split' : "today's"} — start-up split ${sd.mode}: ${sd.why}.`);
  if (mode === 'enforce') {
    console.log(`tracegate (${ln.name}, enforce): running ${selected.length} of ${files.length} files — ${reuse - audit} verdicts reused, ${audit} of those re-run as an audit.`);
  } else {
    console.log(`tracegate (${ln.name}, ${mode}): ${reuse} of ${files.length} files could reuse a verdict at ${H.slice(0, 9)} — this run still executes all of them.`);
    console.log(`tracegate (${ln.name}): entry bar for enforcement — ${bar.verified}/${bar.bar.verified} verified predictions on ${bar.verifiedRuns}/${bar.bar.verifiedRuns} trees, ${bar.observations} observations, over ${bar.spanDays}/${bar.bar.days} days, ${bar.recentMiss ? 'a recent MISS' : 'no recent miss'}.`);
  }
  if (top.length) {
    console.log(`tracegate (${ln.name}): why ${files.length - reuse} file(s) must run (top ${Math.min(5, top.length)} of ${why.size} reasons):`);
    for (const [k, n] of top.slice(0, 5)) console.log(`  ${String(n).padStart(5)}  ${k}`);
  }
  return { mode, rule: out.rule, selected, files: files.length, reuse, audit };
}

// ── report: prediction vs reality ────────────────────────────────────────────
export function report(o) {
  const ln = lane(o.lane);
  const run = o.run; if (!run || run === true) throw new Error('--run <dir> is required');
  let pred; try { pred = JSON.parse(fs.readFileSync(path.join(run, 'predict.json'), 'utf8')); } catch { console.log(`tracegate report (${ln.name}): no prediction for this run.`); return null; }
  const results = loadResults(run, ln);
  let total = 0, reusable = 0, audited = 0, verified = 0, totalMs = 0, runMs = 0, savedMs = 0;
  const misses = [];
  for (const [f, d] of Object.entries(pred.decisions)) {
    const r = results.get(f);
    const ms = r?.durationMs ?? d.durationMs ?? 0;
    total++; totalMs += ms;
    if (d.run) { runMs += ms; continue; }
    reusable++;
    if (d.audit) audited++;
    // VERIFIED: the prediction met a real result. A file that never ran (a crash,
    // a filter in the runner's args, a reused verdict under enforce) proves nothing.
    if (r && (r.status === 'passed' || r.status === 'failed')) verified++;
    // A MISS is a hole, not a saving: its time never counts as reusable.
    if (r && r.status === 'failed') misses.push(f); else savedMs += ms;
  }
  const share = totalMs ? (100 * runMs / totalMs).toFixed(1) : '0.0';
  const sec = (ms) => (ms / 1000).toFixed(3);
  appendTsv('shadow-', SHADOW_HEADER, [new Date().toISOString(), ln.name, pred.mode, pred.head.slice(0, 12), total, total - reusable, reusable, audited, share, misses.length, sec(totalMs), sec(savedMs), verified]);
  // Any file that failed here must run next time, whatever happens to ingest.
  for (const [f, r] of results) if (r.status === 'failed') dropFps(ln.name, f);
  for (const m of misses) appendTsv('misses-', MISSES_HEADER, [new Date().toISOString(), ln.name, pred.head.slice(0, 12), m, pred.decisions[m].reason]);
  // Phase 3: score the dependency rule on every run it took part in.
  const would = Object.entries(pred.decisions).filter(([, d]) => d.depsWouldReuse);
  const viaDeps = Object.entries(pred.decisions).filter(([, d]) => d.deps && !d.run);
  if (would.length || viaDeps.length) {
    const failedOfThose = would.filter(([f]) => results.get(f)?.status === 'failed').length;
    appendTsv('deps-', DEPS_HEADER, [new Date().toISOString(), ln.name, pred.mode, pred.head.slice(0, 12), '', would.length, viaDeps.length, failedOfThose, total]);
    console.log(`tracegate (${ln.name}): dependency rule — ${viaDeps.length ? `reused ${viaDeps.length} verdict(s) across the lockfile change` : `would have reused ${would.length} of ${total} file(s) across the lockfile change; ${failedOfThose} of those failed`}.`);
  }
  // A missed file must never be reused again on the footprint that lied.
  for (const m of misses) dropFps(ln.name, m);
  // The start-up split, scored on every run that computed it: what it would have run,
  // and its would-be misses (files it skipped, or would have, that failed here).
  let startupMisses = [];
  if (pred.startup) {
    const todayD = pred.today ?? pred.decisions;
    let sRunMs = 0, tRunMs = 0, sRun = 0, tRun = 0, phased = 0;
    for (const [f, d] of Object.entries(pred.startup)) {
      const r = results.get(f);
      const ms = r?.durationMs ?? d.durationMs ?? pred.decisions[f]?.durationMs ?? 0;
      if (d.phased) phased++;
      if (todayD[f]?.run) { tRun++; tRunMs += ms; }
      if (d.run) { sRun++; sRunMs += ms; continue; }
      if (r && r.status === 'failed') startupMisses.push(f);
    }
    const pct = (x) => (totalMs ? (100 * x / totalMs).toFixed(1) : '0.0');
    const at = new Date().toISOString();
    appendTsv('startup-shadow-', STARTUP_SHADOW_HEADER, [at, ln.name, pred.mode, pred.rule ?? 'today', pred.head.slice(0, 12), total, tRun, sRun, phased, pct(tRunMs), pct(sRunMs), startupMisses.length, JSON.stringify(startupMisses.slice(0, 20))]);
    for (const m of startupMisses) appendTsv('startup-misses-', STARTUP_MISSES_HEADER, [at, ln.name, pred.head.slice(0, 12), m, String(pred.startup[m].reason ?? '').replace(/[\t\n]/g, ' ')]);
    console.log(`tracegate (${ln.name}): start-up split ${pred.rule === 'startup' ? '(selected this run)' : '(shadow)'} — would have run ${sRun} of ${total} files (${pct(sRunMs)}% of the lane's test time; today's rule ${pct(tRunMs)}%); ${phased} judged on a split footprint; ${startupMisses.length} would-be miss(es)${startupMisses.length ? ': ' + startupMisses.slice(0, 5).join(', ') : ''}.`);
  }
  // The runner re-runs each would-be miss alone and triages it (see run.mjs).
  fs.writeFileSync(path.join(run, 'startup-misses.txt'), startupMisses.map((m) => `${m}\n`).join(''));
  // The runner re-runs each miss alone before it exits (see run.mjs).
  fs.writeFileSync(path.join(run, 'misses.txt'), misses.map((m) => `${m}\n`).join(''));
  if (pred.mode === 'enforce') {
    console.log(`tracegate (${ln.name}, enforce): ran ${total - reusable} files that needed it + ${audited} audits; reused ${reusable - audited} of ${total} verdicts (the run cost ${share}% of the lane's full test time, before audits).`);
  } else {
    console.log(`tracegate (${ln.name}, ${pred.mode}): only ${total - reusable} of ${total} files needed to run (${share}% of the lane's test time); ${reusable} verdicts were reusable.`);
  }
  if (misses.length) {
    console.log(`\x1b[31mtracegate (${ln.name}): ${misses.length} MISS(ES) — a file predicted reusable FAILED. Unless it passes when re-run alone at this tree, that is a hole in its footprint: enforcement is suspended for this lane for ${ctx().missSuspendDays} days. Report it against the recorder:\x1b[0m`);
    for (const m of misses) console.log(`  ${m}  (${pred.decisions[m].reason})`);
  } else {
    console.log(`tracegate (${ln.name}): 0 misses.`);
  }
  return { total, reusable, audited, verified, misses, startupMisses, head: pred.head, mode: pred.mode, rule: pred.rule ?? 'today' };
}

// ── savings: what reuse would have saved, from day one ───────────────────────
// Read from the shadow log alone, so it shows value while the entry bar is still
// being met. `reusable_s` (written since v0.7.0) is the test time of the files
// whose verdict was reusable and did not then fail; an older row without it is
// counted in files only. The projection keeps the audit: at rate a, a fraction a
// of the reusable time still runs.
export function savings(o = {}) {
  const c = ctx();
  const lanes = o.lane && o.lane !== true ? [lane(o.lane).name] : Object.keys(c.lanes);
  const rows = readTsv('shadow-');
  const out = [];
  for (const name of lanes) {
    const mine = rows.filter((r) => r.lane === name && (r.mode === 'shadow' || r.mode === 'enforce'));
    const b = entryBar(name);
    const s = { lane: name, runs: mine.length, files: 0, reusableFiles: 0, misses: 0, timedRuns: 0, totalS: 0, reusableS: 0 };
    for (const r of mine) {
      s.files += Number(r.files) || 0; s.reusableFiles += Number(r.reusable) || 0; s.misses += Number(r.misses) || 0;
      if (r.reusable_s === undefined || r.reusable_s === '') continue;
      s.timedRuns++; s.totalS += Number(r.total_s) || 0; s.reusableS += Number(r.reusable_s) || 0;
    }
    s.totalS = +s.totalS.toFixed(3); s.reusableS = +s.reusableS.toFixed(3);
    s.auditRate = b.auditRate;
    s.projectedS = +(s.reusableS * (1 - b.auditRate)).toFixed(3);
    s.projectedPct = s.totalS ? +(100 * s.projectedS / s.totalS).toFixed(1) : null;
    s.entryBar = { ok: b.ok, observationsLeft: Math.max(0, (b.bar.observations ?? 0) - b.observations), daysLeft: +Math.max(0, b.bar.days - b.spanDays).toFixed(1), recentMiss: b.recentMiss,
      verified: b.verified, verifiedLeft: Math.max(0, b.bar.verified - b.verified), verifiedRuns: b.verifiedRuns, verifiedRunsLeft: Math.max(0, b.bar.verifiedRuns - b.verifiedRuns), grandfathered: b.grandfathered, needs: barNeeds(b) };
    out.push(s);
  }
  return out;
}
// One unit for the whole line, chosen by the total.
const timeIn = (total) => (total >= 90 ? (x) => `${(x / 60).toFixed(1)} min` : total >= 1 ? (x) => `${x.toFixed(1)} s` : (x) => `${Math.round(x * 1000)} ms`);
export function savingsLine(s) {
  const mins = timeIn(s.totalS);
  const bar = s.entryBar.ok ? 'entry bar met'
    : s.entryBar.recentMiss ? 'entry bar held by a recent MISS'
    : `entry bar in ${[...(s.entryBar.needs ?? []), `${s.entryBar.daysLeft} day(s)`].join(', ')}`;
  if (!s.runs) return `tracegate (${s.lane}): no observed runs yet.`;
  const time = s.timedRuns ? ` — ${mins(s.reusableS)} of ${mins(s.totalS)} test time; at a ${Math.round(s.auditRate * 100)}% audit enforce would have saved ${mins(s.projectedS)} (${s.projectedPct ?? 0}%)` : '';
  return `tracegate (${s.lane}): over ${s.runs} run(s), ${s.reusableFiles} of ${s.files} file runs could have reused a verdict${time}; ${s.misses} miss(es); ${bar}.`;
}
export function printSavings(o = {}) {
  const all = savings(o);
  if (o.json) { console.log(JSON.stringify(all, null, 2)); return all; }
  for (const s of all) console.log(savingsLine(s));
  return all;
}

// ── triage: record a verdict on a miss ───────────────────────────────────────
// `triage --lane <l> --file <path> --verdict flake|hole [--head <sha12>]`. A
// `hole` is a real footprint gap (fix the recorder); a `flake` is a test that
// fails on its own (fix or quarantine the test). Only `flake` lifts a suspension.
// Passing when re-run alone does NOT by itself make a red a flake: read its
// failure first. A wrong ARGUMENT whose assertion depends on timing can pass alone.
export function triage(o) {
  const ln = lane(o.lane);
  if (!o.file || o.file === true || !['flake', 'hole'].includes(o.verdict)) throw new Error('triage needs --file <path> and --verdict flake|hole');
  // A would-be miss of the start-up split is triaged the same way: a verdict row is
  // keyed (lane, file, head), so one row serves whichever log holds the miss.
  const seen = new Set();
  const misses = [...readTsv('misses-'), ...readTsv('startup-misses-')].filter((m) => m.lane === ln.name && m.file === o.file && (!o.head || m.head === o.head))
    .filter((m) => { const k = `${m.file}\0${m.head}`; if (seen.has(k)) return false; seen.add(k); return true; });
  if (!misses.length) { console.log(`tracegate triage: no logged miss for ${o.file}${o.head ? ` at ${o.head}` : ''}.`); process.exitCode = 1; return 0; }
  for (const m of misses) appendTsv('triage-', TRIAGE_HEADER, [new Date().toISOString(), ln.name, m.file, m.head, o.verdict]);
  console.log(`tracegate triage: ${misses.length} miss(es) for ${o.file} marked ${o.verdict}.`);
  return misses.length;
}

export function status() {
  const c = ctx();
  const count = (d) => { try { return fs.readdirSync(path.join(ledgerDir(), d), { recursive: true }).filter((f) => String(f).endsWith('.json.gz')).length; } catch { return 0; } };
  const others = otherHostNames();
  if (others.length) console.log(`\x1b[33mledger has history under other host names: ${others.join(', ')} (this machine writes as ${c.host}, from ${c.hostFrom}). If they are this machine, renamed, set TRACEGATE_HOST or the config's "hostEnv" so it writes under one name.\x1b[0m`);
  console.log(`root: ${c.root}\nconfig: ${c.configFound ? c.configPath : '(none — one lane "default" at the root, src/)'}\nledger: ${ledgerDir()} (host ${c.host}, from ${c.hostFrom})\nfootprints: ${count('fp')}  blobs: ${count('blobs')}`);
  for (const ln of Object.keys(c.lanes)) {
    const b = entryBar(ln);
    const d = modeDecision(ln);
    const sm = seamOf(ln);
    const seam = !sm ? 'seam: not recorded yet' : sm.degraded
      ? `\x1b[33mseam: DEGRADED (${sm.unmappedPct}% unmapped at ${sm.head.slice(0, 9)}${sm.vitest ? `, vitest ${sm.vitest}` : ''}; safe but coarse, \`tracegate doctor\`)\x1b[0m`
      : `seam: ok (${sm.unmappedPct}% unmapped)`;
    const runs = `${b.observations}${b.bar.observations !== undefined ? `/${b.bar.observations}` : ''} observations`;
    const streak = streakLine(fullRedStreak(ln));
    if (streak && !d.why.includes(streak)) console.log(`\x1b[33m${ln}: ${streak}\x1b[0m`);
    const sd = startupDecision(ln, d.mode);
    if (sd.mode !== 'off') { const sb = startupBar(ln); console.log(`${ln}: start-up split ${sd.mode} (${sd.why}) · its bar ${sb.ok ? 'MET' : 'not met'} (${sb.observations}/${sb.bar.observations} observations, ${sb.spanDays}/${sb.bar.days} days, misses: ${sb.missesTotal}${sb.suspended ? ', a recent one' : ''}; audit ${Math.round(sb.auditRate * 100)}%)`); }
    console.log(`${ln}: mode ${d.mode} (${d.why}) · entry bar ${b.ok ? `MET${b.grandfathered ? ' (on the run-count bar it entered on)' : ''}` : 'not met'} (${b.verified}/${b.bar.verified} verified predictions on ${b.verifiedRuns}/${b.bar.verifiedRuns} trees, ${runs}${b.degradedExcluded ? `, ${b.degradedExcluded} degraded not counted` : ''}, ${b.spanDays}/${b.bar.days} days, misses: ${b.missesTotal}${b.recentMiss ? ', a recent one' : ''}; audit ${Math.round(b.auditRate * 100)}% once enforcing) · ${seam}`);
  }
  const rows = readTsv('shadow-').slice(-8);
  if (rows.length) { console.log('\nlast observations:'); for (const r of rows) console.log(`  ${r.at}  ${r.lane.padEnd(8)} ${r.mode.padEnd(7)} ${r.head}  must-run ${r.must_run}/${r.files}  time ${r.run_time_pct}%  verified ${verifiedOf(r)}  misses ${r.misses}`); }
}
