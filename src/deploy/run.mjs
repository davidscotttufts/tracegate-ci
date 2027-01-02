// `tracegate deploy run <project> [-- <allowed args>]`: deploy the tip of the project's
// base branch, ON this machine (the deploy device), with this machine's configured command.
//
// In order, and each refusal deploys nothing:
//   1. the arguments must be on the project's allowlist (deploy.json), never --no-canary,
//      --allow-unverified-live or --skip-certify;
//   2. this device must be in the pool with `deploy` and WITHOUT `gate`: a deploy device
//      never runs pull-request code (docs/design/deploy-device.md);
//   3. `git fetch` from the project's real remote, in its own checkout; the commit is that
//      fetch's tip of <remote>/<base>. Nothing a caller sends chooses it. `--sha` only
//      ASSERTS which commit the caller expects: any other tip is refused. A request from the
//      bus (`deploy listen`) whose tip this device already deployed is a no-op;
//   4. the project's policy (signed, verified here, never older than one this device already
//      accepted): off refuses; ask needs a valid signed approval of exactly this commit that
//      this device has not used; auto goes on;
//   5. claim deployer:<project> (held elsewhere: exit 3, not a deploy target: exit 7: skip);
//      an `ask` approval is used up only now, by the deploy that holds the role;
//   6. check the commit out clean and detached, run the install steps, fetch again: the tip
//      must not have moved and the tracked tree must be clean; read the policy again: off
//      (or newly ask) stops here;
//   7. run the command in its own process group with TRACEGATE_ROLE_EPOCH and
//      OPENWOP_DEPLOY_ROLE, so its own `tracegate role check` fences the traffic shift; the
//      role is renewed while it runs. A stop signal or the time limit never kills the deploy
//      mid-canary: it gets `stopGraceMin` to finish or roll back, and the role is released
//      only after its whole process group has exited.
// LIVE (field note 7, optional "live" in deploy.json), right after step 3 and before the
// policy: a probe says which commit is live. The tip itself: "already-live", exit 0, and
// nothing else happens (no role, no approval used, no install). A live commit that is an
// ancestor of the tip with NO difference over the declared "deployable" paths: the "stamp"
// command moves the live stamp, under the role (policy, approval and role check as for any
// deploy), instead of a full cycle; verdict "stamped". Anything else, or a probe that fails:
// a full deploy, as without the block. Only a run with no arguments takes either shortcut.
//
// LOAD REFUSALS (field note 8, optional "retry" in deploy.json): a command that exits with
// one of retry.exitCodes, or fails with an output line matching retry.patterns, was refused
// under load: nothing is wrong with the commit. It is re-run up to retry.max times,
// retry.waitSec apart, under the same role (renewed throughout), with a role check before
// each re-run. It is never re-run once an output line matched retry.noRetryAfter. One that
// stays refused ends as "load-refused": recorded apart from failed tips (last-load.json),
// so it is not in the failure rate and a request for it stays retryable.
// Start and end go to the release bus (advisory). Exit: the deploy command's own code, or
// one of DEPLOY_EX below when it never ran.
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import * as busApi from '../bus.mjs';
import { groupSpawnOptions, shellBin, stopTree, treeAlive } from '../shell.mjs';
import { EX, RoleError, check as roleCheck, claim, guardStore, parseTtl, release, renew, settings, storeOf } from '../role/index.mjs';
import { ADMIT_NAMESPACE, POOL_KEY, admittedCapabilities, deviceOf, isPending, normalize as normalizePool } from '../role/pool.mjs';
import { applyMachineEnv, checkArgs, loadDeployConfig } from './config.mjs';
import { effectiveTrust } from './github-signers.mjs';
import { approvalState, consumeApproval, readApprovals, readPolicy, trustFor } from './policy.mjs';
import { verify } from './sign.mjs';
import { STATE_EXIT, deviceMode, lastDeployed, lastFailed, poolJoined, rememberDeployed, rememberFailed, rememberLoad, rememberUsedApproval, stateProblem, usedApprovals } from './state.mjs';

