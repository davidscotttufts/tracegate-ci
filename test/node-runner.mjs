#!/usr/bin/env node
// The plain-Node runner (src/runners/node.mjs, src/node-runner.mjs, src/node-setup.mjs): listing by
// glob, per-file verdicts in the shape the predictor reads, the per-file timeout, and a recorded run
// writing each file's footprint, including a test that ends with process.exit().
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRIVER = path.join(HERE, '..', 'src', 'node-runner.mjs');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const { globRe, list, parseResults } = await import('../src/runners/node.mjs');
const { runnerOf } = await import('../src/runners/index.mjs');

check('glob: * stays within a folder', globRe('test/*.test.mjs').test('test/a.test.mjs') && !globRe('test/*.test.mjs').test('test/x/a.test.mjs'));
check('glob: **/ spans folders, including none', globRe('test/**/*.test.mjs').test('test/a.test.mjs') && globRe('test/**/*.test.mjs').test('test/x/y/a.test.mjs'));
check('glob: dots are literal', !globRe('a.mjs').test('abmjs'));
check('registry: "runner": "node" resolves', runnerOf({ runner: 'node' }).name === 'node');

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-node-runner-')));
const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), s); };
w('package.json', JSON.stringify({ name: 'nr', type: 'module' }));
w('tracegate.config.json', JSON.stringify({ lanes: { app: { dir: '.', src: 'src', runner: 'node', tests: ['test/**/*.test.mjs'], testsExclude: ['test/slow/**'] } } }));
w('src/math.mjs', 'export function add(a, b) { return a + b; }\nexport function unused() { return 0; }\n');
w('test/add.test.mjs', "import { add } from '../src/math.mjs';\nif (add(1, 2) !== 3) process.exit(1);\nprocess.exit(0);\n");
w('test/red.test.mjs', "process.exitCode = 3;\n");
w('test/deep/quiet.test.mjs', "import '../../src/math.mjs';\n");
w('test/slow/long.test.mjs', "setTimeout(() => {}, 60000);\n");
w('test/helper.mjs', 'export const x = 1;\n');
w('test/ownrec.test.mjs', "process.env.TRACEGATE_RECORD = process.env.TG_OWN;\nconst { recorderState } = await import(process.env.TG_SRC + '/recorder.mjs');\nawait recorderState({ repoRoot: process.cwd(), srcPrefix: 'src/' });\nprocess.exit(0);\n");
w('test/env.test.mjs', "process.exit(Object.keys(process.env).some((k) => k.startsWith('TRACEGATE_')) ? 1 : 0);\n");
execFileSync('git', ['init', '-q'], { cwd: tmp });

const ln = { name: 'app', dir: '', tests: ['test/**/*.test.mjs'], testsExclude: ['test/slow/**'] };
const listed = list(ln, tmp).map((f) => path.relative(tmp, f));
check('list: the globs pick test files in every folder, not helpers, minus testsExclude', listed.join() === 'test/add.test.mjs,test/deep/quiet.test.mjs,test/env.test.mjs,test/ownrec.test.mjs,test/red.test.mjs', listed.join());
check('list: the default glob is test/**/*.test.mjs', list({ dir: '' }, tmp).length === 6);

const run = path.join(tmp, '.run');
const go = (files, extra = [], env = {}) => spawnSync(process.execPath, [DRIVER, 'run', `--tg-results=${path.join(run, 'results.json')}`, ...extra, ...files], { cwd: tmp, encoding: 'utf8', env: { ...process.env, TRACEGATE_ROOT: tmp, TRACEGATE_LANE: 'app', ...env } });

let r = go(listed);
const res = parseResults(JSON.parse(fs.readFileSync(path.join(run, 'results.json'), 'utf8')));
const st = Object.fromEntries(res.map((x) => [path.relative(tmp, x.name), x.status]));
check('verdicts: exit 0 passes, process.exitCode 3 fails, one entry per file', st['test/add.test.mjs'] === 'passed' && st['test/red.test.mjs'] === 'failed' && st['test/deep/quiet.test.mjs'] === 'passed' && res.length === 5, JSON.stringify(st));
check('exit code: 1 when any file failed', r.status === 1, String(r.status));
r = go(['test/add.test.mjs']);
check('exit code: 0 when every file passed', r.status === 0, r.stderr);
r = go(['test/slow/long.test.mjs'], ['--tg-timeout=500']);
check('timeout: a file past --tg-timeout is killed, and the run exits 124', r.status === 124, String(r.status));

fs.rmSync(run, { recursive: true, force: true });
r = go(['test/add.test.mjs', 'test/deep/quiet.test.mjs'], [], { TRACEGATE_RECORD: run });
const raw = fs.existsSync(path.join(run, 'raw')) ? fs.readdirSync(path.join(run, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(run, 'raw', f), 'utf8'))) : [];
const byFile = Object.fromEntries(raw.map((f) => [f.testFile, f]));
check('record: one footprint per file, including one that ended with process.exit()', raw.length === 2 && byFile['test/add.test.mjs'] && byFile['test/deep/quiet.test.mjs'], `${raw.length} footprints; ${r.stderr}`);
const add = byFile['test/add.test.mjs'];
check('record: the footprint names the source module it loaded', add?.loaded.includes('src/math.mjs'), JSON.stringify(add?.loaded));
check('record: functions are mapped (offsets into the file as written), not unmapped', add?.exec?.['src/math.mjs'] && !add.unmapped.length, JSON.stringify(add?.exec));
const quiet = byFile['test/deep/quiet.test.mjs'];
check('record: a file that called nothing records fewer executed functions', quiet && quiet.exec['src/math.mjs'] && quiet.exec['src/math.mjs'].offs.length < add.exec['src/math.mjs'].offs.length, JSON.stringify(quiet?.exec));
check('record: the test sees no TRACEGATE_* setting (a test that runs Tracegate itself)', go(['test/env.test.mjs'], [], { TRACEGATE_RECORD: run, TRACEGATE_LEDGER: '/elsewhere', TRACEGATE_HOST: 'ci' }).status === 0);
{
  const own = path.join(tmp, '.own'); fs.rmSync(own, { recursive: true, force: true });
  const r2 = go(['test/ownrec.test.mjs'], [], { TRACEGATE_RECORD: own, TG_SRC: path.join(HERE, '..', 'src'), TG_OWN: path.join(tmp, '.own-inner') });
  const fps = fs.existsSync(path.join(own, 'raw')) ? fs.readdirSync(path.join(own, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(own, 'raw', f), 'utf8'))) : [];
  check('record: a test that starts its own recorder gets a fresh one, and its footprint is marked to always run', r2.status === 0 && fps.length === 1 && fps[0].subprocess === true, `${r2.status} ${JSON.stringify(fps.map((f) => f.subprocess))} ${r2.stderr.slice(0, 900)}`);
}
check('record: the exit code a test asked for survives the wrap', go(['test/red.test.mjs'], [], { TRACEGATE_RECORD: run }).status === 1);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n== node runner tests: ${fail} FAILED, ${pass} passed ==` : `\n== node runner tests: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
