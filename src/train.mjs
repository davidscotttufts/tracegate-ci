// `tracegate train add | drop | status | run` — a local merge train.
//
// A PR is a ref, pinned to its commit when it is added. `train run` lands the
// queue onto a target branch (default main) and nothing else:
//   1. advice    the Conductor's `train` advice (logged, scored later) says which
//                PRs go ALONE; the rest form one batch, in queue order
//   2. build     each batch is a real merge commit (--no-ff, one per PR) on the
//                target's CURRENT commit, in a throwaway worktree. A PR that does
//                not merge cleanly is rejected as a conflict.
//   3. gate      the gate command runs IN that worktree, under a broker lease of
//                class `train`. Default: `tracegate run`, so selection and verdict
//                reuse apply, and re-gating half a batch costs only what the split
//                changed.
//   4. land      green: the target moves to the gated commit by compare-and-swap
//                on its old value. A target that moved since the batch was built
//                invalidates the train: nothing lands. A branch checked out in a
//                worktree is fast-forwarded there, and only when it is clean.
//   5. bisect    red: first ask the red packets (red.mjs `gateVerdict`) whether a
//                culprit can be isolated at all. `do-not-bisect:load` (every failing
//                file passes alone, under contention), `do-not-bisect:environment`
//                (two sibling halves red on the same files) or `do-not-bisect:base`
//                at the first gate (every failing file fails alone on the train's
//                base too; the gate gets TRACEGATE_TRAIN_BASE) STOPS the train:
//                nothing more lands or is rejected, the queue is kept.
//                `do-not-bisect:base` on a HALF means that half fails only where
//                the base does: no culprit in it, so it is neither bisected nor
//                rejected nor landed (its PRs stay queued, and a `held` event is
//                logged per PR with the base-red files as its note). The hold is
//                BOUNDED: a PR held `--max-holds` (default 3) trains in a row for
//                the same base-red files falls through to bisection, so a half
//                wrongly read as base-red cannot sit in the queue forever; at
//                worst it is rejected alone, with the hold count in the reason.
//                `--max-holds 0` never falls through. Otherwise split the
//                batch in halves and gate BOTH (the second on top of whatever the
//                first landed) before going deeper, so the sibling rule can fire
//                early. A single red PR is rejected. At most 2n − 1 gates.
//                `--no-verdict` bisects regardless.
//   6. outcome   which PRs were red goes to `conductor outcome`, so
//                `conductor score` measures what the advice saved.
// INVARIANTS (test/train.mjs): a red PR never lands; the target only ever points
// at a commit whose exact tree was gated green; a moved target lands nothing; a
// verdict can stop a train, never land anything.
// Pushing is opt-in (`--push`), never the default.
//
// Remote-first (`--remote-gate`, or "remote": {"train": true}): each gate first runs
// `tracegate remote run` on the batch's merge commit (docs/remote-gate.md). Green
// counts only when its acceptance names that exact commit and tree; red is final
// for the batch (no local second chance); a fallback (host unreachable within the
// reach bound, busy, refused, timed out, evidence refused, …) gates locally, as if
// the remote gate did not exist. The remote gate never lands anything by itself.
//
// The queue is `trainq-<host>.tsv`, append-only: add, drop, landed, rejected,
// held (a held PR stays queued).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claim as busClaim, release as busRelease, warnings as busWarnings } from './bus.mjs';
import { trainAdvice, trainOutcome } from './conductor.mjs';
import { ctx, git, lane } from './config.mjs';
import { appendTsv, ledgerDir, readTsv } from './ledger.mjs';
import { gateVerdict } from './red.mjs';