export const DEPLOY_EX = Object.freeze({ OK: 0, USAGE: 2, HELD: EX.HELD, FENCED: EX.FENCED, STORE: EX.STORE, NOT_TARGET: EX.NOT_TARGET,
  POLICY_OFF: 8, NOT_APPROVED: 9, NOT_TIP: 10, NOT_DEPLOY_DEVICE: 11, CHECKOUT: 12, STATE: STATE_EXIT, STOPPED: 14, FAILED_BEFORE: 15, TIMEOUT: 124 });

const SHA = /^[a-f0-9]{40}$/;
/** The deploy command's "refused for now" (EX_TEMPFAIL): openwop-app's deploy.sh exits 75 when
 * the bus is unreachable or the same-target wait hits its cap. Nothing was wrong with the
 * commit: it is not a failed tip, not a deploy, and a bus request for it stays retryable. */
export const REFUSED_FOR_NOW = 75;
/** Set in the command's environment for runs `deploy listen` starts: no person is watching, so
 * under openwop-app ADR 0991 D9 the deploy refuses when the bus is away. */
export const UNATTENDED_ENV = 'OPENWOP_DEPLOY_UNATTENDED';
const roleOf = (project) => `deployer:${project}`;
// After the deploy's own shell has exited, how long stray members of its group get before
// they are stopped, so the role is never released while one of them could still act.
const AFTER_EXIT_MS = Number(process.env.TRACEGATE_DEPLOY_AFTER_EXIT_MS) || 60_000;

function git(dir, args, { allowFail = false } = {}) {
  const r = spawnSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { encoding: 'utf8', timeout: 10 * 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.status !== 0 && !allowFail) throw Object.assign(new Error(`git ${args[0]}: ${(r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n').slice(-2).join(' | ')}`), { deploy: DEPLOY_EX.CHECKOUT });
  return (r.stdout ?? '').trim();
}

/** Fetch the base from the project's real remote; return its tip. */
export function fetchTip(p) {
  git(p.checkout, ['fetch', '--quiet', '--prune', '--no-tags', p.remote, `+refs/heads/${p.base}:refs/remotes/${p.remote}/${p.base}`]);
  const tip = git(p.checkout, ['rev-parse', '--verify', `refs/remotes/${p.remote}/${p.base}^{commit}`]);
  if (!SHA.test(tip)) throw Object.assign(new Error(`no tip for ${p.remote}/${p.base}`), { deploy: DEPLOY_EX.CHECKOUT });
  return tip;
}

const LIVE_SHA = /^[0-9a-f]{7,40}$/;
const gitOk = (dir, args) => spawnSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', timeout: 5 * 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).status === 0;

/** Which commit is live, by the project's probe: { ok, raw, sha (full, or null when this
 * checkout does not have it), why }. Never throws. */
export function probeLive(p, { env = process.env } = {}) {
  if (!p.live) return { ok: false, why: 'no live probe configured' };
  const r = spawnSync('/bin/sh', ['-c', p.live.probe.run], { cwd: `${p.checkout}/${p.live.probe.cwd}`, encoding: 'utf8',
    timeout: p.live.timeoutSec * 1000, env: { ...env, ...p.env, TRACEGATE_DEPLOY_PROJECT: p.name } });
  if (r.error) return { ok: false, why: `the live probe did not finish (${r.error.code === 'ETIMEDOUT' ? `over ${p.live.timeoutSec} s` : r.error.message})` };
  if (r.status !== 0) return { ok: false, why: `the live probe exited ${r.status}` };
  const raw = String(r.stdout ?? '').trim().split('\n').pop()?.trim().toLowerCase() ?? '';
  if (!LIVE_SHA.test(raw)) return { ok: false, why: 'the live probe printed no commit (7 to 40 hex digits) on its last line' };
  const full = git(p.checkout, ['rev-parse', '--verify', '-q', `${raw}^{commit}`], { allowFail: true });
  return { ok: true, raw, sha: SHA.test(full) ? full : null, why: `live is ${raw.slice(0, 12)}` };
}

