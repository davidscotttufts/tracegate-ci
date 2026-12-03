#!/usr/bin/env node
// Solo re-check tests (Phase 1c; src/run.mjs + src/red.mjs), end to end through
// `tracegate run`. The lane's runner is a stand-in `vitest` in the temporary
// repository's node_modules: it fails the files behaviour.json names, in the full
// run and (separately) when run alone, can hang a file alone, and logs every call.
// So each check sees what Tracegate actually re-ran, and what the packet says.
// A tracked tree.txt says which commit a run is on ('base' or 'head'); a re-run at
// the train's base (TRACEGATE_TRAIN_BASE) runs in a worktree of the first commit,
// fails the files `failAtBase` names, and logs to calls-base.log.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(PKG, 'src', 'cli.mjs');
let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-recheck-test-')));
const repo = path.join(tmp, 'repo'); const ledger = path.join(tmp, 'ledger');
fs.mkdirSync(repo);
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const g = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).stdout.trim();
g('init', '-q');
w('.gitignore', 'node_modules/\nbehaviour.json\ncalls.log\ncalls-base.log\n');
w('tree.txt', 'base\n');
w('tracegate.config.json', JSON.stringify({ lanes: { app: { dir: '.', src: 'src' } }, red: { recheck: { maxFiles: 2, timeoutS: 2, budgetS: 60 } } }));
w('src/x.ts', 'export const x = 1;\n');
for (const n of ['a', 'b', 'c', 'd']) w(`test/${n}.test.ts`, `it('${n}', () => {});\n`);
w('node_modules/vitest/package.json', JSON.stringify({ name: 'vitest', version: '4.1.0', type: 'module' }));
w('node_modules/vitest/vitest.mjs', `
import fs from 'node:fs'; import path from 'node:path';
const args = process.argv.slice(2); const cwd = process.cwd();
const all = fs.readdirSync(path.join(cwd, 'test')).filter((f) => f.endsWith('.test.ts')).sort().map((f) => path.join(cwd, 'test', f));
if (args[0] === 'list') { console.log(JSON.stringify(all.map((file) => ({ file })))); process.exit(0); }
const out = args.find((a) => a.startsWith('--outputFile.json='))?.slice('--outputFile.json='.length);
const named = args.filter((a) => a.endsWith('.test.ts'));
const files = named.length ? named : all;
const rel = (f) => path.relative(cwd, f);
const b = JSON.parse(fs.readFileSync(process.env.TG_BEHAVIOUR, 'utf8'));
const alone = named.length === 1;
const atBase = fs.readFileSync(path.join(cwd, 'tree.txt'), 'utf8').trim() === 'base';
fs.appendFileSync(process.env.TG_CALLS + (atBase ? '-base' : ''), JSON.stringify(files.map(rel)) + '\\n');
if (alone && (b.hang ?? []).includes(rel(files[0]))) setInterval(() => {}, 1000);
else {
  const results = files.map((f) => { const r = rel(f);
    const failed = atBase ? (b.failAtBase ?? []).includes(r) : (b.failInFull ?? []).includes(r) && (!alone || (b.failAlone ?? []).includes(r));
    const name = (atBase && b.baseCase?.[r]) || r;
    return { name: f, status: failed ? 'failed' : 'passed', startTime: 0, endTime: 10, assertionResults: [{ fullName: name, status: failed ? 'failed' : 'passed', failureMessages: failed ? ['boom'] : [] }] }; });
  if (out) fs.writeFileSync(out, JSON.stringify({ testResults: results }));
  process.exit(results.some((r) => r.status === 'failed') ? 1 : 0);
}
`);
g('add', '-A'); g('commit', '-qm', 'one');
const BASE = g('rev-parse', 'HEAD');
w('tree.txt', 'head\n'); g('add', '-A'); g('commit', '-qm', 'two');

const quiet = path.join(tmp, 'quiet.json');
fs.writeFileSync(quiet, JSON.stringify({ cores: 8, load1: 1, loadPerCore: 0.13, pressure: 'normal', swapTotalMB: 8192, swapFreeMB: 4096 }));
const baseEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TRACEGATE'))), TRACEGATE_ROOT: repo, TRACEGATE_LEDGER: ledger, TRACEGATE_HOST: 'recheck', TRACEGATE_BROKER_SAMPLE_FILE: quiet, TRACEGATE_DEPS_PACKET: 'off',
  TG_BEHAVIOUR: path.join(repo, 'behaviour.json'), TG_CALLS: path.join(repo, 'calls.log') };

