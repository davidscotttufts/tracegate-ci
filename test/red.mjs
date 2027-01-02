#!/usr/bin/env node
// Red Reader tests (Phase 1; src/red.mjs). A throwaway git repo and ledger; a
// synthetic red run; then the packet, the closed-world opinion, the escalate-only
// property, scoring against triage, and the MCP surface. Every check is a ✓/✗ line.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(PKG, 'src', 'cli.mjs');
let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-red-test-')));
const repo = path.join(tmp, 'repo'); const ledger = path.join(tmp, 'ledger');
fs.mkdirSync(repo);
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
g('init', '-q');
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const commit = (m) => { g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', m); return g('rev-parse', 'HEAD').trim(); };
w('src/a.ts', 'export const a = 1;\n'); w('test/a.test.ts', "it('a', () => {});\n"); w('test/b.test.ts', "it('b', () => {});\n");
const C1 = commit('one');
w('src/a.ts', 'export const a = 2; // the change\n');
const C2 = commit('two');
process.env.TRACEGATE_ROOT = repo; process.env.TRACEGATE_LEDGER = ledger; process.env.TRACEGATE_HOST = 'redtest';
delete process.env.TRACEGATE_CONTENDED;
const red = await import('../src/red.mjs');

// A red run: a.test.ts failed as a MISS (predicted reusable), b.test.ts failed and was predicted to run.
const run = path.join(tmp, 'run'); fs.mkdirSync(run);
fs.writeFileSync(path.join(run, 'predict.json'), JSON.stringify({ lane: 'default', mode: 'enforce', head: C2, decisions: {
  'test/a.test.ts': { run: false, audit: true, reason: 'reusable' }, 'test/b.test.ts': { run: true, reason: 'body of a function the test ran (src/a.ts)' } } }));
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ testResults: [
  { name: path.join(repo, 'test/a.test.ts'), status: 'failed', assertionResults: [{ fullName: 'a works', status: 'failed', failureMessages: ['\x1b[31mexpected 2 to be 1\x1b[0m\n    at test/a.test.ts:1:1'] }] },
  { name: path.join(repo, 'test/b.test.ts'), status: 'failed', message: 'x'.repeat(9000), assertionResults: [] },
  { name: path.join(repo, 'test/c.test.ts'), status: 'passed', assertionResults: [{ fullName: 'c', status: 'passed' }] },
] }));
fs.writeFileSync(path.join(run, 'misses.txt'), 'test/a.test.ts\n');
const p = red.writePacket({ lane: 'default', run, rechecks: { 'test/a.test.ts': 'failed' } });

const A = p.failed.find((f) => f.file === 'test/a.test.ts'); const B = p.failed.find((f) => f.file === 'test/b.test.ts');
check('packet: every failing file, and only those', p.failedCount === 2 && !!A && !!B && !p.failed.some((f) => f.file === 'test/c.test.ts'), JSON.stringify(p.failed.map((f) => f.file)));
check('packet: failure text, with terminal colour codes removed', A.text.includes('expected 2 to be 1') && !A.text.includes('\x1b'), A.text);
check('packet: the prediction and its reason per file', A.prediction?.run === false && A.prediction.audit === true && /function the test ran/.test(B.prediction?.reason ?? ''));
check('packet: the MISS and how its re-run alone went', A.miss === true && A.recheckAlone === 'failed' && B.miss === false);
check('packet: long failure text is clipped, and says so', B.text.length < 4200 && /more characters clipped/.test(B.text));
check('packet: what changed against the first parent, with the diff', p.base === `${C2}^` && p.changed.some((l) => l.endsWith('src/a.ts')) && p.diff.includes('the change'), JSON.stringify(p.changed));
check('packet: stored in the ledger and indexed', fs.existsSync(path.join(ledger, 'red', `${p.id}.json`)) && red.listRed()[0]?.id === p.id);
// The traversal target EXISTS (a JSON file just outside red/), so only the id rule can refuse it.
fs.writeFileSync(path.join(ledger, 'outside.json'), JSON.stringify({ id: 'outside' }));
check('packet: read back by id; a path in the id is refused', red.readPacket(p.id).id === p.id && (() => { try { red.readPacket('../outside'); return false; } catch { return true; } })());