/** What a live probe means for deploying `tip`: { action: 'already-live'|'stamp'|'deploy', why }. */
export function liveDecision(p, tip, probe) {
  const t = tip.slice(0, 12);
  if (!probe.ok) return { action: 'deploy', why: `${probe.why}: deploying in full` };
  if (probe.sha === tip) return { action: 'already-live', why: `${t} is already live: nothing to do` };
  if (!probe.sha) return { action: 'deploy', why: `the live commit ${probe.raw} is not in this checkout's history: deploying in full` };
  const l = probe.sha.slice(0, 12);
  if (!p.live.deployable) return { action: 'deploy', why: `live is ${l}, not ${t}, and no "deployable" paths are declared: deploying in full` };
  if (!gitOk(p.checkout, ['merge-base', '--is-ancestor', probe.sha, tip])) return { action: 'deploy', why: `the live commit ${l} is not an ancestor of ${t}: deploying in full` };
  // An empty diff over every deployable path: what a deploy would ship is byte-identical.
  const same = gitOk(p.checkout, ['diff', '--quiet', probe.sha, tip, '--', ...p.live.deployable.map((d) => `:(glob)${d}`)]);
  if (!same) return { action: 'deploy', why: `deployable paths changed between the live ${l} and ${t}: deploying in full` };
  if (!p.live.stamp) return { action: 'deploy', why: `no deployable path changed since the live ${l}, but no "stamp" command is configured: deploying in full` };
  return { action: 'stamp', why: `no deployable path changed since the live ${l}: moving the stamp to ${t} instead of a full deploy` };
}

/** May this device deploy at all? Only when the pool registers it with `deploy` and
 * without `gate`. A device missing from the pool is refused too: "not registered as a
 * gate worker" must be a fact in the pool, not an absence. */
export function poolAllows(host, opts = {}) {
  const s = settings();
  const st = storeOf(opts, s);
  const pool = normalizePool(guardStore(() => st.read(POOL_KEY)).data);
  const dev = deviceOf(pool, host);
  const caps = Array.isArray(dev?.capabilities) ? dev.capabilities : [];
  if (!dev) return { ok: false, why: `${host} is not in the pool: register it as a deploy device with \`tracegate pool join --capabilities deploy\` (never gate)` };
  if (caps.includes('gate')) return { ok: false, why: `${host} is registered with the gate capability: a deploy device never runs pull-request code. Give gates and deploys separate machines (docs/design/deploy-device.md)` };
  if (isPending(dev)) return { ok: false, why: `${host} joined the pool and waits for a person to approve it (\`tracegate pool approve ${dev.name}\`, or Approve on the Pool panel)` };
  if (!caps.includes('deploy')) return { ok: false, why: `${host} is in the pool without the deploy capability (\`tracegate pool device set ${host} --capabilities deploy\`)` };
  if (opts.cfg) { const a = admissionHolds(dev, opts.cfg); if (!a.ok) return a; }
  return { ok: true, why: `${host}: deploy` };
}

/** A device that joined with `pool join` deploys only while its pool entry carries an
 * admission signed by one of THIS device's approvers ("deployers.approvalSigners", else
 * "allowedSigners") that grants every capability the entry now claims. The pool record is
 * only data: anyone who can write the store could edit it, but not forge the signature. */
export function admissionHolds(dev, cfg) {
  let joined;
  try { joined = poolJoined(cfg); } catch (e) { return { ok: false, why: e.message }; }
  // The local memory is what a record edit cannot undo; a "joinedAt" in the record is a
  // second sign, for a device that joined before it had a deploy config.
  if (!joined && !dev.joinedAt) return { ok: true, why: 'registered by hand, not by `pool join`' };
  const a = dev.admit;
  if (!a?.payload || !a.signature) return { ok: false, why: `${dev.name} joined the pool but its entry carries no signed approval: a person approves it with \`tracegate pool approve ${dev.name}\`` };
  const g = admittedCapabilities(a.payload);
  if (!g || g.device !== String(dev.name).toLowerCase()) return { ok: false, why: `the approval in ${dev.name}'s pool entry is not for this device` };
  const extra = (dev.capabilities ?? []).filter((c) => !g.capabilities.includes(c));
  if (extra.length) return { ok: false, why: `${dev.name} now claims ${extra.join(', ')}, which its approval (${g.capabilities.join(', ') || 'none'}) did not grant: approve it again` };
  // Approvers may be "github:<login>" entries: read them through the pins, like a deploy does.
  const v = verify(a.payload, a.signature, ADMIT_NAMESPACE, trustFor(effectiveTrust(cfg), 'approval'));
  if (!v.ok) return { ok: false, why: `the approval in ${dev.name}'s pool entry does not verify on this device (${v.why})` };
  return { ok: true, why: `approved by ${v.principal}`, principal: v.principal };
}

