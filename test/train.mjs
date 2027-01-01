#!/usr/bin/env node
// Merge-train tests: three PRs with one red, in a temporary repository. The gate
// is a script (no broker, no vitest) that fails when the tree holds "BAD" and logs
// the tree it passed, so the invariants can be checked against what was gated:
//   a red PR never lands; the target only points at a gated-green tree;
//   bisection ends within 2n − 1 gates; a moved target lands nothing.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-train-test-')));
const repo = path.join(tmp, 'repo'); const ledger = path.join(tmp, 'ledger'); const green = path.join(tmp, 'green.log');
fs.mkdirSync(repo);
for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];
Object.assign(process.env, { TRACEGATE_ROOT: repo, TRACEGATE_LEDGER: ledger, TRACEGATE_HOST: 'train' });
// The gates below make commits of their own (git commit-tree); CI machines have no git identity.
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
// The gate: red when any tracked file says BAD; on green, log the tree it saw.
const GATE = `node -e 'const {execSync}=require("child_process"); const files=execSync("git ls-files",{encoding:"utf8"}).split("\\n").filter(Boolean); if (files.some((f)=>require("fs").readFileSync(f,"utf8").includes("BAD"))) process.exit(1); require("fs").appendFileSync(${JSON.stringify(green)}, execSync("git rev-parse HEAD^{tree}",{encoding:"utf8"}))'`;

g('init', '-q', '-b', 'main');
w('tracegate.config.json', JSON.stringify({ lanes: { app: { dir: '.', src: 'src' } } }));
w('src/base.txt', 'base\n');
g('add', '-A'); g('commit', '-qm', 'base');
const branch = (name, file, text) => { g('checkout', '-q', '-b', name, 'main'); w(file, text); g('add', '-A'); g('commit', '-qm', name); g('checkout', '-q', 'main'); };
branch('pr1', 'src/one.txt', 'one\n');
branch('pr2', 'src/two.txt', 'BAD\n');
branch('pr3', 'src/three.txt', 'three\n');
branch('pr4', 'src/base.txt', 'conflicting edit\n');
branch('pr5', 'src/base.txt', 'another edit\n');

const T = await import('../src/train.mjs');
const { trainScore } = await import('../src/conductor.mjs');
const opts = { gate: GATE, 'no-lease': true, quiet: true };

// ── queueing ────────────────────────────────────────────────────────────────
for (const p of ['pr1', 'pr2', 'pr3']) T.add({ pr: p });
check('add pins each PR to its commit', T.queue().map((q) => q.sha).join() === ['pr1', 'pr2', 'pr3'].map((b) => g('rev-parse', b)).join());
let threw = false; try { T.add({ pr: 'pr1' }); } catch { threw = true; }
check('a PR cannot be queued twice', threw);
T.add({ pr: 'x=pr3' }); T.drop({ pr: 'x' });
check('drop takes a PR out of the queue', T.queue().map((q) => q.pr).join() === 'pr1,pr2,pr3');

// ── one red PR among three ──────────────────────────────────────────────────
const base = g('rev-parse', 'main');
const r = T.run(opts);
check('the two green PRs land, the red one is rejected', r.landed.sort().join() === 'pr1,pr3' && r.rejected.map((x) => x.pr).join() === 'pr2', JSON.stringify(r));
const tree = (ref) => g('rev-parse', `${ref}^{tree}`);
check('a red PR never lands: its commit is not in main', (() => { try { g('merge-base', '--is-ancestor', 'pr2', 'main'); return false; } catch { return true; } })());
const greens = fs.readFileSync(green, 'utf8').trim().split('\n');
check('main points at a commit whose exact tree was gated green', tree('main') === greens.at(-1) && g('rev-parse', 'main') !== base, `${tree('main')} vs ${greens.at(-1)}`);
check('every landed commit is a merge on top of the old main', (() => { try { g('merge-base', '--is-ancestor', base, 'main'); return true; } catch { return false; } })());
check('bisection ends within 2n − 1 gates (here 5: abc, ab, a, b, c)', r.gates === 5, String(r.gates));
check('the checked-out main was fast-forwarded and is clean', g('rev-parse', 'HEAD') === g('rev-parse', 'main') && g('status', '--porcelain') === '');
check('the queue is empty and the log says why pr2 was rejected', T.queue().length === 0 && T.status().recent.some((e) => e.pr === 'pr2' && e.event === 'rejected' && e.note.startsWith('red gate')));
check('the outcome reached the Conductor: one train, one red PR', (() => { const s = trainScore(); return s.trains === 1 && s.red === 1; })(), JSON.stringify(trainScore()));
check('no worktree is left behind', g('worktree', 'list').split('\n').length === 1, g('worktree', 'list'));

