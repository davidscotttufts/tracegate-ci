#!/usr/bin/env node
// Self-test for the start-up split (src/startup.mjs, decideStartup) and the windowed
// recorder (phases, warm workers, copy and glob reads).
//
// Part A fabricates split footprints and asserts, for one commit per kind of change,
// BOTH today's decision and the split's. Each row names the direction it guards: the
// split may skip only what it can prove was start-up only (with an equal boot digest),
// and must run everything else. Part B runs the REAL recorder in a child process
// (plain node, no runner) and takes its footprint through ingest to decideStartup.
//
// Only this script's ✓/✗ lines are shown. TRACEGATE_SELFTEST_VERBOSE=1 shows the rest.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-startup-')));
const ledger = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-startup-ledger-'));
const RUNS = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-startup-runs-'));
for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];
process.env.TRACEGATE_ROOT = repo;
process.env.TRACEGATE_LEDGER = ledger;
process.env.TRACEGATE_HOST = 'selftest';
const SRC = 'packages/api/src/app.ts';
const WIRING = 'packages/api/src/wiring.ts';
const CONTRACT = 'contracts/c.ts';
const TEST = 'packages/api/test/x.test.ts';
const TEST_REG = 'packages/api/test/reg.test.ts';
const KIT = 'packages/api/test/kit.test.ts';
const PROBE = 'packages/api/test/probe.test.ts';
const RAWMOD = 'contracts/raw.mjs';
process.env.TRACEGATE_TEST_LIST = [TEST, TEST_REG, KIT].join('\n');
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const gc = (...a) => g('-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a);
const w = (relp, text) => { fs.mkdirSync(path.dirname(path.join(repo, relp)), { recursive: true }); fs.writeFileSync(path.join(repo, relp), text); };

const app = `export const REGISTRY = new Map<string, number>();
export function register(name: string): void { REGISTRY.set(name, 1); }
export function boot(): number { register('a'); return wire(); }
export function wire(): number {
  return 7;
}
export function handle(): number {
  return REGISTRY.size + 1;
}
export const LIMIT = 3;
export function limit(): number {
  return LIMIT;
}
`;
const wiring = "export const W = 1;\nexport function setup(): number {\n  return W;\n}\n";
const contract = "export function shape(): string {\n  return 'x';\n}\nexport function other(): string {\n  return 'y';\n}\n";
const rawmod = `export function bootOnly() {
  return 1;
}
export function testFn() {
  return 2;
}
export function both() {
  return 3;
}
export function never() {
  return 4;
}
`;
const manifest = (a, b, meta = 1) => JSON.stringify({ packs: { a: { v: a }, b: { v: b } }, meta }, null, 2) + '\n';
w('tracegate.config.json', JSON.stringify({
  lanes: {
    api: {
      dir: 'packages/api', src: 'src', entryBar: { days: 1, earlyAudit: 0.2 },
      startup: {
        keyed: ['contracts/*.ts', 'contracts/*.mjs'],
        kit: 'listAllRoutes\\(',
        entries: { 'data/manifest.json': { section: 'packs', files: 'packs/' } },
      },
    },
  },
}, null, 2));
w(SRC, app); w(WIRING, wiring); w(CONTRACT, contract); w(RAWMOD, rawmod);
w(TEST, "import { handle } from '../src/app';\nhandle();\n");
w(TEST_REG, "import { handle } from '../src/app';\nhandle();\n");
w(KIT, "import { handle } from '../src/app';\nlistAllRoutes();\nhandle();\n");
w(PROBE, "it.todo('probe');\n");
w('packages/api/package-lock.json', '{"lockfileVersion":3}\n');
w('data/manifest.json', manifest(1, 1));
w('data/boot.json', '{"b":1}\n'); w('data/test.json', '{"t":1}\n'); w('data/imp.json', '{"i":1}\n'); w('data/copied.json', '{"c":1}\n');
w('data/globbed/one.json', '{}\n');
w('packs/a/x.json', '{}\n'); w('packs/b/x.json', '{}\n');
g('init', '-q'); gc('commit', '-qm', 'empty', '--allow-empty');
g('add', '-A'); gc('commit', '-qm', 'base');

const realLog = console.log;
if (!process.env.TRACEGATE_SELFTEST_VERBOSE) console.log = (...a) => { if (/^\s*[✓✗]|^\n?== tracegate start-up/.test(String(a[0]))) realLog(...a); };
const tg = await import('../src/index.mjs');
const { readTsv } = await import('../src/ledger.mjs');
const C1 = tg.head();
let fail = 0, passed = 0;
const check = (name, cond, detail = '') => { if (cond) passed++; else fail++; console.log(`  ${cond ? '✓' : '✗'} ${name}${cond ? '' : `  — ${detail}`}`); };
const commit = (msg) => { g('add', '-A'); gc('commit', '-qm', msg); return tg.head(); };
const tmpRun = () => fs.mkdtempSync(path.join(RUNS, 'run-'));
const at = (text, needle) => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
const digestOf = (ds) => crypto.createHash('sha256').update(ds.join('\n')).digest('hex').slice(0, 32);
const D1 = digestOf(['D1']);

// ── Part A: fabricated split footprints ──────────────────────────────────────
// The test booted the app (boot → register, wire; it read data/boot.json and the
// manifest), then ran handle() and limit() and contracts' shape(), read data/test.json
// and entry `a` of the manifest. wiring.ts's setup() ran only during import.
const bootPart = (extraTestEntries = {}) => ({
  n: 1,
  exec: { [SRC]: [at(app, 'function register'), at(app, 'function boot'), at(app, 'function wire')] },
  testExec: { [SRC]: [at(app, 'function handle'), at(app, 'function limit')], [CONTRACT]: [at(contract, 'function shape')] },
  impExec: { [WIRING]: [at(wiring, 'function setup')] },
  reads: ['data/boot.json', 'data/manifest.json'], testReads: ['data/test.json'], impReads: [],
  digests: ['D1'],
  entries: { imp: {}, boot: { 'data/manifest.json': ['a', 'b'] }, test: { 'data/manifest.json': ['a'], ...extraTestEntries } },
});
const execUnion = (b) => { const out = {}; for (const part of [b.exec, b.testExec, b.impExec]) for (const [f, ls] of Object.entries(part)) out[f] = [...new Set([...(out[f] ?? []), ...ls])]; return out; };
const rawFor = (testFile, o = {}) => {
  const b = o.boot === null ? null : bootPart(o.extraTestEntries);
  return { v: 1, subprocess: false, testFile, node: process.version, loaded: [SRC, WIRING, CONTRACT, testFile], exec: b ? execUnion(b) : execUnion(bootPart()),
    unmapped: [], reads: ['data/boot.json', 'data/manifest.json', 'data/test.json'], ...(b ? { boot: b } : {}) };
};
const ingestRaws = (raws, status = {}) => {
  const r = tmpRun();
  fs.mkdirSync(path.join(r, 'raw'));
  raws.forEach((raw, i) => fs.writeFileSync(path.join(r, 'raw', `${i}.json`), JSON.stringify(raw)));
  fs.writeFileSync(path.join(r, 'results.json'), JSON.stringify({ testResults: raws.map((x) => ({ name: path.join(repo, x.testFile), status: status[x.testFile] ?? 'passed', startTime: 0, endTime: 10, assertionResults: [] })) }));
  const res = tg.ingest({ lane: 'api', run: r });
  return res;
};
const ing = ingestRaws([rawFor(TEST), rawFor(TEST_REG, { extraTestEntries: { 'routes': ['*'] } }), rawFor(KIT)]);
check('ingest: the split is recorded on every footprint that carries one', ing.phased === 3, JSON.stringify(ing));
{
  const { readFps, getBlob } = await import('../src/ledger.mjs');
  const fp = readFps('api', TEST)[0];
  const only = fp?.boot?.only ? getBlob(fp.boot.only) : null;
  check('ingest: start-up-only keys exclude functions the test phase ran', !!only && only.keys[SRC]?.length === 3 && !(only.keys[SRC] ?? []).some((k) => /handle|limit/.test(k)), JSON.stringify(only?.keys));
  check('ingest: the import window of app source is start-up', !!only && (only.keys[WIRING] ?? []).length > 0, JSON.stringify(only?.keys));
  check('ingest: a constant a test-phase function reads is test-used', !!only && only.testConsts.includes(`${SRC}::LIMIT`) && !only.testConsts.includes(`${WIRING}::W`), JSON.stringify(only?.testConsts));
  check('ingest: start-up reads exclude what the test read', !!only && only.reads.includes('data/boot.json') && !only.reads.includes('data/test.json'), JSON.stringify(only?.reads));
  check('ingest: the boot digest is kept', fp?.boot?.digest === D1, fp?.boot?.digest);
}

const lock = () => tg.lockHash('api');
const today = (f = TEST) => tg.decide(f, tg.head(), process.version, lock(), 'api');
const split = (f = TEST, digest = D1) => tg.decideStartup(f, tg.head(), process.version, lock(), 'api', digest);
const verdict = (d) => (d.run ? 'run' : 'skip');
// [name, mutate, today's verdict, the split's verdict with an equal digest, the split's
//  verdict without a digest (default: same as today's), test file (default TEST)]
const rows = [
  ['a function only start-up ran', () => w(SRC, app.replace('return 7;', 'return 8;')), 'run', 'skip', 'run'],
  ['a function the test phase ran', () => w(SRC, app.replace('return REGISTRY.size + 1;', 'return REGISTRY.size + 2;')), 'run', 'run', 'run'],
  ['a constant a test-phase function reads', () => w(SRC, app.replace('LIMIT = 3', 'LIMIT = 4')), 'run', 'run', 'run'],
  ['a top-level change in a module the test phase used', () => w(CONTRACT, contract + 'shape();\n'), 'run', 'run', 'run'],
  ['a top-level change in a module only start-up used', () => w(WIRING, wiring + 'setup();\n'), 'run', 'skip', 'run'],
  ['a file only start-up read', () => w('data/boot.json', '{"b":2}\n'), 'run', 'skip', 'run'],
  ['a file the test read after start-up', () => w('data/test.json', '{"t":2}\n'), 'run', 'run', 'run'],
  ['a keyed function outside src the test never ran', () => w(CONTRACT, contract.replace("return 'y';", "return 'z';")), 'run', 'skip', 'skip'],
  ['a keyed function outside src the test ran', () => w(CONTRACT, contract.replace("return 'x';", "return 'w';")), 'run', 'run', 'run'],
  ['an entry the test never read after start-up', () => w('data/manifest.json', manifest(1, 2)), 'run', 'skip', 'run'],
  ['an entry the test read after start-up', () => w('data/manifest.json', manifest(2, 1)), 'run', 'run', 'run'],
  ['an entry source changed outside its section', () => w('data/manifest.json', manifest(1, 1, 2)), 'run', 'run', 'run'],
  ['a file an entry the test read stands for', () => w('packs/a/x.json', '{"x":1}\n'), 'skip', 'run', 'run'],
  ['a file an entry the test never read stands for', () => w('packs/b/x.json', '{"x":1}\n'), 'skip', 'skip', 'skip'],
  ['a start-up change, read after start-up through another registry', () => w(SRC, app.replace('return 7;', 'return 8;')), 'run', 'run', 'run', TEST_REG],
  ['a start-up change, in a whole-app (kit) test', () => w(SRC, app.replace('return 7;', 'return 8;')), 'run', 'run', 'run', KIT],
];
for (const [name, mutate, wantToday, wantSplit, wantNoDigest = wantToday, file = TEST] of rows) {
  g('checkout', '-q', '--detach', C1);
  mutate();
  commit(name);
  const t = today(file), s = split(file), n = split(file, null);
  check(`${wantToday.toUpperCase().padEnd(4)} today  · ${name}`, verdict(t) === wantToday, `got ${verdict(t)} (${t.reason})`);
  check(`${wantSplit.toUpperCase().padEnd(4)} split  · ${name}`, verdict(s) === wantSplit, `got ${verdict(s)} (${s.reason})`);
  check(`${wantNoDigest.toUpperCase().padEnd(4)} split, no boot digest · ${name}`, verdict(n) === wantNoDigest, `got ${verdict(n)} (${n.reason})`);
}
g('checkout', '-q', '--detach', C1);
w(SRC, app.replace('return 7;', 'return 8;')); commit('a function only start-up ran, other digest');
{
  const s = split(TEST, digestOf(['D2']));
  check('RUN  split · a start-up-only change when the boot outcome changed (another digest)', s.run && /boot outcome changed/.test(s.reason), s.reason);
  check('the split reports which files were judged on a split footprint', split(TEST).phased === true);
  check('a whole-app (kit) test is marked and keeps today\'s rule', split(KIT).kit === true && split(TEST).kit === undefined);
}
// A split footprint with no boot digest (a file that never booted, or a digest that
// failed): a start-up-only change is not absorbed, digest given or not.
{
  g('checkout', '-q', '--detach', C1);
  const NODIG = 'packages/api/test/nodig.test.ts';
  w(NODIG, "it('n', () => {});\n"); commit('a test whose footprint has no digest');
  const N0 = tg.head();
  const raw = rawFor(NODIG); raw.boot.digests = [];
  ingestRaws([raw]);
  w(SRC, app.replace('return 7;', 'return 8;')); commit('start-up change, footprint without a digest');
  const n = tg.decideStartup(NODIG, tg.head(), process.version, lock(), 'api', null);
  const d = tg.decideStartup(NODIG, tg.head(), process.version, lock(), 'api', D1);
  check('RUN  split · a start-up-only change, footprint without a digest, none given', n.run && /no boot digest/.test(n.reason), n.reason);
  check('RUN  split · a start-up-only change, footprint without a digest, one given', d.run && /no boot digest/.test(d.reason), d.reason);
  g('checkout', '-q', '--detach', N0);
}
// A footprint without the split: the split's verdict is today's.
{
  g('checkout', '-q', '--detach', C1);
  const PLAIN = 'packages/api/test/plain.test.ts';
  w(PLAIN, "it('p', () => {});\n"); commit('plain test');
  const P0 = tg.head();
  ingestRaws([{ ...rawFor(PLAIN, { boot: null }) }]);
  w(SRC, app.replace('return 7;', 'return 8;')); commit('start-up change, unsplit footprint');
  const t = tg.decide(PLAIN, tg.head(), process.version, lock(), 'api');
  const s = tg.decideStartup(PLAIN, tg.head(), process.version, lock(), 'api', D1);
  check('RUN  split · a footprint without the split is judged by today\'s rule', t.run && s.run && s.phased === false, `${t.reason} / ${s.reason}`);
  g('checkout', '-q', '--detach', P0);
}
// Unit rows for the entry diff.
{
  const d = tg.jsonEntryDiff(manifest(1, 1), manifest(1, 2), 'packs');
  check('jsonEntryDiff: the changed entry, nothing else', d && [...d].join() === 'b', JSON.stringify(d && [...d]));
  const e = tg.jsonEntryDiff(manifest(1, 1), manifest(1, 1, 9), 'packs');
  check('jsonEntryDiff: a change outside the section is `*`', e && [...e].join() === '*', JSON.stringify(e && [...e]));
  check('jsonEntryDiff: an unreadable side is null', tg.jsonEntryDiff('{', manifest(1, 1), 'packs') === null);
  const f = tg.entryChanges({ section: 'packs', files: 'packs/' }, '{}', '{}', ['packs/a/x.json', 'other/y']);
  check('entryChanges: a file under `files` touches its entry', f && [...f].join() === 'a', JSON.stringify(f && [...f]));
}
// ingest: a file the recorder could not take is "no footprint": it runs next time.
{
  g('checkout', '-q', '--detach', C1);
  const r = ingestRaws([{ v: 2, testFile: TEST, node: process.version, noFootprint: { reason: 'coverage takes did not settle' } }]);
  const d = today(TEST);
  check('ingest: a raw with no footprint records nothing and drops the older ones', r.noFootprint === 1 && r.recorded === 0 && d.run && d.reason === 'no footprint', `${JSON.stringify(r)} / ${d.reason}`);
  ingestRaws([rawFor(TEST), rawFor(TEST_REG, { extraTestEntries: { 'routes': ['*'] } }), rawFor(KIT)]);
}

// ── select / report / bar / triage ───────────────────────────────────────────
{
  g('checkout', '-q', '--detach', C1);
  w(SRC, app.replace('return 7;', 'return 8;')); commit('start-up change for select');
  const run = tmpRun();
  const sel = tg.select({ lane: 'api', run, mode: 'enforce', audit: 0, 'boot-digest': D1 });
  const pred = JSON.parse(fs.readFileSync(path.join(run, 'predict.json'), 'utf8'));
  check('select: the split is computed beside today\'s rule (shadow by default)', pred.rule === 'today' && pred.startup?.[TEST]?.run === false && pred.decisions[TEST].run === true, JSON.stringify({ rule: pred.rule, s: pred.startup?.[TEST], t: pred.decisions[TEST] }));
  check('select: in shadow the split selects nothing', sel.selected.includes(TEST));
  // The split would have skipped TEST; it FAILED here: a would-be miss.
  fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ testResults: [TEST, TEST_REG, KIT].map((f) => ({ name: path.join(repo, f), status: f === TEST ? 'failed' : 'passed', startTime: 0, endTime: 10, assertionResults: [] })) }));
  const rep = tg.report({ lane: 'api', run });
  const row = readTsv('startup-shadow-').at(-1);
  check('report: one split row per run, with what it would have run and its phased share', row && row.files === '3' && row.must_run_startup === '2' && row.must_run_today === '3' && row.phased === '3', JSON.stringify(row));
  check('report: a file the split would have skipped that failed is its would-be miss', rep.startupMisses.length === 1 && rep.startupMisses[0] === TEST && readTsv('startup-misses-').some((m) => m.file === TEST), JSON.stringify(rep.startupMisses));
  check('report: the would-be misses are listed for the solo re-check', fs.readFileSync(path.join(run, 'startup-misses.txt'), 'utf8') === `${TEST}\n`);
  check('report: a would-be miss of the split is not a miss of the lane', rep.misses.length === 0, JSON.stringify(rep.misses));
  const b = tg.startupBar('api');
  check('bar: an untriaged would-be miss suspends the split', b.suspended && !b.ok, JSON.stringify(b));
  const n = tg.triage({ lane: 'api', file: TEST, verdict: 'flake' });
  check('triage: a would-be miss of the split can be triaged', n === 1);
  check('bar: a `flake` verdict lifts it', !tg.startupBar('api').suspended);
  tg.triage({ lane: 'api', file: TEST, verdict: 'hole' });
  check('bar: a later `hole` verdict suspends it again', tg.startupBar('api').suspended);
  tg.triage({ lane: 'api', file: TEST, verdict: 'flake' });
}
// The split's own bar: observations (each with ≥ half the files phased) over days.
{
  const { appendTsv } = await import('../src/ledger.mjs');
  const { STARTUP_SHADOW_HEADER } = await import('../src/startup.mjs');
  const fsLedger = path.join(ledger, 'startup-shadow-selftest.tsv');
  fs.rmSync(fsLedger, { force: true });
  const day = 86_400_000;
  for (let i = 0; i < 9; i++) appendTsv('startup-shadow-', STARTUP_SHADOW_HEADER, [new Date(Date.now() - (8 - i) * day).toISOString(), 'api', 'enforce', 'today', 'h' + i, 10, 5, 2, 6, '50', '20', 0, '[]']);
  check('bar: 9 observations is not enough', !tg.startupBar('api').ok, JSON.stringify(tg.startupBar('api')));
  appendTsv('startup-shadow-', STARTUP_SHADOW_HEADER, [new Date().toISOString(), 'api', 'enforce', 'today', 'hx', 10, 5, 2, 2, '50', '20', 0, '[]']);
  check('bar: a run with under half its files phased is not an observation', !tg.startupBar('api').ok);
  appendTsv('startup-shadow-', STARTUP_SHADOW_HEADER, [new Date().toISOString(), 'api', 'enforce', 'today', 'hy', 10, 5, 2, 5, '50', '20', 0, '[]']);
  const b = tg.startupBar('api');
  check('bar: 10 phased observations over 8 days with no live miss is met', b.ok, JSON.stringify(b));
  check('bar: its audit rate is never below its floor', b.auditRate >= 0.1, String(b.auditRate));
  process.env.TRACEGATE = 'shadow';
  check('decision: in a shadow lane the split never selects', tg.startupDecision('api').mode === 'shadow');
  process.env.TRACEGATE = 'enforce';
  check('decision: the default rule (`shadow`) never selects, even with its bar met', tg.startupDecision('api').mode === 'shadow');
  process.env.TRACEGATE_STARTUP = 'auto'; (await import('../src/config.mjs')).resetContext();
  check('decision: `auto` selects once its own bar is met', tg.startupDecision('api').mode === 'enforce', JSON.stringify(tg.startupDecision('api')));
  process.env.TRACEGATE = 'shadow';
  check('decision: in a shadow lane even `auto` with its bar met never selects', tg.startupDecision('api').mode === 'shadow');
  process.env.TRACEGATE = 'enforce';
  {
    const { STARTUP_MISSES_HEADER } = await import('../src/startup.mjs');
    appendTsv('startup-misses-', STARTUP_MISSES_HEADER, [new Date().toISOString(), 'api', 'feedfeedfeed', TEST_REG, 'synthetic']);
    check('bar: a met bar is suspended by a new would-be miss', !tg.startupBar('api').ok && tg.startupDecision('api').mode === 'shadow', JSON.stringify(tg.startupBar('api')));
    tg.triage({ lane: 'api', file: TEST_REG, head: 'feedfeedfeed', verdict: 'flake' });
    check('bar: ...and a `flake` verdict on it lifts the suspension', tg.startupBar('api').ok);
  }
  // In an enforced lane with the split selecting, its reuses are what runs, audited at
  // the stricter rate; today's decisions are kept beside them. (TEST failed above, so
  // its footprints were dropped: record it again at C1.)
  g('checkout', '-q', '--detach', C1);
  ingestRaws([rawFor(TEST)]);
  w(SRC, app.replace('return 7;', 'return 8;')); commit('start-up change, split selects');
  const run = tmpRun();
  const sel = tg.select({ lane: 'api', run, 'boot-digest': D1 });
  const pred = JSON.parse(fs.readFileSync(path.join(run, 'predict.json'), 'utf8'));
  check('select: `auto` with the bar met lets the split select', pred.rule === 'startup' && pred.decisions[TEST].run === false && pred.today?.[TEST]?.run === true, JSON.stringify({ rule: pred.rule, d: pred.decisions[TEST], t: pred.today?.[TEST] }));
  check('select: the split\'s reuses are audited at no less than its own rate', pred.auditRate >= tg.startupBar('api').auditRate, String(pred.auditRate));
  check('select: a kit test still runs when the split selects', sel.selected.includes(KIT));
  process.env.TRACEGATE_STARTUP = 'off'; (await import('../src/config.mjs')).resetContext();
  const run2 = tmpRun();
  tg.select({ lane: 'api', run: run2, 'boot-digest': D1 });
  const pred2 = JSON.parse(fs.readFileSync(path.join(run2, 'predict.json'), 'utf8'));
  check('select: `off` drops the split entirely', pred2.rule === 'today' && pred2.startup === undefined);
  delete process.env.TRACEGATE; delete process.env.TRACEGATE_STARTUP; (await import('../src/config.mjs')).resetContext();
}
{
  const { SHARED_LOGS } = await import('../src/sync.mjs');
  check('sync: the split\'s logs travel between machines', SHARED_LOGS.includes('startup-shadow-') && SHARED_LOGS.includes('startup-misses-'));
}