const mins = (ms) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

/** One install step, in its own process group so a stop or the install time limit can end
 * all of it (nothing is live yet, so stopping an install is always safe). */
function runStep({ run, cwd }, { dir, env, log, untilMs, current }) {
  log(`▶ ${run} (in ${cwd})`);
  return new Promise((resolve) => {
    const child = spawn(shellBin(), ['-c', run], { cwd: `${dir}/${cwd}`, env, stdio: ['ignore', 'inherit', 'inherit'], ...groupSpawnOptions() });
    const kill = () => { stopTree(child.pid); setTimeout(() => stopTree(child.pid, { hard: true }), 10_000).unref(); };
    current.kill = kill;
    const limit = setTimeout(() => { log('the install time limit (installMaxMin) passed: stopping the install'); kill(); }, Math.max(0, untilMs - Date.now()));
    child.once('error', (e) => { clearTimeout(limit); current.kill = null; log(`could not start: ${e.message}`); resolve(127); });
    child.once('exit', (code, signal) => { clearTimeout(limit); current.kill = null; resolve(code ?? (signal ? 128 : 1)); });
  });
}

const TAIL_LINES = 200;
/** Pass a child's output through to ours, keeping its last TAIL_LINES lines in `tail`. */
function keepTail(child, tail) {
  for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    let part = '';
    from.on('data', (b) => {
      to.write(b);
      const lines = (part + b.toString('utf8')).split('\n');
      part = lines.pop();
      tail.push(...lines);
      if (tail.length > TAIL_LINES) tail.splice(0, tail.length - TAIL_LINES);
    });
    from.on('end', () => { if (part) tail.push(part); });
  }
}

/** Was this outcome a load refusal? The reason, or null (a success, a product failure, or a
 * run past a point of no return). Pure. */
export function loadRefusal(retry, code, tail = []) {
  if (!retry || code === 0) return null;
  if (retry.noRetryAfter.some((re) => tail.some((l) => re.test(l)))) return null;
  if (retry.exitCodes.includes(code)) return `exit ${code}`;
  const hit = retry.patterns.find((re) => tail.some((l) => re.test(l)));
  return hit ? `output matched /${hit.source}/` : null;
}

/** Wait `ms`, or less if a stop signal comes: resolves true when stopped. */
const waitOrStop = (ms) => new Promise((resolve) => {
  const on = () => done(true);
  const t = setTimeout(() => done(false), ms);
  function done(stopped) { clearTimeout(t); process.off('SIGTERM', on); process.off('SIGINT', on); resolve(stopped); }
  process.on('SIGTERM', on); process.on('SIGINT', on);
});

/** Run the deploy command in its OWN process group. A stop signal to this process, or the
 * time limit, starts a grace period instead of a kill: the deploy (mid-canary, perhaps) may
 * finish or roll back. Only when the grace runs out is the group stopped. Resolves once the
 * whole group has exited, never earlier, so the caller releases the role only then. */