export const TRAINQ_HEADER = ['at', 'pr', 'ref', 'sha', 'target', 'event', 'note'];
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
const now = () => new Date().toISOString();
const ID = /^[A-Za-z0-9._#/-]{1,100}$/;

/** The queue: every PR whose latest event is `add`, in the order it was added. */
export function queue(target = null) {
  const last = new Map();
  for (const r of readTsv('trainq-').sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) {
    // `held` is a note, not a state: a held PR stays queued.
    if (r.event === 'add') last.set(r.pr, r); else if (r.event !== 'held' && last.has(r.pr)) last.set(r.pr, { ...last.get(r.pr), event: r.event, note: r.note });
  }
  return [...last.values()].filter((r) => r.event === 'add' && (!target || r.target === target));
}
export function history(n = 20) { return readTsv('trainq-').slice(-n); }

/** How many trains in a row held `pr` for `note` since it was last added. */
export function holdStreak(pr, note) {
  const rows = readTsv('trainq-').filter((r) => r.pr === pr).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  let n = 0;
  for (let i = rows.length - 1; i >= 0 && rows[i].event === 'held' && rows[i].note === note; i--) n++;
  return n;
}
export const DEFAULT_MAX_HOLDS = 3;

// ── size at enqueue (field note 10, 2027-01-01) ────────────────────────────────
// A 180-file PR went past a review packet's 1 MB limit and a 385-file one was too big for GitHub
// to return a diff; both waited in the queue before anyone found out. `train add` measures the PR
// against its target and warns, or refuses, at once, with the split it needs.
//   "train": { "maxFiles": 150, "maxDiffBytes": 1000000, "oversize": "warn" | "refuse" | "off" }
export const SIZE_DEFAULTS = { maxFiles: 150, maxDiffBytes: 1_000_000, oversize: 'warn' };
export function sizeLimits(cfg = null) {
  const t = cfg ?? {};
  const pos = (v, d) => (Number.isInteger(v) && v > 0 ? v : d);
  const oversize = ['warn', 'refuse', 'off'].includes(t.oversize) ? t.oversize : SIZE_DEFAULTS.oversize;
  return { maxFiles: pos(t.maxFiles, SIZE_DEFAULTS.maxFiles), maxDiffBytes: pos(t.maxDiffBytes, SIZE_DEFAULTS.maxDiffBytes), oversize };
}

/** Where a change could be split: changed files grouped by their first `depth` path parts, the
 *  biggest groups first. Pure, so it is tested. */
export function splitBy(files, depth = 2, max = 6) {
  const groups = new Map();
  for (const f of files) { const parts = f.split('/'); const k = parts.length === 1 ? '.' : parts.slice(0, Math.min(depth, parts.length - 1)).join('/'); groups.set(k, (groups.get(k) ?? 0) + 1); }
  return [...groups.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([dir, n]) => ({ dir, files: n }));
}

/** The PR's size against its target: { files, bytes, over: [why…], split } or { error }. */
export function sizeCheck(sha, target, limits) {
  const root = ctx().root;
  const run = (args, max = 64 * 1024 * 1024) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: max });
  let base = null;
  for (const t of [target, `origin/${target}`]) { const m = run(['merge-base', t, sha]); if (m.status === 0 && m.stdout.trim()) { base = m.stdout.trim(); break; } }
  if (!base) return { error: `no merge base with ${target}` };
  const names = run(['diff', '--name-only', '--no-renames', `${base}..${sha}`]);
  if (names.status !== 0) return { error: (names.stderr || '').trim().split('\n').pop() };
  const files = names.stdout.split('\n').filter(Boolean);
  // Bytes of the patch a reviewer or a review packet would see. A diff bigger than the buffer is
  // over any sane limit: count it as the buffer size rather than failing.
  const cap = Math.max(limits.maxDiffBytes * 4, 8 * 1024 * 1024);
  const d = spawnSync('git', ['-C', root, 'diff', '--no-color', `${base}..${sha}`], { maxBuffer: cap });
  const bytes = d.error?.code === 'ENOBUFS' ? cap : (d.stdout?.length ?? 0);
  const over = [];
  if (files.length > limits.maxFiles) over.push(`${files.length} files (limit ${limits.maxFiles})`);
  if (bytes > limits.maxDiffBytes) over.push(`a ${Math.round(bytes / 1024)} KB diff${d.error?.code === 'ENOBUFS' ? ' or more' : ''} (limit ${Math.round(limits.maxDiffBytes / 1024)} KB)`);
  return { files: files.length, bytes, over, split: over.length ? splitBy(files) : [] };
}