/** One `tracegate run` with this behaviour: { rc, packet, solo (files re-run alone), ms }. */
function run(behaviour, env = {}) {
  fs.writeFileSync(path.join(repo, 'behaviour.json'), JSON.stringify(behaviour));
  fs.rmSync(path.join(repo, 'calls.log'), { force: true }); fs.rmSync(path.join(repo, 'calls.log-base'), { force: true });
  const before = new Set(fs.existsSync(path.join(ledger, 'red')) ? fs.readdirSync(path.join(ledger, 'red')) : []);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, 'run', '--lane', 'app', '--mode', 'shadow'], { cwd: repo, encoding: 'utf8', env: { ...baseEnv, ...env } });
  const ms = Date.now() - t0;
  const fresh = (fs.existsSync(path.join(ledger, 'red')) ? fs.readdirSync(path.join(ledger, 'red')) : []).filter((n) => !before.has(n));
  const packet = fresh.length === 1 ? JSON.parse(fs.readFileSync(path.join(ledger, 'red', fresh[0]), 'utf8')) : null;
  const log = (n) => (fs.existsSync(path.join(repo, n)) ? fs.readFileSync(path.join(repo, n), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const calls = log('calls.log');
  return { rc: r.status, packet, solo: calls.filter((c) => c.length === 1).map((c) => c[0]), atBase: log('calls.log-base').map((c) => c[0]), ms, out: r.stdout + r.stderr };
}
const cls = (p, f) => p?.failed.find((x) => x.file === f)?.class;
const verdictOf = (p) => JSON.parse(spawnSync(process.execPath, [CLI, 'red', 'verdict', p.id, '--json'], { cwd: repo, encoding: 'utf8', env: baseEnv }).stdout);

// ── load: fails in the full run, passes alone, the broker said CONTENDED ──────
const L = run({ failInFull: ['test/a.test.ts'] }, { TRACEGATE_CONTENDED: '1' });
check('a red stays red: the run exits non-zero even when every failure passes alone', L.rc !== 0, String(L.rc));
check('an ordinary (non-miss) failing file is re-run alone at the same tree', L.solo.join() === 'test/a.test.ts', JSON.stringify(L.solo));
check('the packet records the solo pass and its duration', L.packet?.failed[0]?.solo?.result === 'passed' && Number.isFinite(L.packet.failed[0].solo.ms), JSON.stringify(L.packet?.failed[0]));
check('passes alone + contended → load', cls(L.packet, 'test/a.test.ts') === 'load' && L.packet.contention.contended, JSON.stringify(L.packet?.contention));
check('the packet records the machine at failure', L.packet?.machine?.loadPerCore === 0.13 && L.packet.machine.swapFreeMB === 4096 && L.packet.machine.pressure === 'normal', JSON.stringify(L.packet?.machine));
check('verdict: do-not-bisect:load', verdictOf(L.packet).verdict === 'do-not-bisect:load');

// ── quiet: passes alone with no contention ──────────────────────────────────
const U = run({ failInFull: ['test/a.test.ts'] });
check('passes alone on a quiet machine → unexplained-pass-alone, escalated, bisect', cls(U.packet, 'test/a.test.ts') === 'unexplained-pass-alone' && (() => { const v = verdictOf(U.packet); return v.verdict === 'bisect' && v.escalate; })());
check('...and is never triaged a flake', !fs.readdirSync(ledger).some((n) => n.startsWith('triage-')));

// ── real: fails alone too ───────────────────────────────────────────────────
const R = run({ failInFull: ['test/a.test.ts', 'test/b.test.ts'], failAlone: ['test/b.test.ts'] }, { TRACEGATE_CONTENDED: '1' });
check('fails alone too → real; its sibling file that passed alone → load', cls(R.packet, 'test/b.test.ts') === 'real' && cls(R.packet, 'test/a.test.ts') === 'load');
check('verdict: one real file → bisect', verdictOf(R.packet).verdict === 'bisect');

// ── cap: more failing files than red.recheck.maxFiles (2) ───────────────────
const C = run({ failInFull: ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'] }, { TRACEGATE_CONTENDED: '1' });
check('cap: only maxFiles files are re-run alone', C.solo.length === 2, JSON.stringify(C.solo));
check('cap: the packet says the cap was hit, which file it skipped, and classes it unchecked', C.packet?.recheck?.capHit === true && C.packet.recheck.skipped.join() === 'test/c.test.ts' && cls(C.packet, 'test/c.test.ts') === 'unchecked', JSON.stringify(C.packet?.recheck));
check('cap: an unchecked file means bisect (load is not shown)', verdictOf(C.packet).verdict === 'bisect');

// ── timeout: a file that hangs alone is killed at red.recheck.timeoutS (2 s) ──
const T = run({ failInFull: ['test/d.test.ts'], hang: ['test/d.test.ts'] }, { TRACEGATE_CONTENDED: '1' });
check('timeout: the hanging re-run is killed and recorded as a timeout', T.packet?.failed[0]?.solo?.result === 'timeout' && cls(T.packet, 'test/d.test.ts') === 'unchecked' && T.packet.recheck.why.some((x) => /timed out/.test(x)), JSON.stringify(T.packet?.failed[0]));
check('timeout: the run still ends promptly', T.ms < 30_000, `${T.ms} ms`);

// ── off: TRACEGATE_RED_RECHECK=off re-runs misses only ──────────────────────
const O = run({ failInFull: ['test/a.test.ts'] }, { TRACEGATE_CONTENDED: '1', TRACEGATE_RED_RECHECK: 'off' });
check('off: no ordinary file is re-run alone, and it is classed unchecked', O.solo.length === 0 && cls(O.packet, 'test/a.test.ts') === 'unchecked', JSON.stringify(O.solo));

// ── the train's base (TRACEGATE_TRAIN_BASE): is it red on the same files? ────
const inTrain = { TRACEGATE_TRAIN_ID: 'T', TRACEGATE_TRAIN_PRS: '1,2', TRACEGATE_TRAIN_BASE: BASE };
check('no train base: nothing is re-run at a base, and the packet says so', R.atBase.length === 0 && R.packet?.baseRecheck === null);
const worktrees = () => g('worktree', 'list').split('\n').filter(Boolean).length;
const BR = run({ failInFull: ['test/a.test.ts', 'test/b.test.ts'], failAlone: ['test/a.test.ts', 'test/b.test.ts'], failAtBase: ['test/a.test.ts', 'test/b.test.ts'] }, inTrain);
check('base: each file that fails alone is re-run alone at the train\'s base', BR.atBase.sort().join() === 'test/a.test.ts,test/b.test.ts', JSON.stringify(BR.atBase));
check('base: the packet records each base result with its failing cases', BR.packet?.failed.every((f) => f.base?.result === 'failed' && f.base.cases.join() === f.file) && BR.packet.baseRecheck.ref === BASE && BR.packet.train.base === BASE, JSON.stringify(BR.packet?.failed.map((f) => f.base)));
check('base: red on the base too → do-not-bisect:base, and the run is still red', BR.rc !== 0 && (() => { const v = verdictOf(BR.packet); return v.verdict === 'do-not-bisect:base' && v.red && v.baseRed.length === 2; })());
check('base: the base worktree is removed', worktrees() === 1, g('worktree', 'list'));
const BP = run({ failInFull: ['test/a.test.ts', 'test/b.test.ts'], failAlone: ['test/a.test.ts', 'test/b.test.ts'], failAtBase: ['test/a.test.ts'] }, inTrain);
check('base: partial overlap → bisect, naming the base-red file', (() => { const v = verdictOf(BP.packet); return v.verdict === 'bisect' && v.baseRed.join() === 'test/a.test.ts'; })(), JSON.stringify(verdictOf(BP.packet)));
const BG = run({ failInFull: ['test/a.test.ts'], failAlone: ['test/a.test.ts'] }, inTrain);
check('base: green at the base → bisect, nothing base-red', BG.atBase.join() === 'test/a.test.ts' && (() => { const v = verdictOf(BG.packet); return v.verdict === 'bisect' && v.baseRed.length === 0; })());
const BC = run({ failInFull: ['test/a.test.ts'], failAlone: ['test/a.test.ts'], failAtBase: ['test/a.test.ts'], baseCase: { 'test/a.test.ts': 'a different case' } }, inTrain);
check('base: red at the base on a DIFFERENT case → bisect', BC.packet?.failed[0]?.base?.result === 'failed' && verdictOf(BC.packet).verdict === 'bisect');
const BL = run({ failInFull: ['test/a.test.ts'], failAtBase: ['test/a.test.ts'] }, { ...inTrain, TRACEGATE_CONTENDED: '1' });
check('base: a file that passes alone here is not re-run at the base', BL.atBase.length === 0 && verdictOf(BL.packet).verdict === 'do-not-bisect:load');
w('package-lock.json', '{"lockfileVersion":3}\n'); g('add', '-A'); g('commit', '-qm', 'three');
const BK = run({ failInFull: ['test/a.test.ts'], failAlone: ['test/a.test.ts'], failAtBase: ['test/a.test.ts'] }, inTrain);
check('base: a lockfile that differs from the base\'s → not re-checked there (the worktree would borrow these dependencies), bisect', BK.atBase.length === 0 && /package-lock.json differs/.test(BK.packet?.baseRecheck?.skipped ?? '') && verdictOf(BK.packet).verdict === 'bisect', JSON.stringify(BK.packet?.baseRecheck));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n== recheck tests: ${fail} FAILED, ${pass} passed ==` : `\n== recheck tests: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