export function runCommand({ run, cwd }, { dir, env, args = [], maxMs, graceMs, log, tail = null }) {
  log(`▶ ${run}${args.length ? ` ${args.join(' ')}` : ''} (in ${cwd})`);
  return new Promise((resolve) => {
    // The arguments follow the command as separate words ("$@"), never as shell text.
    // With `tail` (an array), the output is passed through AND its last lines kept there.
    const child = spawn(shellBin(), ['-c', `${run} "$@"`, 'sh', ...args], { cwd: `${dir}/${cwd}`, env, stdio: ['ignore', tail ? 'pipe' : 'inherit', tail ? 'pipe' : 'inherit'], ...groupSpawnOptions() });
    if (tail) keepTail(child, tail);
    let graceTimer = null; let hardTimer = null; let killed = false;
    const groupAlive = () => treeAlive(child.pid);
    const killGroup = (sig) => stopTree(child.pid, { hard: sig === 'SIGKILL' });
    const stopGroup = () => { killed = true; killGroup('SIGTERM'); hardTimer = setTimeout(() => killGroup('SIGKILL'), 30_000); };
    const startGrace = (why) => {
      if (graceTimer) return;
      log(`${why}: the deploy is NOT killed; it may finish or roll back. Its process group is stopped in ${mins(graceMs)} if it is still running`);
      graceTimer = setTimeout(() => { log('grace over: stopping the deploy\'s process group'); stopGroup(); }, graceMs);
    };
    const limit = setTimeout(() => startGrace(`time limit (${mins(maxMs)}) reached`), maxMs);
    const onSignal = (sig) => startGrace(`${sig} received`);
    process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal);
    const done = async (code) => {
      clearTimeout(limit); clearTimeout(graceTimer);
      process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal);
      // Stray members of the group (a proxy, a watcher) must be gone before the role goes.
      const until = Date.now() + AFTER_EXIT_MS;
      while (groupAlive() && Date.now() < until) await delay(250);
      if (groupAlive()) { log('stopping what the deploy left running in its process group'); killGroup('SIGTERM'); await delay(2000); killGroup('SIGKILL'); }
      while (groupAlive()) await delay(250);
      clearTimeout(hardTimer);
      resolve(killed ? DEPLOY_EX.TIMEOUT : code);
    };
    child.once('error', (e) => { log(`could not start: ${e.message}`); done(127); });
    child.once('exit', (code, signal) => { done(code ?? (signal ? 128 : 1)); });
  });
}

/** Deploy `name`. Returns { verdict, exitCode, project, commit?, why?, epoch? }. Never throws for
 * an expected refusal. `opts`: { sha, args, waitMin, log, cfg, requestedBy, skipUnchanged } */