// Opinions: closed world.
const refused = (o) => { try { red.annotate(o); return false; } catch (e) { return /opinion refused/.test(e.message); } };
const good = { id: p.id, verdict: 'real', escalate: true, confidence: 0.8, reasons: 'src/a.ts:1 changed a from 1 to 2; test/a.test.ts:1 expects 1.' };
check('opinion: an unknown verdict is refused', refused({ ...good, verdict: 'green' }));
check('opinion: escalate must be a boolean', refused({ ...good, escalate: 'yes' }));
check('opinion: confidence outside 0..1 is refused', refused({ ...good, confidence: 1.5 }));
check('opinion: an unknown field is refused (no smuggled "triage" or "pass")', refused({ ...good, triage: 'flake' }) && refused({ ...good, pass: true }));
check('opinion: a file that did not fail in the packet is refused', refused({ ...good, files: ['test/c.test.ts'] }));
check('opinion: a missing packet is refused', refused({ ...good, id: 'default-000000000000-x' }));
check('opinion: nothing was stored by the refused ones', red.opinions().length === 0);
const rec = red.annotate(good);
check('opinion: a valid one is stored with the packet\'s lane and head', rec.head === C2 && red.opinions().length === 1 && red.listRed()[0].opinion?.verdict === 'real');

// Escalate-only: an opinion never reaches triage or the miss log.
const triageFiles = () => { try { return fs.readdirSync(ledger).filter((f) => f.startsWith('triage-')); } catch { return []; } };
red.annotate({ ...good, verdict: 'flake-suspect', escalate: false, confidence: 0.9, reasons: 'a flake, says the model' });
check('escalate-only: a flake-suspect opinion writes NO triage row', triageFiles().length === 0);
check('escalate-only: nothing in the predictor imports the Red Reader', !fs.readFileSync(path.join(PKG, 'src', 'predictor.mjs'), 'utf8').includes('red.mjs'));
// Two packets written at the SAME instant, under a frozen clock. Comparing p and q
// instead only tested this when the test ran fast enough to keep them in one second:
// on a slow CI runner they fell in different seconds and the witness passed unbroken.
{
  const RealDate = globalThis.Date;
  const frozen = RealDate.parse('2026-11-01T12:00:00.000Z');
  globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [frozen])); } static now() { return frozen; } };
  let r1, r2;
  try { r1 = red.writePacket({ lane: 'default', run, base: C1 }); r2 = red.writePacket({ lane: 'default', run, base: C1 }); } finally { globalThis.Date = RealDate; }
  check('packet ids are unique even for two packets in the same second from one process', r1.id !== r2.id && fs.existsSync(path.join(ledger, 'red', `${r1.id}.json`)) && fs.existsSync(path.join(ledger, 'red', `${r2.id}.json`)), `${r1.id} ${r2.id}`);
}
fs.writeFileSync(path.join(run, 'misses.txt'), '');
const q = red.writePacket({ lane: 'default', run, base: C1 });
red.annotate({ id: q.id, verdict: 'infra', escalate: false, confidence: 0.5, reasons: 'load' });
check('list: newest first when nothing is escalated', red.listRed()[0].id === q.id);
red.annotate({ ...good, reasons: 'escalating again with new evidence' });
check('list: an escalated packet sorts above a newer one that is not', red.listRed()[0].id === p.id && red.listRed()[0].opinion.escalate === true);
check('packet: --base is honoured', red.readPacket(q.id).base === C1);

// Score against triage (the person's verdict).
fs.writeFileSync(path.join(ledger, 'triage-redtest.tsv'), `at\tlane\tfile\thead\tverdict\n${new Date().toISOString()}\tdefault\ttest/a.test.ts\t${C2.slice(0, 12)}\thole\n`);
const sc = red.score();
check('score: an opinion is compared with the later triage of the same file and head', sc.scored === 3 && sc.agree === 2 && sc.disagree.length === 1 && sc.disagree[0].said === 'flake-suspect', JSON.stringify(sc));

