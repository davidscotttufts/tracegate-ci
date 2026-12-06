// `tracegate run --lane <l> [--mode m] [--run <dir>] -- <vitest args>`
//
// One recorded run of a lane under Tracegate (the lane's runner: src/runners/):
//   1. mode     off → plain vitest, nothing recorded
//   2. select   which files must run (a failure here runs the whole lane and records nothing)
//   3. vitest   with the recorder on, the selection (under enforce) and a JSON reporter
//   4. report   prediction vs reality; misses logged, failing files' footprints dropped
//   5. recheck  each failing file re-run ONCE, alone, at the same tree (bounded by
//               red.recheck; every MISS always). A MISS that passes is triaged `flake`;
//               every file gets a class in the red packet (red.mjs). In a train that
//               names its base (TRACEGATE_TRAIN_BASE), each file that failed alone
//               is re-run alone at the base too, within what is left of the budget
//               (recheckAtBase below), so the verdict can see a red base
//   6. ingest   footprints of green files, only if HEAD did not move during the run
//   7. full     a whole-lane run is recorded as a complete full run when it is green,
//               or red only on files that each passed alone on a quiet machine
//               (red.mjs fullRunCounts); any other red one is logged in fullred-
// After report, the silence guard (silence.mjs) checks the change for skipped,
// focused or deleted tests; under silence.mode `enforce` an unallowed one makes
// the run red. Beside those: the Conductor's fail-first order is written (and handed to
// vitest under conductor.mode `order`) and scored on a red run; a lockfile run
// leaves a dependency packet for the oracle (Phases 2 and 3, both shadow).
// The exit code is vitest's. Nothing here can turn a red run green.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rank, recentFailures, scoreOrder } from './conductor.mjs';
import { ctx, git, lane, lockfileOf } from './config.mjs';
import { lockDiff, writeDepsPacket } from './deps.mjs';
import { effectiveMode, fullDone, fullRed, head, ingest, loadResults, report, savings, savingsLine, select, triage } from './predictor.mjs';
import { autoPrune } from './prune.mjs';
import { snapshotSync } from './broker/sampler.mjs';
import { failuresOf, fullRunCounts, recheckAlone, verdict, writePacket } from './red.mjs';
import { runnerOf } from './runners/index.mjs';
import * as vitestAdapter from './runners/vitest.mjs';
import { TIMED_OUT } from './runners/vitest.mjs';
import { guard } from './silence.mjs';
import { recordGreen } from './attest.mjs';

export const vitestBin = vitestAdapter.bin;

function vitest(ln, args, env, opts) {
  const r = runnerOf(ln);
  // Under a broker lease (`tracegate lease -- tracegate run …`), size the runner to the grant.
  const tokens = Number(process.env.TRACEGATE_TOKENS);
  const workers = Number.isInteger(tokens) && tokens > 0 && !r.hasWorkersArg(args) ? [r.workersArg(tokens)] : [];
  return r.spawn(ln, [...workers, ...args], env, opts);
}

/**
 * Re-run `files` (each failed alone at HEAD) alone at the train's base, in a
 * throwaway detached worktree, under the same red.recheck caps: at most maxFiles,
 * timeoutS each, and only what is left of budgetS. Returns the packet's `baseRun`:
 * { ref, results: { file: { result, ms, cases } }, cap, skipped }. `skipped` says
 * why nothing ran; the verdict then has no base evidence and stays as it was.
 */