export function add(o) {
  const [id, ref] = String(o.pr ?? '').split('=');
  if (!id || !ID.test(id)) throw new Error('train add: --pr <id>=<ref> (or --pr <branch>)');
  const r = ref || id;
  const sha = git('rev-parse', '--verify', `${r}^{commit}`).trim();
  const target = o.target && o.target !== true ? o.target : 'main';
  if (queue().some((q) => q.pr === id)) throw new Error(`train add: ${id} is already queued`);
  const limits = sizeLimits(ctx().train);
  let size = null; let note = '';
  if (limits.oversize !== 'off') {
    size = sizeCheck(sha, target, limits);
    if (size.over?.length) {
      const split = size.split.map((g) => `${g.dir} (${g.files})`).join(', ');
      const allow = o['allow-large'] && o['allow-large'] !== true ? String(o['allow-large']).replace(/[\t\n\r]/g, ' ').slice(0, 200) : null;
      if (limits.oversize === 'refuse' && !allow) {
        throw new Error(`train add: ${id} is too big to gate or review as one change: ${size.over.join(' and ')}. Split it, for example by ${split}; or queue it anyway with --allow-large "<why>"`);
      }
      note = `oversize: ${size.over.join(', ')}${allow ? `; allowed: ${allow}` : ''}`;
    }
  }
  appendTsv('trainq-', TRAINQ_HEADER, [now(), id, r, sha, target, 'add', note]);
  return { pr: id, ref: r, sha, target, size };
}

export function drop(o) {
  const id = String(o.pr ?? '');
  if (!queue().some((q) => q.pr === id)) throw new Error(`train drop: ${id} is not queued`);
  appendTsv('trainq-', TRAINQ_HEADER, [now(), id, '', '', '', 'drop', o.note && o.note !== true ? o.note : '']);
  return { dropped: id };
}

// Only one train runs per ledger at a time. A lock whose pid is gone is stale.
function lock() {
  const p = path.join(ledgerDir(), 'train.lock');
  fs.mkdirSync(ledgerDir(), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(p, String(process.pid), { flag: 'wx' }); return () => { try { fs.rmSync(p); } catch { /* gone */ } }; } catch {
      const pid = Number(fs.readFileSync(p, 'utf8'));
      let alive = false; try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
      if (alive) throw new Error(`train run: another train is running (pid ${pid})`);
      fs.rmSync(p, { force: true });
    }
  }
  throw new Error('train run: could not take the train lock');
}

/** Where `branch` is checked out, if anywhere. */
function checkedOutAt(branch) {
  let wt = null;
  for (const l of git('worktree', 'list', '--porcelain').split('\n')) {
    if (l.startsWith('worktree ')) wt = l.slice(9);
    else if (l === `branch refs/heads/${branch}`) return wt;
  }
  return null;
}

const sh = (args, opts) => spawnSync(args[0], args.slice(1), { encoding: 'utf8', ...opts });
const gitIn = (dir, ...a) => sh(['git', '-C', dir, ...a], { stdio: ['ignore', 'pipe', 'pipe'] });

// A fresh worktree has no node_modules; a local gate uses the repository's.
function linkNodeModules(dir) {
  const nm = path.join(ctx().root, 'node_modules');
  if (fs.existsSync(nm) && !fs.existsSync(path.join(dir, 'node_modules'))) fs.symlinkSync(nm, path.join(dir, 'node_modules'));
}

/** Build the merge of `prs` on `base` in a fresh worktree: { dir, head, merged, conflicts }.
 * With `remote`, node_modules is linked only if the gate falls back to local: the
 * remote snapshot refuses a tree with an untracked file, and a symlink is one. */