// Phase 1b: an escalated `real` opinion on a MISS raises the runner's flake to a hole.
const pred = await import('../src/predictor.mjs');
const h12 = C2.slice(0, 12);
const t0 = new Date(Date.now() - 60_000).toISOString(); const t1 = new Date(Date.now() - 30_000).toISOString();
fs.writeFileSync(path.join(ledger, 'misses-redtest.tsv'), `at\tlane\thead\tfile\treason\n${t0}\tdefault\t${h12}\ttest/a.test.ts\treusable\n`);
fs.writeFileSync(path.join(ledger, 'triage-redtest.tsv'), `at\tlane\tfile\thead\tverdict\n${t1}\tdefault\ttest/a.test.ts\t${h12}\tflake\n`);
fs.rmSync(path.join(ledger, 'escalations-redtest.tsv'), { force: true });
check('escalation: before any opinion, the recheck flake excuses the miss', pred.entryBar('default').recentMiss === false);
check('escalation: a red that was NOT a miss is not escalated', red.annotate({ ...good, files: ['test/b.test.ts'], confidence: 0.95 }).escalated.length === 0 && pred.entryBar('default').recentMiss === false);
check('escalation: below the confidence floor nothing is raised', red.annotate({ ...good, confidence: 0.5 }).escalated.length === 0 && pred.entryBar('default').recentMiss === false);
check('escalation: a flake-suspect or un-escalated opinion raises nothing', red.annotate({ ...good, escalate: false, confidence: 0.95 }).escalated.length === 0 && pred.entryBar('default').recentMiss === false);
const esc = red.annotate({ ...good, confidence: 0.9 });
check('escalation: a confident escalated MISS suspends the lane again', esc.escalated.join() === 'test/a.test.ts' && pred.entryBar('default').recentMiss === true, JSON.stringify(esc.escalated));
await new Promise((r) => setTimeout(r, 5));
pred.triage({ lane: 'default', file: 'test/a.test.ts', head: h12, verdict: 'flake' });
check('escalation: a person who says flake afterwards has the last word', pred.entryBar('default').recentMiss === false);
check('escalation: score counts it raised, and overridden by the person', (() => { const x = red.score(); return x.raised === 1 && x.overridden === 1; })(), JSON.stringify(red.score()));