// ── conflicts ───────────────────────────────────────────────────────────────
T.add({ pr: 'pr4' }); T.add({ pr: 'pr5' });
const r2 = T.run(opts);
check('a PR that does not merge cleanly is rejected as a conflict; the other lands', r2.landed.join() === 'pr4' && r2.rejected[0]?.pr === 'pr5' && r2.rejected[0].why === 'merge conflict', JSON.stringify(r2));

// ── a moved target lands nothing ────────────────────────────────────────────
branch('pr6', 'src/six.txt', 'six\n');
T.add({ pr: 'pr6' });
g('checkout', '-q', '--detach', 'main'); // main is not checked out: the compare-and-swap path
const before = g('rev-parse', 'main');
const mover = `${GATE} && git -C ${JSON.stringify(repo)} update-ref refs/heads/main $(git -C ${JSON.stringify(repo)} commit-tree -p main -m moved main^{tree})`;
const r3 = T.run({ ...opts, gate: mover });
const moved = g('rev-parse', 'main');
check('a target that moved during the gate lands nothing', r3.landed.length === 0 && r3.invalidated === 'the target moved' && moved !== before && g('log', '-1', '--format=%s', 'main') === 'moved', JSON.stringify(r3));
check('...and the PR stays queued for the next train', T.queue().map((q) => q.pr).join() === 'pr6');
const r4 = T.run(opts);
check('the next train lands it on the moved target (compare-and-swap path)', r4.landed.join() === 'pr6' && g('rev-parse', 'main^1') === moved, JSON.stringify(r4));

// ── a checked-out target with local changes is not touched ──────────────────
g('checkout', '-q', 'main'); branch('pr7', 'src/seven.txt', 'seven\n'); T.add({ pr: 'pr7' });
w('src/base.txt', 'uncommitted\n');
const r5 = T.run(opts);
check('main checked out with local changes: nothing lands, the work is untouched', r5.landed.length === 0 && /local changes/.test(r5.invalidated ?? '') && fs.readFileSync(path.join(repo, 'src/base.txt'), 'utf8') === 'uncommitted\n', JSON.stringify(r5));
g('checkout', '-q', '--', 'src/base.txt'); T.drop({ pr: 'pr7' });

// ── every PR red ────────────────────────────────────────────────────────────
for (const n of ['a', 'b', 'c', 'd']) { branch(`bad-${n}`, `src/bad-${n}.txt`, 'BAD\n'); T.add({ pr: `bad-${n}` }); }
const tip = g('rev-parse', 'main');
const r6 = T.run(opts);
check('four red PRs: all rejected, main unchanged, at most 7 gates', r6.rejected.length === 4 && r6.landed.length === 0 && g('rev-parse', 'main') === tip && r6.gates <= 7, JSON.stringify(r6));

