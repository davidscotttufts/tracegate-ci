#!/usr/bin/env node
// Full-run counting (src/run.mjs step 7, red.mjs fullRunCounts, predictor.mjs
// fullDone / fullRed / fullRedStreak), end to end through `tracegate run` with the
// stand-in vitest of test/recheck.mjs. A lane runs WHOLE while its last complete
// full run is over fullRunMaxHours old. Before this rule a full run counted only
// when green, so one file that failed every full run and passed alone kept the lane
// out of enforce for good (MEASURED in an adopter on 2026-12-06: 67 h, every gate a
// ~2 h full run instead of 9–25 min). These checks pin both directions: such a run
// counts, and a real failure, a contended machine or an unchecked file never does.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(PKG, 'src', 'cli.mjs');
let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fullrun-test-')));
const repo = path.join(tmp, 'repo'); const ledger = path.join(tmp, 'ledger');
fs.mkdirSync(repo);
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const g = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).stdout.trim();
g('init', '-q');
w('.gitignore', 'node_modules/\nbehaviour.json\ncalls.log\ncalls-base.log\n');
w('tree.txt', 'base\n');
// An entry bar met from the first run, so `auto` decides on the full-run backstop alone.
w('tracegate.config.json', JSON.stringify({ lanes: { app: { dir: '.', src: 'src', entryBar: { days: 0, verified: 0, verifiedRuns: 0 } } }, red: { recheck: { maxFiles: 4, timeoutS: 5, budgetS: 60 } } }));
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
const baseEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TRACEGATE'))), TRACEGATE_ROOT: repo, TRACEGATE_LEDGER: ledger, TRACEGATE_HOST: 'fullrun', TRACEGATE_BROKER_SAMPLE_FILE: quiet, TRACEGATE_DEPS_PACKET: 'off',
  TG_BEHAVIOUR: path.join(repo, 'behaviour.json'), TG_CALLS: path.join(repo, 'calls.log') };

/** One `tracegate run` with this behaviour: { rc, packet, solo (files re-run alone), ms }. */
function run(behaviour, env = {}) {
  fs.writeFileSync(path.join(repo, 'behaviour.json'), JSON.stringify(behaviour));
  fs.rmSync(path.join(repo, 'calls.log'), { force: true }); fs.rmSync(path.join(repo, 'calls.log-base'), { force: true });
  const before = new Set(fs.existsSync(path.join(ledger, 'red')) ? fs.readdirSync(path.join(ledger, 'red')) : []);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, 'run', '--lane', 'app'], { cwd: repo, encoding: 'utf8', env: { ...baseEnv, ...env } });
  const ms = Date.now() - t0;
  const fresh = (fs.existsSync(path.join(ledger, 'red')) ? fs.readdirSync(path.join(ledger, 'red')) : []).filter((n) => !before.has(n));
  const packet = fresh.length === 1 ? JSON.parse(fs.readFileSync(path.join(ledger, 'red', fresh[0]), 'utf8')) : null;
  const log = (n) => (fs.existsSync(path.join(repo, n)) ? fs.readFileSync(path.join(repo, n), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const calls = log('calls.log');
  return { rc: r.status, packet, solo: calls.filter((c) => c.length === 1).map((c) => c[0]), atBase: log('calls.log-base').map((c) => c[0]), ms, out: r.stdout + r.stderr };
}
const tsv = (prefix) => { const f = path.join(ledger, `${prefix}fullrun.tsv`); if (!fs.existsSync(f)) return []; const [h, ...rows] = fs.readFileSync(f, 'utf8').trim().split('\n'); const k = h.split('\t'); return rows.map((l) => Object.fromEntries(l.split('\t').map((v, i) => [k[i], v]))); };
const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: repo, encoding: 'utf8', env: baseEnv });
// A stand-in footprint for a test file, so a check can see it dropped.
const fpDir = (f) => path.join(ledger, 'fp', 'app', crypto.createHash('sha256').update(f).digest('hex').slice(0, 32));
const plantFp = (f) => { fs.mkdirSync(fpDir(f), { recursive: true }); fs.writeFileSync(path.join(fpDir(f), 'x.json.gz'), ''); };

// ── a real failure: fails in the full run AND alone. Never counts ─────────────
const R1 = run({ failInFull: ['test/b.test.ts'], failAlone: ['test/b.test.ts'] });
check('real: the run is red', R1.rc !== 0, String(R1.rc));
check('real: the lane ran FULL (no complete full run yet)', /running the FULL lane — last complete full run never recorded/.test(R1.out), R1.out);
check('real: a red full run with a real fail does NOT count', tsv('full-').length === 0, JSON.stringify(tsv('full-')));
check('real: ...and is logged in fullred- with the failing file and why', tsv('fullred-').length === 1 && tsv('fullred-')[0].failing === 'test/b.test.ts' && /did not pass alone/.test(tsv('fullred-')[0].why), JSON.stringify(tsv('fullred-')));
check('real: one red full run is not yet called a streak', !/consecutive full runs red/.test(cli('status').stdout));