// Phase 1c: solo re-checks, machine context, classes and the bisect verdict.
{
  const quiet = { cores: 8, load1: 2, loadPerCore: 0.25, pressure: 'normal', swapTotalMB: 17408, swapFreeMB: 682 };
  check('contention: a quiet machine is not contended, even with little free swap where the kernel gives a pressure level', red.contentionOf(quiet).contended === false, JSON.stringify(red.contentionOf(quiet)));
  check('contention: the broker\'s CONTENDED start counts', red.contentionOf(quiet, { envContended: true }).contended === true);
  check('contention: kernel memory pressure warn or critical counts', red.contentionOf({ ...quiet, pressure: 'warn' }).contended && red.contentionOf({ ...quiet, pressure: 'critical' }).contended);
  check('contention: load per core at or over the bar counts, and says why', /per core/.test(red.contentionOf({ ...quiet, load1: 16, loadPerCore: 2 }).why.join()) && !red.contentionOf({ ...quiet, loadPerCore: 1.4 }).contended);
  check('contention: low free swap counts only where there is no pressure level', red.contentionOf({ ...quiet, pressure: null }).contended === true);
  check('classify: fails alone = real; passes alone = load (contended) or unexplained-pass-alone (quiet); else unchecked',
    red.classify('failed', true) === 'real' && red.classify('passed', true) === 'load' && red.classify('passed', false) === 'unexplained-pass-alone' && red.classify('timeout', true) === 'unchecked' && red.classify(null, false) === 'unchecked');

  // The bounded re-check loop, with a fake runner and a fake clock.
  const files = Array.from({ length: 12 }, (_, i) => `test/f${i}.test.ts`);
  const ran = []; let clock = 0;
  const exec = (f, timeoutMs) => { ran.push([f, timeoutMs]); clock += 1000; return { rc: f.endsWith('f1.test.ts') ? 1 : 0, ms: 1000, timedOut: false }; };
  const r1 = red.recheckAlone({ files, misses: ['test/f11.test.ts'], exec, maxFiles: 3, timeoutS: 60, budgetS: 900, now: () => clock });
  check('recheck: at most maxFiles ordinary files run; the cap is recorded with the files it skipped', r1.cap.ran === 4 && r1.cap.capHit && r1.cap.skipped.length === 8 && /more than 3/.test(r1.cap.why.join()), JSON.stringify(r1.cap));
  check('recheck: a MISS always runs, first, beyond the cap', ran[0][0] === 'test/f11.test.ts' && r1.results['test/f11.test.ts']?.result === 'passed');
  check('recheck: each result carries pass/fail and its duration', r1.results['test/f1.test.ts']?.result === 'failed' && r1.results['test/f0.test.ts']?.ms === 1000);
  check('recheck: each run is bounded by timeoutS', ran.every(([, t]) => t <= 60_000));
  ran.length = 0; clock = 0;
  const r2 = red.recheckAlone({ files: files.slice(0, 5), exec, maxFiles: 10, timeoutS: 60, budgetS: 2, now: () => clock });
  check('recheck: the total budget stops it, and says so', r2.cap.ran === 2 && r2.cap.skipped.length === 3 && /budget ran out/.test(r2.cap.why.join()), JSON.stringify(r2.cap));
  const r3 = red.recheckAlone({ files: ['test/hang.test.ts'], exec: () => ({ rc: 124, ms: 60_000, timedOut: true }), now: () => 0 });
  check('recheck: a re-run that times out is recorded as a timeout', r3.results['test/hang.test.ts'].result === 'timeout' && /timed out/.test(r3.cap.why.join()));

  // Packets with solo results, an injected machine, and a train.
  const two = path.join(tmp, 'run2'); fs.mkdirSync(two);
  const res = (names) => JSON.stringify({ testResults: names.map((n) => ({ name: path.join(repo, n), status: 'failed', startTime: 100, endTime: 350, assertionResults: [{ fullName: n, status: 'failed', failureMessages: ['x'] }] })) });
  fs.writeFileSync(path.join(two, 'results.json'), res(['test/a.test.ts', 'test/b.test.ts']));
  const solo = (a, b) => ({ results: { 'test/a.test.ts': { result: a, ms: 40 }, 'test/b.test.ts': { result: b, ms: 50 } }, cap: { maxFiles: 10, timeoutS: 300, budgetS: 900, ran: 2, skipped: [], capHit: false, why: [] } });
  const busy = { ...quiet, load1: 20, loadPerCore: 2.5 };
  const pk = (o) => red.writePacket({ lane: 'default', run: two, base: C1, ...o });
  const L = pk({ solo: solo('passed', 'passed'), machine: busy });
  check('packet v2: per-file solo result and duration, the failing run\'s duration, and the class', L.v === 2 && L.failed[0].solo.result === 'passed' && L.failed[0].solo.ms === 40 && L.failed[0].ms === 250 && L.failed.every((f) => f.class === 'load'), JSON.stringify(L.failed.map((f) => [f.solo, f.ms, f.class])));
  check('packet v2: the machine at failure and the contention verdict with its reasons', L.machine.loadPerCore === 2.5 && L.contention.contended && /per core/.test(L.contention.why.join()) && L.recheck.capHit === false);
  const vL = red.verdict(L);
  check('verdict: every failing file passes alone under contention → do-not-bisect:load, and the run is still red', vL.verdict === 'do-not-bisect:load' && vL.red === true, JSON.stringify(vL));
  const vR = red.verdict(pk({ solo: solo('passed', 'failed'), machine: busy }));
  check('verdict: one file fails alone → bisect, naming it', vR.verdict === 'bisect' && /fail alone/.test(vR.reason) && vR.classes.real === 1, JSON.stringify(vR));
  const U = pk({ solo: solo('passed', 'passed'), machine: quiet });
  const vU = red.verdict(U);
  check('verdict: passes alone on a QUIET machine → unexplained-pass-alone, bisect and escalate, never a flake', U.failed.every((f) => f.class === 'unexplained-pass-alone') && vU.verdict === 'bisect' && vU.escalate === true && /not a flake/.test(vU.reason), JSON.stringify(vU));
  check('verdict: an unchecked file (cap hit) → bisect, with the cap\'s reason', (() => { const v = red.verdict(pk({ solo: { results: { 'test/a.test.ts': { result: 'passed', ms: 1 } }, cap: { ran: 1, skipped: ['test/b.test.ts'], capHit: true, why: ['more than 1 failing files'] } }, machine: busy })); return v.verdict === 'bisect' && /more than 1/.test(v.reason); })());
  check('verdict: no failing file recorded → bisect', (() => { const e = path.join(tmp, 'run3'); fs.mkdirSync(e); return red.verdict(red.writePacket({ lane: 'default', run: e, base: C1, machine: busy })).verdict === 'bisect'; })());

  // Cross-packet: sibling sub-trains of one train.
  const inTrain = (id, prs, o) => { Object.assign(process.env, { TRACEGATE_TRAIN_ID: id, TRACEGATE_TRAIN_PRS: prs }); try { return pk(o); } finally { delete process.env.TRACEGATE_TRAIN_ID; delete process.env.TRACEGATE_TRAIN_PRS; } };
  const real = { solo: solo('failed', 'failed'), machine: quiet };
  const parent = inTrain('T1', '1,2,3,4', real); const left = inTrain('T1', '1,2', real);
  check('packet: a gate in a train records the train id and its PRs', left.train?.id === 'T1' && left.train.prs.join() === '1,2');
  check('verdict: parent and child (shared PRs) red on the same files are NOT siblings → bisect', red.verdict(left, [parent]).verdict === 'bisect');
  const right = inTrain('T1', '3,4', real);
  const vE = red.verdict(right, [parent, left, right]);
  check('verdict: sibling halves (no PR in common) red on the same files → do-not-bisect:environment, naming the sibling', vE.verdict === 'do-not-bisect:environment' && vE.siblings.join() === left.id, JSON.stringify(vE));
  fs.writeFileSync(path.join(two, 'results.json'), res(['test/a.test.ts']));
  const other = inTrain('T1', '3,4', { solo: solo('failed', 'failed'), machine: quiet });
  check('verdict: siblings red on DIFFERENT files → bisect', red.verdict(other, [left]).verdict === 'bisect');
  fs.writeFileSync(path.join(two, 'results.json'), res(['test/a.test.ts', 'test/b.test.ts']));
  const elsewhere = inTrain('T2', '3,4', real);
  check('verdict: the same files red in ANOTHER train are not siblings → bisect', red.verdict(elsewhere, [left]).verdict === 'bisect');
  const gv = red.gateVerdict({ head: C2.slice(0, 7), trainId: 'T1' });
  check('gateVerdict: finds the packets at a head in a train', gv.packets.length >= 1 && gv.red === true && red.BISECT.includes(gv.verdict), JSON.stringify(gv));
  check('gateVerdict: no packet at a head → bisect', red.gateVerdict({ head: '0000000', trainId: 'none' }).verdict === 'bisect');
  const cli = (...a) => execFileSync(process.execPath, [CLI, 'red', 'verdict', ...a], { encoding: 'utf8', cwd: repo });
  const j = JSON.parse(cli(vE.id, '--json'));
  check('CLI: red verdict <id> --json prints the verdict', j.verdict === 'do-not-bisect:environment' && j.red === true && j.siblings.length === 1, JSON.stringify(j));
  check('CLI: red verdict --head <ref> --train <id> picks the gate\'s packets', JSON.parse(cli('--head', 'HEAD', '--train', 'T2', '--json')).packets.length === 1);

  // The train's base: a file that fails alone here AND at the base, on the same
  // test case, is base-red; no PR in the train can be its culprit.
  const atBase = (a, b, o = {}) => ({ ref: C1, results: { ...(a ? { 'test/a.test.ts': { ms: 30, cases: ['test/a.test.ts'], ...a } } : {}), ...(b ? { 'test/b.test.ts': { ms: 30, cases: ['test/b.test.ts'], ...b } } : {}) },
    cap: { maxFiles: 10, timeoutS: 300, budgetS: 800, ran: 2, skipped: [], capHit: false, why: [] }, skipped: null, ...o });
  const both = { result: 'failed' };
  const noBase = red.verdict(pk(real));
  check('base: without base evidence the verdict is unchanged (bisect, baseRed empty)', noBase.verdict === 'bisect' && noBase.baseRed.length === 0 && noBase.reason === '2 of 2 failing file(s) fail alone at this tree too', JSON.stringify(noBase));
  const BR = pk({ ...real, baseRun: atBase(both, both) });
  check('packet: each failing file records its re-run at the base, and the packet the base re-check', BR.failed.every((f) => f.base?.result === 'failed' && f.base.cases.length === 1) && BR.baseRecheck?.ref === C1 && BR.baseRecheck.skipped === null, JSON.stringify(BR.baseRecheck));
  const vB = red.verdict(BR);
  check('base: every failing file also fails alone at the base, same case → do-not-bisect:base, still red, naming them', vB.verdict === 'do-not-bisect:base' && vB.red === true && vB.baseRed.join() === 'test/a.test.ts,test/b.test.ts' && vB.reason.includes(C1.slice(0, 12)) && vB.classes.real === 2, JSON.stringify(vB));
  const vG = red.verdict(pk({ ...real, baseRun: atBase({ result: 'passed', cases: [] }, { result: 'passed', cases: [] }) }));
  check('base: the base passes them → bisect, exactly as without base evidence', vG.verdict === 'bisect' && vG.baseRed.length === 0 && vG.reason === noBase.reason, JSON.stringify(vG));
  const vS = red.verdict(pk({ ...real, baseRun: { ref: C1, results: {}, cap: null, skipped: 'the base is not an ancestor of this run' } }));
  check('base: a base re-check that was skipped → bisect, unchanged', vS.verdict === 'bisect' && vS.baseRed.length === 0 && vS.reason === noBase.reason, JSON.stringify(vS));
  const vP = red.verdict(pk({ ...real, baseRun: atBase(both, { result: 'passed', cases: [] }) }));
  check('base: partial overlap → still bisect for the others, naming the base-red file', vP.verdict === 'bisect' && vP.baseRed.join() === 'test/a.test.ts' && /1 of 2 failing file\(s\) fail alone at this tree too and not at the base/.test(vP.reason) && vP.reason.includes('test/a.test.ts'), JSON.stringify(vP));
  const vPL = red.verdict(pk({ solo: solo('failed', 'passed'), machine: busy, baseRun: atBase(both, null) }));
  check('base: base-red plus files that pass alone under load → do-not-bisect:load, naming the base-red file', vPL.verdict === 'do-not-bisect:load' && vPL.baseRed.join() === 'test/a.test.ts', JSON.stringify(vPL));
  const vC = red.verdict(pk({ ...real, baseRun: atBase({ result: 'failed', cases: ['cannot find module ./generated'] }, { result: 'failed', cases: [] }) }));
  check('base: a base failure on OTHER test cases (or none) is not evidence → bisect', vC.verdict === 'bisect' && vC.baseRed.length === 0, JSON.stringify(vC));
  // One shared case is not enough: the failing case SETS must be equal.
  {
    const twoCases = (file, names) => ({ name: path.join(repo, file), status: 'failed', startTime: 100, endTime: 350, assertionResults: names.map((n) => ({ fullName: n, status: 'failed', failureMessages: ['x'] })) });
    const saved = fs.readFileSync(path.join(two, 'results.json'), 'utf8');
    try {
      // The base's date bomb fails case X; a PR breaks case Y in the same file.
      fs.writeFileSync(path.join(two, 'results.json'), JSON.stringify({ testResults: [twoCases('test/a.test.ts', ['X', 'Y'])] }));
      const vDB = red.verdict(pk({ solo: { results: { 'test/a.test.ts': { result: 'failed', ms: 40 } }, cap: null }, machine: quiet, baseRun: atBase({ result: 'failed', cases: ['X'] }, null) }));
      check('base: date bomb fails X at the base, the train also fails Y in the same file → bisect, not base-red', vDB.verdict === 'bisect' && vDB.baseRed.length === 0, JSON.stringify(vDB));
      // A broken base worktree fails every case; the train fails only X.
      fs.writeFileSync(path.join(two, 'results.json'), JSON.stringify({ testResults: [twoCases('test/a.test.ts', ['X'])] }));
      const vWT = red.verdict(pk({ solo: { results: { 'test/a.test.ts': { result: 'failed', ms: 40 } }, cap: null }, machine: quiet, baseRun: atBase({ result: 'failed', cases: ['X', 'Y', 'Z'] }, null) }));
      check('base: a broken base worktree fails every case, the train fails one of them → bisect, not base-red', vWT.verdict === 'bisect' && vWT.baseRed.length === 0, JSON.stringify(vWT));
    } finally { fs.writeFileSync(path.join(two, 'results.json'), saved); }
  }
  const vT = red.verdict(pk({ ...real, baseRun: atBase({ result: 'timeout' }, { result: 'timeout' }) }));
  check('base: a base re-run that timed out is not evidence → bisect', vT.verdict === 'bisect' && vT.baseRed.length === 0);
  const vLB = red.verdict(pk({ solo: solo('passed', 'passed'), machine: busy, baseRun: atBase(both, both) }));
  check('base: a file that passes alone here is never base-red, whatever the base did', vLB.verdict === 'do-not-bisect:load' && vLB.baseRed.length === 0, JSON.stringify(vLB));
  const jb = JSON.parse(cli(BR.id, '--json'));
  check('CLI: red verdict <id> --json carries do-not-bisect:base and baseRed, with the old fields intact', jb.verdict === 'do-not-bisect:base' && jb.red === true && jb.baseRed.length === 2 && Array.isArray(jb.siblings) && jb.classes.real === 2 && typeof jb.escalate === 'boolean', JSON.stringify(jb));
  check('BISECT lists do-not-bisect:base', red.BISECT.includes('do-not-bisect:base'));
  // Siblings: the base rule comes first, and the sibling rule still sees base-red files.
  const hl = inTrain('T3', '1,2', { ...real, baseRun: atBase(both, null) });
  const hr = inTrain('T3', '3,4', { ...real, baseRun: atBase(both, null) });
  check('base: sibling halves red on a base-red file plus the SAME other file → do-not-bisect:environment', red.verdict(hr, [hl]).verdict === 'do-not-bisect:environment', JSON.stringify(red.verdict(hr, [hl])));
  const hb = inTrain('T3', '5,6', { ...real, baseRun: atBase(both, both) });
  const hc = inTrain('T3', '7,8', { ...real, baseRun: atBase(both, both) });
  check('base: sibling halves red ONLY where the base is → do-not-bisect:base, not environment', red.verdict(hc, [hb]).verdict === 'do-not-bisect:base');
}