export function recheckAtBase({ ln, base, head: H, files, rcfg, budgetLeftS }) {
  const c = ctx();
  const skip = (ref, why) => ({ ref, results: {}, cap: null, skipped: why });
  let ref; try { ref = git('rev-parse', '--verify', `${base}^{commit}`).trim(); } catch { return skip(null, `base ${base} is not a commit here`); }
  if (!files.length) return skip(ref, 'no file failed alone at this tree');
  try { if (git('rev-parse', `${ref}^{tree}`).trim() === git('rev-parse', `${H}^{tree}`).trim()) return skip(ref, 'the base has the same tree as this run'); } catch { /* compared below */ }
  try { git('merge-base', '--is-ancestor', ref, H); } catch { return skip(ref, 'the base is not an ancestor of this run'); }
  // The worktree borrows this checkout's node_modules, so a base whose lockfile
  // differs would run on the train's dependencies, not its own: no evidence.
  const lf = lockfileOf(ln);
  if (lf) { try { if (git('diff', '--name-only', ref, H, '--', lf).trim()) return skip(ref, `${lf} differs between the base and this run`); } catch { return skip(ref, `could not compare ${lf}`); } }
  if (budgetLeftS <= 0) return skip(ref, `the ${rcfg.budgetS} s re-check budget was spent at this tree`);
  const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tracegate-base-${ln.name}-`)));
  const g = (...a) => spawnSync('git', ['-C', c.root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const add = g('worktree', 'add', '--detach', '--quiet', wt, ref);
    if (add.status !== 0) return skip(ref, `worktree add failed: ${add.stderr.trim()}`);
    for (const d of [...new Set(['.', ln.dir || '.'])]) {
      const from = path.join(c.root, d, 'node_modules'); const to = path.join(wt, d, 'node_modules');
      if (fs.existsSync(from) && fs.existsSync(path.dirname(to)) && !fs.existsSync(to)) fs.symlinkSync(from, to);
    }
    const r = recheckAlone({
      files, maxFiles: rcfg.maxFiles, timeoutS: rcfg.timeoutS, budgetS: budgetLeftS,
      exec: (f, timeoutMs) => {
        console.log(`tracegate (${ln.name}): re-running ${f} alone at the train's base ${ref.slice(0, 12)} …`);
        const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-base-run-'));
        try {
          const t0 = Date.now();
          const rc = vitest(ln, [...runnerOf(ln).resultsArgs(out), ...runnerOf(ln).filesArgs([path.join(wt, f)])], { TRACEGATE_RECORD: '' }, { timeoutMs, root: wt });
          let cases = [];
          try { cases = failuresOf(JSON.parse(fs.readFileSync(path.join(out, 'results.json'), 'utf8')), wt).filter((x) => x.file === f).flatMap((x) => x.cases); } catch { /* no report: no cases */ }
          return { rc, ms: Date.now() - t0, timedOut: rc === TIMED_OUT, cases };
        } finally { fs.rmSync(out, { recursive: true, force: true }); }
      },
    });
    return { ref, results: r.results, cap: r.cap, skipped: null };
  } finally {
    g('worktree', 'remove', '--force', wt);
    fs.rmSync(wt, { recursive: true, force: true });
    g('worktree', 'prune');
  }
}