export async function runDeploy(name, opts = {}) {
  const log = opts.log ?? ((m) => process.stderr.write(`tracegate deploy: ${m}\n`));
  const out = (verdict, exitCode, extra = {}) => ({ verdict, exitCode, project: name, ...extra });
  let cfg;
  try { cfg = opts.cfg ?? loadDeployConfig(); } catch (e) { return out('refused', DEPLOY_EX.USAGE, { why: e.message }); }
  applyMachineEnv(cfg);
  const p = cfg.projects[name];
  if (!p) return out('refused', DEPLOY_EX.USAGE, { why: `this machine has no deploy for ${name} (configured: ${Object.keys(cfg.projects).join(', ')})` });
  const args = opts.args ?? [];
  const a = checkArgs(p, args);
  if (!a.ok) return out('refused', DEPLOY_EX.USAGE, { why: a.why });
  if (opts.sha !== undefined && opts.sha !== null && !SHA.test(String(opts.sha))) return out('refused', DEPLOY_EX.USAGE, { why: '--sha: the full 40-character commit' });
  const damaged = stateProblem(cfg);
  if (damaged) return out('refused', DEPLOY_EX.STATE, { why: damaged.message });
  const host = settings().host;

  try {
    const allowed = poolAllows(host, { cfg });
    if (!allowed.ok) return out('refused', DEPLOY_EX.NOT_DEPLOY_DEVICE, { why: allowed.why });
  } catch (e) { return out('refused', e.exitCode ?? DEPLOY_EX.STORE, { why: e.message }); }

  // 3. The commit is the fetched tip; a caller's --sha can only make the run stricter.
  let tip;
  try { tip = fetchTip(p); } catch (e) { return out('refused', e.deploy ?? DEPLOY_EX.CHECKOUT, { why: e.message }); }
  if (opts.sha && opts.sha !== tip) return out('refused', DEPLOY_EX.NOT_TIP, { commit: opts.sha, why: `refusing: ${opts.sha} is not the tip of ${p.remote}/${p.base} (${tip})` });
  if (opts.skipUnchanged && lastDeployed(cfg, name)?.sha === tip) return out('unchanged', DEPLOY_EX.OK, { commit: tip, why: `${tip.slice(0, 12)} is already the last deploy of ${name} here` });
  // Field note 7: a commit that is already live costs nothing (see the header).
  let stampFrom = null;
  if (p.live && args.length === 0) {
    const probe = probeLive(p);
    const d = liveDecision(p, tip, probe);
    log(`live: ${d.why}`);
    if (d.action === 'already-live') return out('already-live', DEPLOY_EX.OK, { commit: tip, live: probe.sha, why: d.why });
    if (d.action === 'stamp') stampFrom = probe.sha;
  }
  // A tip whose deploy failed here is not retried on request: a person runs `deploy run` by
  // hand (which tries it again), or a newer tip arrives.
  const failedHere = opts.skipUnchanged ? lastFailed(cfg, name) : null;
  if (failedHere?.sha === tip) return out('failed-before', DEPLOY_EX.FAILED_BEFORE, { commit: tip, why: `${tip.slice(0, 12)} failed here (exit ${failedHere.code}, ${failedHere.at}); run \`tracegate deploy run ${name}\` by hand to try it again, or push a newer commit` });

  // 4. Policy, as this device verifies it.
  // GitHub signers are read fresh for a deploy (a key removed there is untrusted now), falling back
  // to the pinned keys when GitHub is away; deviceMode below then uses the same fresh pins.
  const signers = effectiveTrust(cfg, { maxAgeMs: 0 });
  for (const w of signers.problems) log(`signers: ${w}`);
  const trust = () => ({ ...signers, used: usedApprovals(cfg) });
  let mode;
  try { mode = deviceMode(cfg, name, readPolicy(), { record: true }); } catch (e) { return out('refused', e.exitCode ?? DEPLOY_EX.STORE, { why: e.message }); }
  if (mode.mode === 'off') return out('refused', DEPLOY_EX.POLICY_OFF, { commit: tip, why: mode.why ?? `${name}'s deploy policy is off` });
  if (mode.mode === 'ask') {
    const until = Date.now() + Math.max(0, Number(opts.waitMin ?? 0)) * 60_000;
    for (;;) {
      let st;
      try { st = approvalState(readApprovals(), name, tip, trust()); } catch (e) { return out('refused', e.exitCode ?? DEPLOY_EX.STORE, { why: e.message }); }
      if (st.ok) { log(`approved: ${tip.slice(0, 12)} by ${st.principal}`); break; }
      if (Date.now() >= until) return out('refused', DEPLOY_EX.NOT_APPROVED, { commit: tip, why: st.why });
      log(`waiting for an approval: ${st.why}`);
      await delay(Math.min(cfg.pollSec * 1000, Math.max(1, until - Date.now())));
    }
  }

  // 5. The role.
  const role = roleOf(name);
  let rec;
  try { rec = claim(role, { ttl: opts.ttl ?? '30m' }); } catch (e) {
    if (e instanceof RoleError && (e.exitCode === EX.HELD || e.exitCode === EX.NOT_TARGET)) return out('skipped', e.exitCode, { commit: tip, why: e.message });
    return out('refused', e.exitCode ?? DEPLOY_EX.STORE, { commit: tip, why: e.message });
  }
  const epoch = rec.epoch;
  log(`holding ${role} at epoch ${epoch}`);
  const drop = () => { try { release(role, { reason: 'deploy finished' }); } catch { /* fenced already, or the store is away */ } };
  let approvedHere = false;
  if (mode.mode === 'ask') {
    let used = null;
    try { used = consumeApproval(name, tip, trust()); } catch (e) { drop(); return out('refused', e.exitCode ?? DEPLOY_EX.STORE, { commit: tip, why: e.message }); }
    if (!used) { drop(); return out('refused', DEPLOY_EX.NOT_APPROVED, { commit: tip, why: `the approval of ${tip.slice(0, 12)} was used or withdrawn before this deploy could take it` }); }
    rememberUsedApproval(cfg, used.signature);
    approvedHere = true;
  }

  const lease = busApi.claim({ kind: 'deploy', target: name, tree: tip, note: `deploy ${name} ${tip.slice(0, 12)} on ${host}${args.length ? ` (${args.join(' ')})` : ''}${opts.requestedBy ? `, requested by ${opts.requestedBy}` : ''}` });
  if (!lease.ok && lease.why !== 'off') log(`bus: ${lease.why}${lease.queued ? '; the lease is queued and sent when the bus is back' : ''} (advisory; carrying on)`);
  let unhook = () => {};
  const finish = (r) => {
    unhook();
    if (lease.ok || lease.queued) busApi.release(lease.id, { result: `${r.verdict} exit ${r.exitCode}`, tree: tip });
    drop();
    return r;
  };

  // 6. A clean, detached checkout of the tip; install; the tip again; the policy again.
  const env = { ...process.env, ...p.env, TRACEGATE_ROLE: role, TRACEGATE_ROLE_EPOCH: String(epoch),
    // openwop-app's scripts/lib/deploy-role.sh reads the role name from this one.
    OPENWOP_DEPLOY_ROLE: role, TRACEGATE_DEPLOY_PROJECT: name, TRACEGATE_DEPLOY_COMMIT: tip,
    // A hand run keeps whatever the person's own environment says; only the listener sets it.
    ...(opts.unattended ? { [UNATTENDED_ENV]: '1' } : {}) };
  // The stamp instead of a full deploy (field note 7): under the role, checked right before.
  if (stampFrom) {
    try { roleCheck(role, { epoch }); } catch (e) { return finish(out('refused', e.exitCode ?? DEPLOY_EX.FENCED, { commit: tip, epoch, why: e.message })); }
    const code = await runCommand(p.live.stamp, { dir: p.checkout, env: { ...env, TRACEGATE_LIVE_COMMIT: stampFrom }, maxMs: 10 * 60_000, graceMs: 5 * 60_000, log });
    if (code !== 0) return finish(out('failed', code, { commit: tip, epoch, phase: 'stamp', why: `the stamp command exited ${code}; nothing recorded` }));
    try { rememberDeployed(cfg, name, tip); } catch (e) { log(`could not record the outcome: ${e.message}`); }
    return finish(out('stamped', DEPLOY_EX.OK, { commit: tip, epoch, live: stampFrom, why: `no deployable path changed since ${stampFrom.slice(0, 12)}: the stamp moved to ${tip.slice(0, 12)}` }));
  }
  try {
    git(p.checkout, ['checkout', '--quiet', '--force', '--detach', tip]);
    git(p.checkout, ['clean', '-ffdxq', ...p.keep.flatMap((k) => ['-e', k])]);
    if (git(p.checkout, ['rev-parse', 'HEAD']) !== tip || git(p.checkout, ['status', '--porcelain', '--untracked-files=no']) !== '') throw Object.assign(new Error('the checkout is not a clean copy of the tip'), { deploy: DEPLOY_EX.CHECKOUT });
  } catch (e) { return finish(out('refused', e.deploy ?? DEPLOY_EX.CHECKOUT, { commit: tip, epoch, why: e.message })); }
  log(`deploying ${name} ${tip.slice(0, 12)} (${p.remote}/${p.base}) on ${host}`);
  // A stop before the command starts ends the run here: the install is stopped, nothing is live.
  const current = { kill: null };
  let stopAsked = null;
  const onStop = (sig) => { if (!stopAsked) log(`${sig} received before the deploy command started: stopping, nothing deployed`); stopAsked = sig; current.kill?.(); };
  process.on('SIGTERM', onStop); process.on('SIGINT', onStop);
  unhook = () => { process.off('SIGTERM', onStop); process.off('SIGINT', onStop); };
  const stopped = () => { return finish(out('refused', DEPLOY_EX.STOPPED, { commit: tip, epoch, why: `stopped (${stopAsked}) before the deploy command started` })); };
  const installUntil = Date.now() + Math.round(p.installMaxMin * 60_000);
  for (const s of p.install) {
    if (stopAsked) return stopped();
    const code = await runStep(s, { dir: p.checkout, env, log, untilMs: installUntil, current });
    if (stopAsked) return stopped();
    if (code !== 0) return finish(out('failed', code, { commit: tip, epoch, phase: 'install', why: `install step exited ${code}: ${s.run}` }));
  }
  try {
    const again = fetchTip(p);
    if (again !== tip) return finish(out('refused', DEPLOY_EX.NOT_TIP, { commit: tip, epoch, why: `${p.remote}/${p.base} moved to ${again.slice(0, 12)} during the install: ${tip.slice(0, 12)} is no longer the tip. Run again` }));
    if (git(p.checkout, ['rev-parse', 'HEAD']) !== tip || git(p.checkout, ['status', '--porcelain', '--untracked-files=no']) !== '') {
      return finish(out('refused', DEPLOY_EX.CHECKOUT, { commit: tip, epoch, why: 'the install changed tracked files: the tree is no longer the tip' }));
    }
    const now = deviceMode(cfg, name, readPolicy(), { record: true });
    if (now.mode === 'off') return finish(out('refused', DEPLOY_EX.POLICY_OFF, { commit: tip, epoch, why: `the policy changed while this deploy prepared: ${now.why ?? 'off'}` }));
    if (now.mode === 'ask' && !approvedHere) return finish(out('refused', DEPLOY_EX.NOT_APPROVED, { commit: tip, epoch, why: `${name}'s policy changed to ask while this deploy prepared: approve ${tip} and run again` }));
  } catch (e) { return finish(out('refused', e.deploy ?? e.exitCode ?? DEPLOY_EX.CHECKOUT, { commit: tip, epoch, why: e.message })); }
  // The last moment a stop can still mean "do not start": from here on it means "let it finish".
  if (stopAsked) return stopped();
  unhook();

  // 7. The deploy, holding the role.
  const every = Math.max(1000, Math.floor(parseTtl(opts.ttl ?? '30m') / 3));
  const heartbeat = setInterval(() => {
    try { renew(role, { epoch }); } catch (e) { log(`lost ${role}: ${e.message} (the deploy's own role check stops it before the traffic shift)`); }
  }, every);
  let code; let load = null; let attempts = 0; let fenced = null;
  const rt = p.retry;
  try {
    for (;;) {
      attempts += 1;
      const tail = rt && (rt.patterns.length || rt.noRetryAfter.length) ? [] : null;
      code = await runCommand(p.command, { dir: p.checkout, env, args, maxMs: Math.round(p.maxMin * 60_000), graceMs: Math.round(p.stopGraceMin * 60_000), log, tail });
      load = loadRefusal(rt, code, tail ?? []);
      if (!load || attempts > rt.max) break;
      log(`${name} ${tip.slice(0, 12)}: refused under load (${load}); re-running in ${rt.waitSec} s (run ${attempts + 1} of ${rt.max + 1})`);
      if (await waitOrStop(rt.waitSec * 1000)) { log('a stop signal came while waiting to re-run: not re-running'); break; }
      // The role may have moved while this device waited: never re-run without it.
      try { roleCheck(role, { epoch }); } catch (e) { fenced = e; break; }
    }
  } finally { clearInterval(heartbeat); }
  log(`${name} ${tip.slice(0, 12)}: deploy exit ${code}${attempts > 1 ? ` after ${attempts} runs` : ''}`);
  if (fenced) return finish(out('refused', fenced.exitCode ?? DEPLOY_EX.FENCED, { commit: tip, epoch, attempts, class: 'load', why: `refused under load (${load}), and before re-running: ${fenced.message}` }));
  if (load && code !== REFUSED_FOR_NOW) {
    try { if (args.length === 0) rememberLoad(cfg, name, tip, code, attempts); } catch (e) { log(`could not record the outcome: ${e.message}`); }
    return finish(out('load-refused', code, { commit: tip, epoch, attempts, class: 'load', why: `refused under load (${load}) ${attempts} time(s): nothing wrong with the commit, not a failed tip; try again` }));
  }
  // A preflight or partial deploy (any argument) is not "this tip is deployed".
  if (code === REFUSED_FOR_NOW) {
    return finish(out('retry-later', code, { commit: tip, epoch, why: `the deploy refused for now (exit ${REFUSED_FOR_NOW}: the bus is away, or the same-target wait hit its cap); nothing deployed, try again` }));
  }
  if (args.length === 0) {
    try { if (code === 0) rememberDeployed(cfg, name, tip); else rememberFailed(cfg, name, tip, code); } catch (e) { log(`could not record the outcome: ${e.message}`); }
  }
  return finish(out(code === 0 ? 'deployed' : 'failed', code, { commit: tip, epoch, ...(attempts > 1 ? { attempts } : {}), ...(code === 0 ? {} : { class: 'product' }) }));
}