// MCP: read tools always; the write tool only with --allow-write.
async function mcpTools(args) {
  const m = spawn(process.execPath, [CLI, 'mcp', ...args], { env: { ...process.env, TRACEGATE_BROKER_DIR: path.join(tmp, 'b'), TRACEGATE_BROKER_SOCKET: path.join(tmp, 's.sock') }, stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = ''; const answers = [];
  m.stdout.on('data', (x) => { buf += x; let i; while ((i = buf.indexOf('\n')) >= 0) { answers.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const rpc = (id, method, params) => m.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  rpc(2, 'tools/list', {}); rpc(3, 'tools/call', { name: 'read_red', arguments: { id: p.id } });
  for (let i = 0; i < 50 && answers.length < 3; i++) await new Promise((r) => setTimeout(r, 100));
  m.stdin.end(); m.kill();
  return { names: answers.find((a) => a.id === 2)?.result?.tools?.map((t) => t.name) ?? [], read: answers.find((a) => a.id === 3) };
}
const ro = await mcpTools([]); const rw = await mcpTools(['--allow-write']);
check('MCP: red_runs and read_red are read tools; annotate_red is not listed without --allow-write', ro.names.includes('red_runs') && ro.names.includes('read_red') && !ro.names.includes('annotate_red'), JSON.stringify(ro.names));
check('MCP: annotate_red is listed with --allow-write', rw.names.includes('annotate_red'));
check('MCP: read_red returns the packet', JSON.parse(ro.read?.result?.content?.[0]?.text ?? '{}').id === p.id);
check('MCP: red_verdict is a read tool', ro.names.includes('red_verdict'));

// ── the sabotage runner refuses a flaky witness (field note 9; test/sabotage.mjs) ──
// A tiny fake package: src/limit.mjs holds the rule, test/fake.mjs its checks. The runner
// copies it, runs the unsabotaged copy N times and each sabotaged copy N times.
{
  const { spawnSync } = await import('node:child_process');
  const fake = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(path.join(fake, 'src'), { recursive: true }); fs.mkdirSync(path.join(fake, 'test'));
  fs.writeFileSync(path.join(fake, 'src', 'limit.mjs'), 'export const LIMIT = 5;\nexport const FLAKY = 5;\nexport const HEAD_RED = 5;\nexport const INERT = 5;\n');
  // The flaky check counts its own runs in its copy: under sabotage it is red on runs 1 and 2 of 3.
  fs.writeFileSync(path.join(fake, 'test', 'fake.mjs'), `import fs from 'node:fs';
import { LIMIT, FLAKY, HEAD_RED } from '../src/limit.mjs';
const n = new URL('./count', import.meta.url); const c = (fs.existsSync(n) ? Number(fs.readFileSync(n, 'utf8')) : 0) + 1; fs.writeFileSync(n, String(c));
let bad = 0; const check = (name, ok) => { if (!ok) bad++; console.log(\`  \${ok ? '✓' : '✗'} \${name}\`); };
check('the limit is five', LIMIT === 5);
check('the flaky limit is five', FLAKY === 5 || c % 3 === 0);
check('the head-red limit holds', HEAD_RED === 5 && false);
check('an unrelated check', true);
process.exit(bad ? 1 : 0);
`);
  const rules = [
    ['steady', 'src/limit.mjs', 'export const LIMIT = 5;', 'export const LIMIT = 6;', 'the limit is five', 'fake.mjs'],
    ['flaky', 'src/limit.mjs', 'export const FLAKY = 5;', 'export const FLAKY = 6;', 'the flaky limit is five', 'fake.mjs'],
    ['head-red', 'src/limit.mjs', 'export const HEAD_RED = 5;', 'export const HEAD_RED = 6;', 'the head-red limit holds', 'fake.mjs'],
    ['inert', 'src/limit.mjs', 'export const INERT = 5;', 'export const INERT = 6;', 'an unrelated check', 'fake.mjs']];
  fs.writeFileSync(path.join(tmp, 'rules.json'), JSON.stringify(rules));
  const sab = (args) => spawnSync(process.execPath, [path.join(PKG, 'test', 'sabotage.mjs'), ...args], { encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, TRACEGATE_SABOTAGE_PKG: fake, TRACEGATE_SABOTAGE_RULES: path.join(tmp, 'rules.json'), TRACEGATE_SABOTAGE_REPEAT: '' } });
  const steady = sab(['steady']);
  check('sabotage: a rule red in every sabotaged run and green in every run at head is witnessed (exit 0)', steady.status === 0 && /✓ steady .*green 3\/3 at head, red 3\/3 under sabotage/.test(steady.stdout), steady.stdout);
  const flaky = sab(['flaky']);
  check('sabotage: a rule red in only 2 of 3 sabotaged runs is refused, in the agreed words (exit 3)', flaky.status === 3 && flaky.stdout.includes('flaky, not a witness: flaky was green 3/3 at head and red 2/3 under sabotage'), flaky.stdout);
  check('sabotage: a refused witness shows the clock second each run started', /under sabotage: +\d\d:\d\d:\d\d red, \d\d:\d\d:\d\d red, \d\d:\d\d:\d\d GREEN/.test(flaky.stdout), flaky.stdout);
  const headRed = sab(['head-red']);
  check('sabotage: a rule whose check is already red at head is refused, not counted (exit 3)', headRed.status === 3 && headRed.stdout.includes('flaky, not a witness: head-red was green 0/3 at head and red 3/3 under sabotage'), headRed.stdout);
  const inert = sab(['inert']);
  check('sabotage: a rule never red under sabotage is NOT witnessed (exit 1), kept apart from flaky', inert.status === 1 && /✗ inert +NOT witnessed/.test(inert.stdout), inert.stdout);
  const both = sab(['inert', 'flaky']);
  check('sabotage: NOT witnessed (exit 1) wins over flaky (exit 3) in one run', both.status === 1 && /1 of 2 rules NOT witnessed, 1 flaky/.test(both.stdout), both.stdout);
  const two = sab(['steady', '--repeat', '2']);
  const one = sab(['steady', '--repeat=1']);
  check('sabotage: --repeat sets the count, and fewer than 2 is refused (exit 2)', two.status === 0 && /green 2\/2 at head, red 2\/2/.test(two.stdout) && one.status === 2, two.stdout + one.stdout);
  const shards = ['1/2', '2/2'].map((x) => sab(['--shard', x, '--repeat', '2']).stdout);
  check('sabotage: --shard keeps every rule of one test file in one shard', /shard 1\/2: 4 rule\(s\) in 1 test file/.test(shards[0]) && /shard 2\/2: 0 rule\(s\)/.test(shards[1]), shards.join('|'));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n== red reader tests: ${fail} FAILED, ${pass} passed ==` : `\n== red reader tests: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