// ── a second real red: the deadlock is named, in status and on the gate line ──
const R2 = run({ failInFull: ['test/b.test.ts', 'test/c.test.ts'], failAlone: ['test/b.test.ts'] });
const since = tsv('fullred-')[0].at;
const want = `2 consecutive full runs red since ${since}; enforce held off; failing: test/b.test.ts, test/c.test.ts`;
const st = cli('status').stdout;
check('streak: status says "2 consecutive full runs red since <date>; enforce held off; failing: <files>"', st.includes(want), st);
const R3 = run({ failInFull: ['test/b.test.ts'], failAlone: ['test/b.test.ts'] });
check('streak: the gate\'s "running the FULL lane" line says so too', R3.out.includes('running the FULL lane — last complete full run never recorded (≥ 24h): 2 consecutive full runs red since') && R3.out.includes('enforce held off; failing: test/b.test.ts, test/c.test.ts'), R3.out.split('\n').find((l) => l.includes('FULL lane')));
check('streak: ...and counts the third', cli('status').stdout.includes(`3 consecutive full runs red since ${since}`));
check('streak: the lane stays out of enforce', cli('mode', '--lane', 'app').stdout.trim() === 'shadow');

// ── contended: fails in the full run, passes alone, machine busy. Never counts ─
const L = run({ failInFull: ['test/a.test.ts'] }, { TRACEGATE_CONTENDED: '1' });
check('load: passes alone but the machine was contended → does NOT count', L.rc !== 0 && tsv('full-').length === 0 && /contended/.test(tsv('fullred-').at(-1)?.why ?? ''), JSON.stringify(tsv('fullred-').at(-1)));

// ── unchecked: the re-run alone timed out. Never counts ─────────────────────
const T = run({ failInFull: ['test/d.test.ts'], hang: ['test/d.test.ts'] });
check('unchecked: a file not shown to pass alone → does NOT count', T.rc !== 0 && tsv('full-').length === 0 && /unchecked/.test(tsv('fullred-').at(-1)?.why ?? ''), JSON.stringify(tsv('fullred-').at(-1)));

// ── one file passed alone on a quiet machine: the run counts ────────────────
plantFp('test/a.test.ts'); plantFp('test/b.test.ts');
const F = run({ failInFull: ['test/a.test.ts'] });
check('flaky: the run is STILL red', F.rc !== 0, String(F.rc));
check('flaky: a red full run whose only failures passed alone on a quiet machine COUNTS as a full run', tsv('full-').length === 1 && tsv('full-')[0].flaky === 'test/a.test.ts', JSON.stringify(tsv('full-')));
check('flaky: ...and nothing in it is triaged a flake', !fs.existsSync(path.join(ledger, 'triage-fullrun.tsv')));
check('flaky: the failing file\'s footprints are dropped (it runs in every later gate), a passing file\'s are kept', !fs.existsSync(fpDir('test/a.test.ts')) && fs.existsSync(fpDir('test/b.test.ts')));
check('flaky: the lane enforces again', cli('mode', '--lane', 'app').stdout.trim() === 'enforce', cli('mode', '--lane', 'app', '--why').stderr);
check('flaky: the streak is over', !/consecutive full runs red/.test(cli('status').stdout));

// ── `full-done --packet` for a gate that runs the lane itself ───────────────
const nFull = tsv('full-').length;
const bad = cli('full-done', '--lane', 'app', '--packet', R1.packet.id);
check('packet: a packet with a real fail is refused, exit 1, logged red', bad.status === 1 && tsv('full-').length === nFull && /did not pass alone/.test(bad.stdout), bad.stdout + bad.stderr);
const good = cli('full-done', '--lane', 'app', '--packet', F.packet.id);
check('packet: a packet whose only failures passed alone on a quiet machine is recorded', good.status === 0 && tsv('full-').length === nFull + 1 && tsv('full-').at(-1).flaky === 'test/a.test.ts', good.stdout + good.stderr);
const loadPk = cli('full-done', '--lane', 'app', '--packet', L.packet.id);
check('packet: a contended packet is refused', loadPk.status === 1 && tsv('full-').length === nFull + 1, loadPk.stdout);
g('commit', '-q', '--allow-empty', '-m', 'moved');
const moved = cli('full-done', '--lane', 'app', '--packet', F.packet.id);
check('packet: a packet from another HEAD is refused', moved.status === 1 && /HEAD is/.test(moved.stdout), moved.stdout);

// ── green: the old rule is unchanged ────────────────────────────────────────
const nBefore = tsv('full-').length;
const G = run({}, { TRACEGATE: 'shadow' });
check('green: a green whole-lane run counts, with no flaky files', G.rc === 0 && tsv('full-').length === nBefore + 1 && (tsv('full-').at(-1)?.flaky ?? '') === '', JSON.stringify(tsv('full-').at(-1)));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n== full-run tests: ${fail} FAILED, ${pass} passed ==` : `\n== full-run tests: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