// ── the red packets' verdict, consulted before bisecting (red.mjs) ──────────
// A gate that always fails on the same file whatever it merges, and leaves a red
// packet for it, as `tracegate run` would. MODE=load also records that the file
// passed alone on a contended machine.
const redGate = path.join(tmp, 'red-gate.mjs');
fs.writeFileSync(redGate, `
import { execSync } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path';
const root = execSync('git rev-parse --show-toplevel', { encoding: 'utf8' }).trim();
const run = fs.mkdtempSync(path.join(${JSON.stringify(tmp)}, 'run-'));
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(root, 'test/env.test.ts'), status: 'failed', assertionResults: [{ fullName: 'env', status: 'failed', failureMessages: ['boom'] }] }] }));
const red = await import(${JSON.stringify(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'red.mjs'))});
const load = process.env.MODE === 'load';
red.writePacket({ lane: 'app', run, machine: { cores: 8, load1: 1, loadPerCore: 0.1, pressure: 'normal' },
  solo: load ? { results: { 'test/env.test.ts': { result: 'passed', ms: 5 } }, cap: { ran: 1, skipped: [], capHit: false, why: [] } } : null });
process.exit(1);
`);
g('checkout', '-q', 'main');
for (const n of ['a', 'b', 'c', 'd']) { branch(`env-${n}`, `src/env-${n}.txt`, `${n}\n`); T.add({ pr: `env-${n}` }); }
const envTip = g('rev-parse', 'main');
const r7 = T.run({ ...opts, gate: `node ${JSON.stringify(redGate)}` });
check('same reds in both sibling halves: do-not-bisect:environment stops the train after 3 gates', r7.stopped?.verdict === 'do-not-bisect:environment' && r7.gates === 3, JSON.stringify(r7));
check('...nothing is rejected or landed, main is unchanged, the queue is kept', r7.rejected.length === 0 && r7.landed.length === 0 && g('rev-parse', 'main') === envTip && T.queue().filter((q) => q.pr.startsWith('env-')).length === 4, JSON.stringify(r7));
const r8 = T.run({ ...opts, gate: `MODE=load TRACEGATE_CONTENDED=1 node ${JSON.stringify(redGate)}` });
check('every failing file passes alone under contention: do-not-bisect:load stops at the first gate', r8.stopped?.verdict === 'do-not-bisect:load' && r8.gates === 1 && r8.rejected.length === 0, JSON.stringify(r8));
const r9 = T.run({ ...opts, gate: `node ${JSON.stringify(redGate)}`, 'no-verdict': true });
check('--no-verdict bisects regardless (every PR rejected)', !r9.stopped && r9.rejected.length === 4, JSON.stringify(r9));