export function runLane(o, userArgs) {
  const ln = lane(o.lane);
  if (process.env.TRACEGATE_CONTENDED === '1') console.log(`\x1b[33mtracegate (${ln.name}): running CONTENDED — the broker started this past its starvation limit on a busy machine. A red here is not evidence until it reproduces on a quiet one.\x1b[0m`);
  const c = ctx();
  const mode = o.mode && o.mode !== true ? o.mode : effectiveMode(ln.name);
  if (mode === 'off') return vitest(ln, userArgs, { TRACEGATE_RECORD: '' });
  const headAtStart = head();
  // Uncommitted changes to tracked files: this run tests a tree no commit names.
  const dirtyAtStart = git('status', '--porcelain', '--untracked-files=no').trim() !== '';
  const run = o.run && o.run !== true ? path.resolve(o.run) : fs.mkdtempSync(path.join(os.tmpdir(), `tracegate-${ln.name}-`));
  let sel;
  try {
    sel = select({ lane: ln.name, run, mode, ...(o.audit !== undefined ? { audit: o.audit } : {}), ...(typeof o['boot-digest'] === 'string' ? { 'boot-digest': o['boot-digest'] } : {}) });
  } catch (e) {
    console.log(`\x1b[33mtracegate: selection failed (${e.message}) — running the whole ${ln.name} lane, recording nothing.\x1b[0m`);
    return vitest(ln, userArgs, { TRACEGATE_RECORD: '' });
  }
  const recEnv = { TRACEGATE_RECORD: run, TRACEGATE_ROOT: c.root, TRACEGATE_LANE: ln.name };
  const reporters = runnerOf(ln).recordArgs(run);
  // Phase 2: the fail-first order of what will run. It never changes the set.
  const cmode = c.conductor.mode;
  let order = null;
  if (cmode !== 'off') {
    try {
      const pred = JSON.parse(fs.readFileSync(path.join(run, 'predict.json'), 'utf8'));
      order = rank(pred.decisions, sel.selected, recentFailures());
      fs.writeFileSync(path.join(run, 'order.txt'), order.map((f) => path.join(c.root, f)).join('\n') + '\n');
      if (cmode === 'order') recEnv.TRACEGATE_ORDER = path.join(run, 'order.txt');
    } catch (e) { console.log(`tracegate (${ln.name}): no fail-first order (${e.message}); vitest's own order is used.`); order = null; }
  }
  let rc = 0;
  if (mode === 'enforce' && sel.selected.length === 0) {
    console.log(`tracegate: every ${ln.name} verdict is reusable at this tree — no file needs to run.`);
  } else {
    const files = mode === 'enforce' ? sel.selected.map((f) => path.join(c.root, f)) : [];
    rc = vitest(ln, [...reporters, ...userArgs, ...runnerOf(ln).filesArgs(files)], recEnv);
  }
  const results = loadResults(run, ln);
  const rawDir = path.join(run, 'raw');
  if (results.size && !(fs.existsSync(rawDir) && fs.readdirSync(rawDir).length)) {
    console.log(`\x1b[33mtracegate: ${runnerOf(ln).name} ran but the recorder wrote nothing — ${runnerOf(ln).setupHint}.\x1b[0m`);
  }
  const rep = report({ lane: ln.name, run });
  // The machine as the run failed, before any re-run adds load of its own.
  let machine = null;
  if (rc !== 0) { try { machine = snapshotSync(); } catch { /* the packet takes its own */ } }
  // Solo re-checks: each failing file once, alone, at the same tree. A footprint
  // hole is a deterministic function of the tree, so it fails again alone and
  // stays a MISS; a MISS that passes alone is triaged a flake (as before). For every
  // file the result becomes a class in the red packet. The run stays red either
  // way: the file did fail here.
  const failing = [...results].filter(([, r]) => r.status === 'failed').map(([f]) => f);
  const missList = rep?.misses ?? [];
  // The start-up split's would-be misses get the same solo re-run, and are triaged by
  // it, so a load flake does not count against the split until a person says so.
  const startupOnly = (rep?.startupMisses ?? []).filter((f) => !missList.includes(f));
  const rcfg = c.red.recheck;
  const H12 = (rep?.head ?? headAtStart).slice(0, 12);
  const soloT0 = Date.now();
  const solo = recheckAlone({
    files: [...new Set([...missList, ...startupOnly, ...(rcfg.mode === 'off' ? [] : failing)])], misses: [...missList, ...startupOnly],
    maxFiles: rcfg.maxFiles, timeoutS: rcfg.timeoutS, budgetS: rcfg.budgetS,
    exec: (f, timeoutMs) => {
      console.log(`tracegate (${ln.name}): re-running ${missList.includes(f) ? 'the MISS ' : startupOnly.includes(f) ? "the start-up split's would-be MISS " : ''}${f} alone at ${H12} …`);
      const t0 = Date.now();
      const again = vitest(ln, runnerOf(ln).filesArgs([path.join(c.root, f)]), { TRACEGATE_RECORD: '' }, { timeoutMs });
      return { rc: again, ms: Date.now() - t0, timedOut: again === TIMED_OUT };
    },
  });
  if (solo.cap.capHit) console.log(`tracegate (${ln.name}): ${solo.cap.skipped.length} failing file(s) not re-run alone (${solo.cap.why.join('; ')}); they are classed \`unchecked\`.`);
  // The train's base: is it red on the files that fail alone here? Only those can
  // be base-red (red.mjs baseRedOf), and only what is left of the budget is spent.
  let baseRun = null;
  const trainBase = process.env.TRACEGATE_TRAIN_BASE;
  if (rc !== 0 && trainBase && rcfg.mode !== 'off' && process.env.TRACEGATE_RED !== 'off') {
    const real = failing.filter((f) => solo.results[f]?.result === 'failed');
    try {
      baseRun = recheckAtBase({ ln, base: trainBase, head: rep?.head ?? headAtStart, files: real, rcfg, budgetLeftS: rcfg.budgetS - (Date.now() - soloT0) / 1000 });
      if (baseRun.skipped) console.log(`tracegate (${ln.name}): not re-checked at the train's base (${baseRun.skipped}).`);
    } catch (e) { baseRun = { ref: null, results: {}, cap: null, skipped: `base re-check failed: ${e.message}` }; console.log(`tracegate (${ln.name}): ${baseRun.skipped}.`); }
  }
  const rechecks = {};
  for (const m of missList) {
    rechecks[m] = solo.results[m]?.result ?? 'failed';
    if (rechecks[m] === 'timeout') {
      console.log(`\x1b[31mtracegate (${ln.name}): the MISS ${m} timed out alone after ${rcfg.timeoutS} s. Not triaged; the lane stays suspended.\x1b[0m`);
    } else if (rechecks[m] === 'passed') {
      triage({ lane: ln.name, file: m, head: rep.head.slice(0, 12), verdict: 'flake' });
      console.log(`tracegate (${ln.name}): ${m} PASSED alone, so it is recorded as a flake and does not suspend the lane. Read its failure before believing that: a wrong argument whose assertion depends on timing can pass alone too. The run is still red.`);
    } else {
      console.log(`\x1b[31mtracegate (${ln.name}): ${m} FAILS alone at this tree too — a real MISS (a footprint hole). The lane stays suspended.\x1b[0m`);
    }
  }
  for (const m of startupOnly) {
    const r = solo.results[m]?.result ?? 'failed';
    if (r === 'passed') triage({ lane: ln.name, file: m, head: rep.head.slice(0, 12), verdict: 'flake' });
    else if (r === 'failed') triage({ lane: ln.name, file: m, head: rep.head.slice(0, 12), verdict: 'hole' });
    console.log(`tracegate (${ln.name}): the start-up split's would-be miss ${m} ${r === 'passed' ? 'PASSED alone: a flake, it does not count against the split' : r === 'timeout' ? 'timed out alone: not triaged, so it suspends the split' : 'FAILS alone: a hole in the split, which is suspended'}.`);
  }
  if (rc !== 0 && order) {
    const failed = new Set([...results].filter(([, r]) => r.status === 'failed').map(([f]) => f));
    const sc = scoreOrder({ lane: ln.name, head: rep?.head ?? headAtStart, order, failed, mode: cmode });
    if (sc) console.log(`tracegate (${ln.name}): fail-first (${cmode}) put the first failure at ${sc.rank} of ${sc.files}; a random order would average ${sc.randomExpected}.`);
  }
  // Phase 3 oracle (shadow): a run whose lockfile differs from its first parent's
  // leaves a dependency packet. Nothing reads predictions back.
  if (process.env.TRACEGATE_DEPS_PACKET !== 'off') {
    try {
      const lf = lockfileOf(ln);
      const H = rep?.head ?? headAtStart;
      const baseRef = o.base && o.base !== true ? o.base : `${H}^`;
      const show = (ref) => { try { return git('show', `${ref}:${lf}`); } catch { return null; } };
      const d = lf ? lockDiff(show(baseRef), show(H)) : null;
      if (d && d.changed.size) {
        const key = (k) => (path.posix.dirname(lf) === '.' ? k : `${path.posix.dirname(lf)}/${k}`);
        let runner = []; try { runner = JSON.parse(fs.readFileSync(path.join(run, 'runner-pkgs.json'), 'utf8')) ?? []; } catch { /* none */ }
        const failed = [...results].filter(([, r]) => r.status === 'failed').map(([f]) => f);
        const diff = { changed: new Set([...d.changed].map(key)), native: d.native.map(key), versions: Object.fromEntries(Object.entries(d.versions).map(([k, v]) => [key(k), v])) };
        const p = writeDepsPacket({ lane: ln.name, head: H, lockfile: lf, diff, runner, files: sel.files, failed });
        console.log(`tracegate (${ln.name}): dependency packet ${p.id} (${p.packages.length} changed package(s)) — an agent can predict which tests it affects with the MCP tool annotate_deps; it is scored, never used.`);
      }
    } catch (e) { console.log(`tracegate (${ln.name}): no dependency packet (${e.message}).`); }
  }
  // Silence guard: skips, .only, deleted tests. Shadow logs them; enforce makes the run red.
  let silenced = null;
  try { silenced = guard({ lane: ln.name, head: rep?.head ?? headAtStart, base: o.base }); }
  catch (e) { console.log(`tracegate (${ln.name}): silence guard skipped (${e.message}).`); }
  if (silenced?.red && rc === 0) rc = 1;
  // Red Reader (Phase 1): a red run leaves a packet for an agent to read. It
  // only records; the one thing an opinion can do is escalate a MISS (Phase 1b).
  // TRACEGATE_RED=off skips it.
  let packet = null;
  if (rc !== 0 && process.env.TRACEGATE_RED !== 'off') {
    try {
      const p = packet = writePacket({ lane: ln.name, run, base: o.base, rechecks, solo, baseRun, machine, silenced: silenced?.findings?.length ? silenced.findings : null });
      console.log(`tracegate (${ln.name}): red packet ${p.id} — an agent can read it with \`tracegate red show ${p.id}\` or the MCP tool read_red.`);
      const v = verdict(p, []);
      console.log(`tracegate (${ln.name}): ${Object.entries(v.classes).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ') || 'no failing file'}${p.contention.contended ? ` (contended: ${p.contention.why.join('; ')})` : ''}${v.baseRed.length ? `; ${v.baseRed.length} also red at the train's base` : ''}. Bisect verdict: \`tracegate red verdict ${p.id}\`.`);
    }
    catch (e) { console.log(`tracegate (${ln.name}): could not write the red packet (${e.message}); the run is red either way.`); }
  }
  const ing = ingest({ lane: ln.name, run, 'expect-head': headAtStart });
  // Keep the cache bounded: at most once every few hours, within a few seconds, never red.
  autoPrune({ quiet: true });
  // Only a run of exactly HEAD's tree is evidence about HEAD: clean when it
  // started and when it ended (ingest's own check), and HEAD unmoved.
  const exact = !dirtyAtStart && !ing?.refused && head() === headAtStart;
  // A complete full run: the whole lane ran (shadow), every listed file reported,
  // and every one passed, or each one that failed passed alone on a quiet machine
  // (its footprints were dropped above, so it runs in every later gate). Any other
  // red whole-lane run is logged as red, so a lane stuck in full runs says why.
  if (mode === 'shadow' && sel.files > 0) {
    const pred = JSON.parse(fs.readFileSync(path.join(run, 'predict.json'), 'utf8'));
    const listed = Object.keys(pred.decisions);
    const failed = listed.filter((f) => results.get(f)?.status === 'failed');
    const all = listed.every((f) => results.get(f)?.status === 'passed');
    const reported = listed.every((f) => ['passed', 'failed'].includes(results.get(f)?.status));
    if (rc === 0 && all && exact) fullDone({ lane: ln.name });
    else if (rc === 0 && all) console.log(`tracegate (${ln.name}): not recorded as a full run — the tree was not exactly HEAD's (uncommitted changes, or HEAD moved).`);
    else if (rc !== 0 && exact) {
      const v = silenced?.red ? { ok: false, why: 'the silence guard made it red', files: failed }
        : !reported ? { ok: false, why: `${listed.filter((f) => !['passed', 'failed'].includes(results.get(f)?.status)).length} file(s) reported no result`, files: failed }
          : !packet ? { ok: false, why: 'no red packet (TRACEGATE_RED=off or it could not be written), so no file was shown to pass alone', files: failed }
            : fullRunCounts(packet);
      const same = v.ok && v.files.length === failed.length && v.files.every((f) => failed.includes(f));
      if (same) fullDone({ lane: ln.name, flaky: v.files });
      else fullRed({ lane: ln.name, failing: failed, why: v.ok ? 'the red packet and the results name different failing files' : v.why });
    }
  }
  // Day-one value: what reuse would have saved so far, while still in shadow.
  if (mode === 'shadow') { try { console.log(savingsLine(savings({ lane: ln.name })[0])); } catch { /* evidence only */ } }
  // A green run at an unmoved tree is evidence `tracegate attest` can sign (attest.mjs).
  if (rc === 0 && rep && exact) {
    try { recordGreen({ lane: ln.name, mode, head: rep.head, rep }); } catch { /* evidence only */ }
  }
  if (!o.run) fs.rmSync(run, { recursive: true, force: true });
  return rc;
}