// ── Part B: the real recorder, in a child process ────────────────────────────
// The probe installs the recorder as a runner's setup file would and drives a test
// file's life by hand. contracts/raw.mjs is a keyed module Node loads natively, so it
// is mapped by its own source (`raw`).
g('checkout', '-q', '--detach', C1);
const recorder = pathToFileURL(path.join(PKG, 'src', 'recorder.mjs')).href;
const probe = (body) => {
  const f = path.join(RUNS, `probe-${crypto.randomUUID()}.mjs`);
  fs.writeFileSync(f, `import fs from 'node:fs';
import path from 'node:path';
import { installRecorder } from ${JSON.stringify(recorder)};
const [repoRoot, outDir] = process.argv.slice(2);
process.env.TRACEGATE_RECORD = outDir;
let finish, endImport;
async function install(file, o = {}) {
  finish = undefined; endImport = undefined;
  await installRecorder({ afterAll: (fn) => { finish = fn; }, beforeAll: (fn) => { endImport = fn; }, expect: { getState: () => ({ testPath: repoRoot + '/' + file }) },
    repoRoot, srcPrefix: 'packages/api/src/', keyed: /^contracts\\/[^/]*\\.mjs$/, ...o });
}
${body}
`);
  const out = tmpRun();
  // Bounded: a broken rule may make the probe wait forever; its checks then go red.
  try { execFileSync(process.execPath, [f, repo, out], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TRACEGATE_RECORD: '' }, timeout: 60_000, killSignal: 'SIGKILL' }); } catch { /* checked below */ }
  const rawDir = path.join(out, 'raw');
  const raws = fs.existsSync(rawDir) ? fs.readdirSync(rawDir).map((n) => JSON.parse(fs.readFileSync(path.join(rawDir, n), 'utf8'))) : [];
  return { out, raws, byFile: Object.fromEntries(raws.map((r) => [r.testFile, r])) };
};
const offsOf = (name) => rawmod.indexOf(`export function ${name}`) + 'export '.length;
{
  const p = probe(`
// The runner may have globbed before the recorder was installed: Node's glob then holds
// the unpatched fs functions, and only the recorder's own glob wrapper sees the read.
if (typeof fs.globSync === 'function') fs.globSync('no-such-*', { cwd: repoRoot });
await install(${JSON.stringify(PROBE)}, { phases: true, bootDigest: () => 'D1' });
const m = await import(repoRoot + '/${RAWMOD}');
fs.readFileSync(repoRoot + '/data/imp.json');
endImport();
globalThis.__tracegateBoot('start');
m.bootOnly(); m.both();
fs.readFileSync(repoRoot + '/data/boot.json');
globalThis.__tracegateEntry('data/manifest.json', 'b');
globalThis.__tracegateBoot('end', {});
m.testFn(); m.both();
fs.readFileSync(repoRoot + '/data/test.json');
globalThis.__tracegateEntry('data/manifest.json', 'a');
fs.copyFileSync(repoRoot + '/data/copied.json', path.join(outDir, 'copy.json'));
if (typeof fs.globSync === 'function') fs.globSync('data/globbed/*.json', { cwd: repoRoot });
await finish();
`);
  const raw = p.byFile[PROBE];
  const offs = (part) => part?.[RAWMOD]?.offs ?? [];
  check('recorder: a keyed module loaded natively is mapped by its own source', raw?.exec?.[RAWMOD]?.raw === true, JSON.stringify(raw?.exec));
  check('recorder: the boot window holds what ran only inside the boot marks', offs(raw?.boot?.exec).includes(offsOf('bootOnly')) && !offs(raw?.boot?.exec).includes(offsOf('testFn')), JSON.stringify(raw?.boot?.exec));
  check('recorder: a function that ran in boot AND the test is in the test window (call counts)', offs(raw?.boot?.testExec).includes(offsOf('both')) && offs(raw?.boot?.testExec).includes(offsOf('testFn')), JSON.stringify(raw?.boot?.testExec));
  check('recorder: the import window closes at the end-of-import mark', (raw?.boot?.impReads ?? []).includes('data/imp.json') && !(raw?.boot?.testReads ?? []).includes('data/imp.json'), JSON.stringify(raw?.boot));
  check('recorder: reads are filed per window', (raw?.boot?.reads ?? []).includes('data/boot.json') && (raw?.boot?.testReads ?? []).includes('data/test.json'), JSON.stringify(raw?.boot));
  check('recorder: entries are filed per window', JSON.stringify(raw?.boot?.entries?.boot) === '{"data/manifest.json":["b"]}' && JSON.stringify(raw?.boot?.entries?.test) === '{"data/manifest.json":["a"]}', JSON.stringify(raw?.boot?.entries));
  check('recorder: the boot digest is taken at the end mark', JSON.stringify(raw?.boot?.digests) === '["D1"]', JSON.stringify(raw?.boot?.digests));
  check('recorder: the footprint is the union of the windows', offs(raw?.exec).includes(offsOf('bootOnly')) && offs(raw?.exec).includes(offsOf('testFn')) && !offs(raw?.exec).includes(offsOf('never')), JSON.stringify(raw?.exec));
  check('recorder: a copy reads its source', (raw?.reads ?? []).includes('data/copied.json'), JSON.stringify(raw?.reads));
  if (typeof fs.globSync === 'function') check('recorder: a glob reads the directory it starts in', (raw?.reads ?? []).includes('data/globbed'), JSON.stringify(raw?.reads));
  // Through ingest to the split: the real footprint, mapped by its own source.
  fs.writeFileSync(path.join(p.out, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, PROBE), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] }] }));
  const r = tg.ingest({ lane: 'api', run: p.out });
  check('recorder → ingest: the probe\'s footprint is recorded with its split', r.recorded === 1 && r.phased === 1, JSON.stringify(r));
  const P0 = tg.head();
  for (const [name, from, to, want] of [
    ['a raw-mapped function only start-up ran', 'return 1;', 'return 11;', 'skip'],
    ['a raw-mapped function that ran in boot and the test', 'return 3;', 'return 33;', 'run'],
    ['a raw-mapped function the test ran', 'return 2;', 'return 22;', 'run'],
  ]) {
    g('checkout', '-q', '--detach', P0);
    w(RAWMOD, rawmod.replace(from, to)); commit(name);
    const d = tg.decideStartup(PROBE, tg.head(), process.version, lock(), 'api', digestOf(['D1']));
    check(`${want.toUpperCase().padEnd(4)} split · ${name} (real recorder)`, verdict(d) === want, d.reason);
  }
  g('checkout', '-q', '--detach', C1);
}
// Warm worker: two files in one worker, no isolation. The second file's footprint
// carries what the first loaded, ran and read: a superset.
{
  const A = 'packages/api/test/warm-a.test.ts', B = 'packages/api/test/warm-b.test.ts', C = 'packages/api/test/warm-c.test.ts', E = 'packages/api/test/warm-e.test.ts';
  const p = probe(`
await install(${JSON.stringify(A)}, { warm: true });
const m = await import(repoRoot + '/${RAWMOD}');
m.testFn();
fs.readFileSync(repoRoot + '/data/test.json');
await finish();
await install(${JSON.stringify(B)}, { warm: true });
await finish();
await install(${JSON.stringify(C)}, { warm: true });
// C's afterAll never runs (a collection error): the chain is broken from here on.
await install(${JSON.stringify(E)}, { warm: true });
await finish();
`);
  const b = p.byFile[B];
  check('warm: a later file carries what an earlier file of the worker read', (b?.reads ?? []).includes('data/test.json'), JSON.stringify(b?.reads));
  check('warm: a later file carries the modules and functions an earlier file ran', (b?.loaded ?? []).includes(RAWMOD) && (b?.exec?.[RAWMOD]?.offs ?? []).includes(offsOf('testFn')), JSON.stringify(b?.exec));
  check('warm: the footprint says it came from a warm worker', b?.warm === true);
  check('warm: after a file whose recording never finished, later files record no footprint', !!p.byFile[E]?.noFootprint, JSON.stringify(p.byFile[E]));
}
// A take that does not settle within the budget is "no footprint", never a hang.
{
  process.env.TRACEGATE_TAKE_BUDGET_MS = '300';
  const p = probe(`
await install(${JSON.stringify(PROBE)}, { phases: true });
globalThis.__tracegate.pending.push(new Promise(() => {}));
await finish();
`);
  delete process.env.TRACEGATE_TAKE_BUDGET_MS;
  check('recorder: a take that does not settle in time records "no footprint"', /did not settle/.test(p.byFile[PROBE]?.noFootprint?.reason ?? ''), JSON.stringify(p.byFile[PROBE]));
}
// Without phases or a warm worker, the recorder is the single-take recorder.
{
  const p = probe(`
await install(${JSON.stringify(PROBE)});
const m = await import(repoRoot + '/${RAWMOD}');
m.testFn();
await finish();
`);
  const raw = p.byFile[PROBE];
  check('recorder: without phases the footprint carries no split', raw && raw.boot === undefined && (raw.exec?.[RAWMOD]?.offs ?? []).includes(offsOf('testFn')), JSON.stringify(raw));
}