function build(base, prs, id, { remote = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tracegate-train-${id}-`));
  const r = gitIn(ctx().root, 'worktree', 'add', '--detach', '--quiet', dir, base);
  if (r.status !== 0) throw new Error(`train: worktree add failed: ${r.stderr.trim()}`);
  if (!remote) linkNodeModules(dir);
  const merged = [], conflicts = [];
  const id8 = ['-c', 'user.name=tracegate train', '-c', 'user.email=train@tracegate.invalid', '-c', 'commit.gpgsign=false'];
  for (const p of prs) {
    const m = gitIn(dir, ...id8, 'merge', '--no-ff', '--no-edit', '-m', `train: merge ${p.pr} (${p.ref})`, p.sha);
    if (m.status === 0) merged.push(p);
    else { gitIn(dir, 'merge', '--abort'); conflicts.push(p); }
  }
  return { dir, head: gitIn(dir, 'rev-parse', 'HEAD').stdout.trim(), merged, conflicts };
}
function remove(dir) {
  gitIn(ctx().root, 'worktree', 'remove', '--force', dir);
  fs.rmSync(dir, { recursive: true, force: true });
  gitIn(ctx().root, 'worktree', 'prune');
}

/** The remote-first attempt: 'green' | 'red' | 'fallback'. `head` is the batch's
 * merge commit, gated on the worker against `base` (the target's commit). */
export function remoteGate(dir, o, head, base, target, say = () => {}) {
  const env = { ...process.env, TRACEGATE_ROOT: ctx().root };
  const r = sh([process.execPath, CLI, 'remote', 'run', '--train', '--repo', dir, '--base', base, '--base-ref', `refs/heads/${target}`],
    { cwd: ctx().root, env, stdio: ['ignore', 'pipe', o.quiet ? 'ignore' : 'inherit'] });
  let out = {};
  try { out = JSON.parse(String(r.stdout).trim().split('\n').at(-1)); } catch { /* no outcome: fallback below */ }
  const where = `remote ${out.runner ?? 'worker'}${out.id ? ` (request ${String(out.id).slice(0, 12)})` : ''}`;
  if (r.status === 0 && out.verdict === 'green') {
    // The acceptance must name THIS commit and its exact tree, or it is not ours.
    const tree = gitIn(dir, 'rev-parse', `${head}^{tree}`).stdout.trim();
    if (out.accepted?.commit === head && out.accepted?.tree === tree) { say(`gate ran on: ${where} — GREEN`); return 'green'; }
    say(`remote acceptance does not match ${head.slice(0, 9)}; gating locally`); return 'fallback';
  }
  if (r.status === 1 && out.verdict === 'red') { say(`gate ran on: ${where} — RED${out.log ? ` (log: ${out.log})` : ''}`); return 'red'; }
  say(`remote fallback: ${out.reason ?? `exit ${r.status}`} — gating locally`);
  return 'fallback';
}

/** Run the gate in `dir`; true when it exits 0. */
function gate(dir, o, label, trainId, prs, base) {
  // The train id and the PRs let a red packet name its siblings (red.mjs verdict);
  // the base lets `tracegate run` re-check a red file there (run.mjs recheckAtBase).
  const env = { ...process.env, TRACEGATE_TRAIN: label, TRACEGATE_TRAIN_ID: trainId, TRACEGATE_TRAIN_PRS: prs.map((p) => p.pr).join(','), TRACEGATE_TRAIN_BASE: base };
  delete env.TRACEGATE_ROOT; // the gate works on the worktree, not the caller's checkout
  const cmd = o.gate && o.gate !== true ? ['sh', '-c', o.gate] : [process.execPath, CLI, 'run', ...(o.lane && o.lane !== true ? ['--lane', o.lane] : [])];
  const leased = o['no-lease'] || process.env.TRACEGATE_LEASE ? cmd
    : [process.execPath, CLI, 'lease', '--class', 'train', '--tokens', String(o.tokens ?? 2), '--label', `train ${label}`, '--quiet', '--', ...cmd];
  const r = sh(leased, { cwd: dir, env, stdio: o.quiet ? 'ignore' : 'inherit' });
  return r.status === 0;
}

/** Move `target` from `from` to `to` atomically, or explain why not. */
function land(target, from, to) {
  const wt = checkedOutAt(target);
  if (wt) {
    if (gitIn(wt, 'rev-parse', 'HEAD').stdout.trim() !== from) return 'the target moved';
    if (gitIn(wt, 'status', '--porcelain', '--untracked-files=no').stdout.trim()) return `${target} is checked out with local changes at ${wt}`;
    const r = gitIn(wt, 'merge', '--ff-only', '--quiet', to);
    return r.status === 0 ? null : `fast-forward failed: ${r.stderr.trim()}`;
  }
  const r = gitIn(ctx().root, 'update-ref', `refs/heads/${target}`, to, from);
  return r.status === 0 ? null : 'the target moved';
}

export function run(o = {}) {
  const target = o.target && o.target !== true ? o.target : 'main';
  const say = o.quiet ? () => {} : (m) => console.log(`tracegate train: ${m}`);
  const unlock = lock();
  const out = { target, landed: [], rejected: [], held: [], gates: 0, invalidated: null, stopped: null, advice: null };
  const trainId = `${ctx().host}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  let lease = null; let tip = null;
  try {
    const q = queue(target);
    if (!q.length) { say(`nothing queued for ${target}.`); return out; }
    tip = git('rev-parse', '--verify', `refs/heads/${target}^{commit}`).trim();
    // The release bus (src/bus.mjs), if one is configured: say what other machines are
    // running, and let them see this train. Advisory both ways; it never stops the train.
    for (const w of busWarnings()) say(w);
    const l = busClaim({ kind: 'train', target, lane: o.lane, prs: q.map((p) => p.pr) });
    if (l.ok || l.queued) lease = l.id; // a queued lease is released by id like any other
    // 1. advice: which PRs go alone. Advice only; an error here just means one batch.
    let alone = [];
    try {
      const ln = lane(o.lane);
      const a = trainAdvice({ lane: ln.name, base: tip, pr: q.map((p) => `${p.pr}=${p.sha}`) });
      out.advice = a.id; alone = a.alone;
      if (alone.length) say(`advice ${a.id}: ${alone.join(', ')} alone (reach ${alone.map((p) => a.reach[p]).join(', ')})`);
    } catch (e) { say(`no advice (${e.message}); one batch.`); }
    const remoteOn = !!(o['remote-gate'] || (ctx().remote?.train && process.env.TRACEGATE_REMOTE !== 'off'));
    if (remoteOn) say('gating remote-first (tracegate remote run); a fallback gates locally.');
    const batches = [...q.filter((p) => alone.includes(p.pr)).map((p) => [p]), q.filter((p) => !alone.includes(p.pr))].filter((b) => b.length);
    const reject = (p, why) => { appendTsv('trainq-', TRAINQ_HEADER, [now(), p.pr, p.ref, p.sha, target, 'rejected', why]); out.rejected.push({ pr: p.pr, why }); say(`${p.pr} rejected: ${why}`); };
    const halted = () => out.invalidated || out.stopped;
    // Heads of halves that were held too often and are bisected anyway (--max-holds).
    const forced = new Map();
    // Gate `prs` on top of `tip`; land on green. Returns the red gate ({ merged,
    // head }) or null (green, conflicts only, or the train stopped).
    const gateOnce = (prs) => {
      if (!prs.length || halted()) return null;
      const b = build(tip, prs, `${out.gates + 1}`, { remote: remoteOn });
      try {
        for (const p of b.conflicts) reject(p, 'merge conflict');
        if (!b.merged.length) return null;
        const label = `${target}+${b.merged.map((p) => p.pr).join('+')}`;
        out.gates++;
        say(`gate ${out.gates}: ${b.merged.map((p) => p.pr).join(', ')} on ${tip.slice(0, 9)}`);
        let verdict = remoteOn ? remoteGate(b.dir, o, b.head, tip, target, say) : 'fallback';
        if (verdict === 'fallback') { linkNodeModules(b.dir); verdict = gate(b.dir, o, label, trainId, b.merged, tip) ? 'green' : 'red'; }
        if (verdict === 'green') {
          const tree = gitIn(b.dir, 'rev-parse', `${b.head}^{tree}`).stdout.trim();
          const why = land(target, tip, b.head);
          if (why) { out.invalidated = why; say(`not landed: ${why}. The train stops; the queue is kept.`); return null; }
          tip = b.head;
          for (const p of b.merged) { appendTsv('trainq-', TRAINQ_HEADER, [now(), p.pr, p.ref, p.sha, target, 'landed', `${b.head.slice(0, 12)} tree ${tree.slice(0, 12)}`]); out.landed.push(p.pr); }
          say(`landed ${b.merged.map((p) => p.pr).join(', ')}: ${target} is ${b.head.slice(0, 9)}`);
          return null;
        }
        return { merged: b.merged, head: b.head };
      } finally { remove(b.dir); }
    };
    // Before bisecting a red gate (or rejecting a lone PR), ask its red packets
    // whether a culprit can be isolated. A do-not-bisect verdict stops the train;
    // it never lands anything.
    const mayBisect = (r, depth) => {
      if (o['no-verdict']) return true;
      let v; try { v = gateVerdict({ head: r.head, trainId }); } catch (e) { say(`no verdict (${e.message}); bisecting.`); return true; }
      if (v.verdict === 'bisect') return true;
      // A half red only where the base is red holds no culprit. It is not landed
      // (it is red) and not rejected; its PRs stay queued for the next train.
      if (v.verdict === 'do-not-bisect:base' && depth > 0) {
        const note = `base-red ${[...(v.baseRed ?? [])].sort().join(',')}`;
        const maxHolds = o['max-holds'] === undefined || o['max-holds'] === true ? DEFAULT_MAX_HOLDS : Number(o['max-holds']);
        const streak = Math.min(...r.merged.map((p) => holdStreak(p.pr, note)));
        if (maxHolds > 0 && streak >= maxHolds) {
          forced.set(r.head, streak);
          say(`red only where the base is (${r.merged.map((p) => p.pr).join(', ')}), but held ${streak} trains in a row for the same files (--max-holds ${maxHolds}): bisecting it.`);
          return true;
        }
        for (const p of r.merged) appendTsv('trainq-', TRAINQ_HEADER, [now(), p.pr, p.ref, p.sha, target, 'held', note]);
        out.held.push({ prs: r.merged.map((p) => p.pr), head: r.head, reason: v.reason, packets: v.packets.map((p) => p.id) });
        say(`red only where the base is (${r.merged.map((p) => p.pr).join(', ')}): ${v.reason}. Not bisected, not rejected; kept in the queue.`);
        return false;
      }
      out.stopped = { verdict: v.verdict, reason: v.reason, head: r.head, prs: r.merged.map((p) => p.pr), packets: v.packets.map((p) => p.id) };
      say(`red, NOT bisected: ${v.verdict} at ${r.head.slice(0, 9)} (${r.merged.map((p) => p.pr).join(', ')}): ${v.reason}. The train stops; nothing is rejected and the queue is kept.`);
      return false;
    };
    const bisect = (r, depth = 0) => {
      if (!r || halted() || !mayBisect(r, depth)) return;
      if (r.merged.length === 1) { reject(r.merged[0], `red gate at ${r.head.slice(0, 12)}${forced.has(r.head) ? ` (red only where the base is, held ${forced.get(r.head)} trains in a row; --max-holds reached)` : ''}`); return; }
      const half = Math.ceil(r.merged.length / 2);
      say(`red: bisecting ${r.merged.length} PRs`);
      // Both halves are gated before either is bisected further, so two sibling
      // halves red on the same files are seen (do-not-bisect:environment) before
      // any PR is rejected.
      const a = gateOnce(r.merged.slice(0, half));
      const b = gateOnce(r.merged.slice(half));
      bisect(a, depth + 1); bisect(b, depth + 1);
    };
    for (const batch of batches) bisect(gateOnce(batch));
    // A stopped train found no culprit, so it says nothing about the advice.
    if (out.advice && !out.stopped) { try { trainOutcome({ id: out.advice, red: out.rejected.filter((r) => r.why.startsWith('red')).map((r) => r.pr).join(',') || true }); } catch { /* scoring only */ } }
    if (o.push && out.landed.length && !out.invalidated) {
      const r = gitIn(ctx().root, 'push', o.remote && o.remote !== true ? o.remote : 'origin', `${tip}:refs/heads/${target}`);
      out.pushed = r.status === 0; say(r.status === 0 ? `pushed ${target}` : `push failed: ${r.stderr.trim()}`);
    }
    say(`${out.landed.length} landed, ${out.rejected.length} rejected, ${out.gates} gate(s)${out.held.length ? `, ${out.held.flatMap((h) => h.prs).length} held (red only where the base is)` : ''}${out.invalidated ? `, stopped: ${out.invalidated}` : ''}${out.stopped ? `, stopped: ${out.stopped.verdict}` : ''}.`);
    return out;
  } finally {
    if (lease) {
      let tree; try { tree = git('rev-parse', `${tip}^{tree}`).trim(); } catch { /* the result still goes out */ }
      busRelease(lease, { result: out.invalidated ? `stopped: ${out.invalidated}` : out.stopped ? `stopped: ${out.stopped.verdict}` : `${out.landed.length} landed, ${out.rejected.length} rejected`, tree, landed: out.landed, rejected: out.rejected.map((r) => r.pr) });
    }
    unlock();
  }
}

export function status(o = {}) {
  const q = queue(o.target && o.target !== true ? o.target : null);
  return { queued: q.map(({ pr, ref, sha, target, at }) => ({ pr, ref, sha: sha.slice(0, 12), target, at })), recent: history(10).filter((r) => r.event !== 'add') };
}

export function train(sub, o) {
  if (sub === 'add') {
    const r = add(o);
    console.log(`tracegate train: ${r.pr} queued for ${r.target} at ${r.sha.slice(0, 12)}${r.size?.files !== undefined ? ` (${r.size.files} files, ${Math.round(r.size.bytes / 1024)} KB)` : ''}`);
    if (r.size?.over?.length) console.error(`WARN train: ${r.pr} is oversize: ${r.size.over.join(' and ')}. A review packet or GitHub's diff may not take it; consider splitting it by ${r.size.split.map((g) => `${g.dir} (${g.files})`).join(', ')}.`);
    if (r.size?.error) console.error(`train: size not measured (${r.size.error})`);
    return 0;
  }
  if (sub === 'drop') { drop(o); console.log(`tracegate train: ${o.pr} dropped`); return 0; }
  if (sub === 'status') { const s = status(o); console.log(o.json ? JSON.stringify(s, null, 2) : [`queued (${s.queued.length}):`, ...s.queued.map((p) => `  ${p.pr.padEnd(16)} ${p.sha} → ${p.target}  (${p.ref})`), 'recent:', ...s.recent.map((r) => `  ${r.at}  ${r.pr.padEnd(16)} ${r.event}${r.note ? `  ${r.note}` : ''}`)].join('\n')); return 0; }
  if (sub === 'run') { const r = run(o); if (o.json) console.log(JSON.stringify(r, null, 2)); return r.invalidated || r.stopped || r.rejected.length || r.held.length ? 1 : 0; }
  throw new Error('train: add --pr <id>=<ref> [--target main] [--allow-large "<why>"] | drop --pr <id> | status [--json] | run [--target main] [--lane l] [--gate "<cmd>"] [--tokens n] [--no-lease] [--no-verdict] [--max-holds n] [--push] [--remote-gate] [--json]');
}