// ── a red base (TRACEGATE_TRAIN_BASE): do-not-bisect:base ───────────────────
// env.test.ts fails alone here AND at the base on the same case (as `tracegate
// run` records when the train names its base); with MODE=partial, bad.test.ts also
// fails, alone, only where a tracked file says BAD, and passes at the base.
const baseGate = path.join(tmp, 'base-gate.mjs');
fs.writeFileSync(baseGate, `
import { execSync } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path';
const root = execSync('git rev-parse --show-toplevel', { encoding: 'utf8' }).trim();
const bad = execSync('git ls-files', { encoding: 'utf8' }).split('\\n').filter(Boolean).some((f) => fs.readFileSync(f, 'utf8').includes('BAD'));
const files = ['test/env.test.ts', ...(process.env.MODE === 'partial' && bad ? ['test/bad.test.ts'] : [])];
const run = fs.mkdtempSync(path.join(${JSON.stringify(tmp)}, 'run-'));
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ testResults: files.map((f) => ({ name: path.join(root, f), status: 'failed', assertionResults: [{ fullName: f, status: 'failed', failureMessages: ['boom'] }] })) }));
const red = await import(${JSON.stringify(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'red.mjs'))});
const cap = { ran: files.length, skipped: [], capHit: false, why: [] };
red.writePacket({ lane: 'app', run, machine: { cores: 8, load1: 1, loadPerCore: 0.1, pressure: 'normal' },
  solo: { results: Object.fromEntries(files.map((f) => [f, { result: 'failed', ms: 5 }])), cap },
  baseRun: { ref: process.env.TRACEGATE_TRAIN_BASE, cap, skipped: null, results: { 'test/env.test.ts': { result: 'failed', ms: 5, cases: ['test/env.test.ts'] }, 'test/bad.test.ts': { result: 'passed', ms: 5, cases: [] } } } });
process.exit(1);
`);
const red = await import('../src/red.mjs');
for (const n of ['a', 'b', 'c', 'd']) { branch(`base-${n}`, `src/base-${n}.txt`, `${n}\n`); T.add({ pr: `base-${n}` }); }
const baseTip = g('rev-parse', 'main');
const r10 = T.run({ ...opts, gate: `node ${JSON.stringify(baseGate)}` });
check('every failing file red on the train\'s base too: do-not-bisect:base stops the train at the first gate', r10.stopped?.verdict === 'do-not-bisect:base' && r10.gates === 1 && r10.rejected.length === 0 && r10.landed.length === 0, JSON.stringify(r10));
check('...the gate was told the train\'s base, nothing moved, the queue is kept', red.readPacket(r10.stopped.packets[0]).train?.base === baseTip && g('rev-parse', 'main') === baseTip && T.queue().filter((q) => q.pr.startsWith('base-')).length === 4);
for (const n of ['a', 'b', 'd']) T.drop({ pr: `base-${n}` });
T.drop({ pr: 'base-c' });
branch('pbad', 'src/pbad.txt', 'BAD\n');
for (const p of ['base-a', 'base-b', 'pbad', 'base-d']) T.add({ pr: p === 'pbad' ? 'pbad' : p });
const r11 = T.run({ ...opts, gate: `MODE=partial node ${JSON.stringify(baseGate)}` });
check('partial overlap: the train still bisects, and rejects the PR that is red beyond the base', r11.rejected.map((x) => x.pr).join() === 'pbad' && !r11.stopped && r11.gates === 5, JSON.stringify(r11));
check('...halves red only where the base is are held: not landed, not rejected, still queued', r11.held.map((h) => h.prs.join('+')).join() === 'base-a+base-b,base-d' && r11.landed.length === 0 && T.queue().map((q) => q.pr).sort().join() === 'base-a,base-b,base-d' && g('rev-parse', 'main') === baseTip, JSON.stringify(r11.held));
check('...each held PR logs a `held` event naming the base-red files, and stays queued', T.holdStreak('base-a', 'base-red test/env.test.ts') === 1 && T.history(50).some((h) => h.event === 'held' && h.pr === 'base-d'));
// The hold is bounded: held --max-holds trains in a row for the same files, a half
// falls through to bisection and its PRs are rejected alone, with the count.
branch('pbad2', 'src/pbad2.txt', 'BAD\n'); T.add({ pr: 'pbad2' });
const r12 = T.run({ ...opts, gate: `MODE=partial node ${JSON.stringify(baseGate)}`, 'max-holds': 2 });
check('max-holds: under the bound, a half red only where the base is is held again', r12.held.flatMap((h) => h.prs).sort().join() === 'base-a,base-b,base-d' && r12.rejected.map((x) => x.pr).join() === 'pbad2' && T.holdStreak('base-a', 'base-red test/env.test.ts') === 2, JSON.stringify(r12));
branch('pbad3', 'src/pbad3.txt', 'BAD\n'); T.add({ pr: 'pbad3' });
const r13 = T.run({ ...opts, gate: `MODE=partial node ${JSON.stringify(baseGate)}`, 'max-holds': 2 });
check('max-holds: held K trains in a row for the same files → bisected and rejected, never held forever', r13.held.length === 0 && r13.rejected.map((x) => x.pr).sort().join() === 'base-a,base-b,base-d,pbad3' && r13.rejected.filter((x) => x.pr.startsWith('base-')).every((x) => /held 2 trains in a row/.test(x.why)) && r13.landed.length === 0 && g('rev-parse', 'main') === baseTip && T.queue().length === 0, JSON.stringify(r13));