// ── Part C: `tracegate run` re-runs the split's would-be misses alone and triages them ──
// A stand-in `vitest` (as in test/recheck.mjs) fails test/a in the full run, and alone
// only when `failAlone` says so. Its footprint read data/boot.json only during start-up,
// and that file changed: today's rule runs it, the split (equal digest) would skip it.
{
  const { spawnSync } = await import('node:child_process');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-startup-run-')));
  const r2 = path.join(tmp, 'repo'); const l2 = path.join(tmp, 'ledger'); fs.mkdirSync(r2);
  const w2 = (rel, text) => { fs.mkdirSync(path.dirname(path.join(r2, rel)), { recursive: true }); fs.writeFileSync(path.join(r2, rel), text); };
  const g2 = (...a) => spawnSync('git', ['-C', r2, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).stdout.trim();
  g2('init', '-q');
  w2('.gitignore', 'node_modules/\nbehaviour.json\n');
  w2('tracegate.config.json', JSON.stringify({ lanes: { app: { dir: '.', src: 'src', startup: {} } }, red: { recheck: { maxFiles: 2, timeoutS: 20, budgetS: 60 } } }));
  w2('src/x.ts', 'export const x = 1;\n');
  w2('test/a.test.ts', "it('a', () => {});\n");
  w2('data/boot.json', '{"b":1}\n');
  w2('node_modules/vitest/package.json', JSON.stringify({ name: 'vitest', version: '4.1.0', type: 'module' }));
  w2('node_modules/vitest/vitest.mjs', `
import fs from 'node:fs'; import path from 'node:path';
const args = process.argv.slice(2); const cwd = process.cwd();
const all = fs.readdirSync(path.join(cwd, 'test')).filter((f) => f.endsWith('.test.ts')).sort().map((f) => path.join(cwd, 'test', f));
if (args[0] === 'list') { console.log(JSON.stringify(all.map((file) => ({ file })))); process.exit(0); }
const out = args.find((a) => a.startsWith('--outputFile.json='))?.slice('--outputFile.json='.length);
const named = args.filter((a) => a.endsWith('.test.ts'));
const files = named.length ? named : all;
const b = JSON.parse(fs.readFileSync(path.join(cwd, 'behaviour.json'), 'utf8'));
const alone = named.length === 1;
const results = files.map((f) => { const r = path.relative(cwd, f); const failed = (b.failInFull ?? []).includes(r) && (!alone || (b.failAlone ?? []).includes(r));
  return { name: f, status: failed ? 'failed' : 'passed', startTime: 0, endTime: 10, assertionResults: [] }; });
if (out) fs.writeFileSync(out, JSON.stringify({ testResults: results }));
process.exit(results.some((r) => r.status === 'failed') ? 1 : 0);
`);
  g2('add', '-A'); g2('commit', '-qm', 'zero');
  const env2 = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TRACEGATE'))), TRACEGATE_ROOT: r2, TRACEGATE_LEDGER: l2, TRACEGATE_HOST: 'startup', TRACEGATE_DEPS_PACKET: 'off', TRACEGATE_RED: 'off' };
  const CLI = path.join(PKG, 'src', 'cli.mjs');
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: r2, encoding: 'utf8', env: env2 });
  const C0 = g2('rev-parse', 'HEAD');
  const recordA = () => {
    g2('checkout', '-q', '--detach', C0);
    const run = fs.mkdtempSync(path.join(tmp, 'rec-')); fs.mkdirSync(path.join(run, 'raw'));
    fs.writeFileSync(path.join(run, 'raw', 'a.json'), JSON.stringify({ v: 2, subprocess: false, testFile: 'test/a.test.ts', node: process.version, loaded: ['test/a.test.ts'], exec: {}, unmapped: [], reads: ['data/boot.json'],
      boot: { n: 1, exec: {}, testExec: {}, impExec: {}, reads: ['data/boot.json'], testReads: [], impReads: [], digests: ['D'], entries: { imp: {}, boot: {}, test: {} } } }));
    fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(r2, 'test/a.test.ts'), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] }] }));
    cli('ingest', '--lane', 'app', '--run', run);
    g2('checkout', '-q', 'main');
  };
  g2('checkout', '-q', '-b', 'main');
  w2('data/boot.json', '{"b":2}\n'); g2('add', '-A'); g2('commit', '-qm', 'start-up data changed');
  const triageRows = () => fs.readdirSync(l2).filter((n) => n.startsWith('triage-')).flatMap((n) => fs.readFileSync(path.join(l2, n), 'utf8').trim().split('\n').slice(1));
  const runOnce = (behaviour) => { fs.writeFileSync(path.join(r2, 'behaviour.json'), JSON.stringify(behaviour)); return cli('run', '--lane', 'app', '--mode', 'shadow', '--boot-digest', digestOf(['D'])); };
  recordA();
  const F = runOnce({ failInFull: ['test/a.test.ts'] });
  check('run: the split\'s would-be miss is re-run alone', /re-running the start-up split's would-be MISS test\/a\.test\.ts alone/.test(F.stdout), F.stdout.split('\n').filter((l) => /start-up|MISS/.test(l)).join(' | '));
  check('run: passing alone, it is triaged a flake (it does not count against the split)', F.status !== 0 && triageRows().some((r) => r.endsWith('\tflake') && r.includes('test/a.test.ts')), JSON.stringify(triageRows()));
  recordA();
  const H = runOnce({ failInFull: ['test/a.test.ts'], failAlone: ['test/a.test.ts'] });
  check('run: failing alone, it is triaged a hole, which suspends the split', H.status !== 0 && triageRows().some((r) => r.endsWith('\thole') && r.includes('test/a.test.ts')), JSON.stringify(triageRows()));
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n== tracegate start-up split self-test: ${passed} passed, ${fail} failed ==`);
fs.rmSync(repo, { recursive: true, force: true });
fs.rmSync(ledger, { recursive: true, force: true });
fs.rmSync(RUNS, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