// ── one train at a time ─────────────────────────────────────────────────────
const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
fs.writeFileSync(path.join(ledger, 'train.lock'), String(sleeper.pid));
let busy = ''; try { T.run(opts); } catch (e) { busy = e.message; }
check('a second train refuses while one runs', /another train is running/.test(busy), busy);
sleeper.kill();
fs.writeFileSync(path.join(ledger, 'train.lock'), '999999');
let stale = true; try { T.run(opts); } catch { stale = false; }
check('...and a lock left by a dead process is taken over', stale && !fs.existsSync(path.join(ledger, 'train.lock')));

// ── size at enqueue (field note 10) ─────────────────────────────────────────
{
  const { resetContext } = await import('../src/config.mjs');
  const setTrain = (train) => { w('tracegate.config.json', JSON.stringify({ lanes: { app: { dir: '.', src: 'src' } }, ...(train ? { train } : {}) })); g('add', '-A'); g('commit', '-qm', 'config'); resetContext(); };
  g('checkout', '-q', '-b', 'big', 'main');
  for (let i = 0; i < 12; i++) w(`src/api/h${i}.txt`, `${i}\n`);
  g('add', '-A'); g('commit', '-qm', 'big, part 1'); // two commits: the size is the whole PR, not its last commit
  for (let i = 0; i < 5; i++) w(`web/ui/c${i}.txt`, `${'x'.repeat(400)}\n`);
  g('add', '-A'); g('commit', '-qm', 'big'); g('checkout', '-q', 'main');
  check('size: defaults are 150 files, 1 MB and warn; junk falls back to them', JSON.stringify(T.sizeLimits({ maxFiles: -3, oversize: 'nope' })) === JSON.stringify(T.SIZE_DEFAULTS));
  check('size: the split groups changed files by directory, biggest first', JSON.stringify(T.splitBy(['src/api/a.ts', 'src/api/b.ts', 'web/ui/c.ts', 'README.md'])) === JSON.stringify([{ dir: 'src/api', files: 2 }, { dir: '.', files: 1 }, { dir: 'web/ui', files: 1 }].sort((a, b) => b.files - a.files || a.dir.localeCompare(b.dir))));
  const m = T.sizeCheck(g('rev-parse', 'big').trim(), 'main', { maxFiles: 10, maxDiffBytes: 1000, oversize: 'warn' });
  check('size: counts the files and diff bytes against the merge base, and says what is over', m.files === 17 && m.bytes > 2000 && m.over.length === 2 && /17 files \(limit 10\)/.test(m.over[0]) && m.split[0].dir === 'src/api' && m.split[0].files === 12, JSON.stringify(m));
  setTrain({ maxFiles: 10, oversize: 'refuse' });
  let err = ''; try { T.add({ pr: 'big' }); } catch (e) { err = e.message; }
  check('size: "refuse" keeps an oversize PR out of the queue, with the split it needs', /too big to gate or review/.test(err) && /src\/api \(12\)/.test(err) && !T.queue().some((q) => q.pr === 'big'), err);
  const ok = T.add({ pr: 'big', 'allow-large': 'a generated client, reviewed as one' });
  const row = T.history(5).find((r) => r.pr === 'big' && r.event === 'add');
  check('size: --allow-large queues it anyway and records why', ok.size.over.length === 1 && /oversize: 17 files.*allowed: a generated client/.test(row?.note ?? ''), JSON.stringify(row));
  T.drop({ pr: 'big' });
  setTrain({ maxFiles: 10 });
  const warned = T.add({ pr: 'big' });
  check('size: the default "warn" queues it and marks it oversize', T.queue().some((q) => q.pr === 'big') && warned.size.over.length === 1 && /oversize/.test(T.queue().find((q) => q.pr === 'big').note));
  T.drop({ pr: 'big' });
  setTrain({ maxFiles: 10, oversize: 'off' });
  check('size: "off" measures nothing', T.add({ pr: 'big' }).size === null);
  T.drop({ pr: 'big' });
  setTrain(null);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n== train tests: ${fail} FAILED, ${pass} passed ==` : `\n== train tests: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
