// `tracegate deploy run <project> [-- <allowed args>]`: deploy the tip of the project's
// base branch, ON this machine (the deploy device), with this machine's configured command.
//
// In order, and each refusal deploys nothing:
//   1. the arguments must be on the project's allowlist (deploy.json), never --no-canary,
//      --allow-unverified-live or --skip-certify;
//   2. this device must not be registered in the pool with the `gate` capability: a deploy
//      device never runs pull-request code (docs/design/deploy-device.md);
//   3. `git fetch` from the project's real remote, in its own checkout; the commit is that
//      fetch's tip of <remote>/<base>. Nothing a caller sends chooses it. `--sha` only
//      ASSERTS which commit the caller expects: any other tip is refused;
//   4. the project's policy (signed, verified here): off refuses; ask needs a valid signed
//      approval of exactly this commit; auto goes on;
//   5. claim deployer:<project> (held elsewhere: exit 3, not a deploy target: exit 7: skip);
//      an `ask` approval is used up only now, by the deploy that holds the role;
//   6. check the commit out clean and detached, run the install steps, fetch again: the tip
//      must not have moved and the tracked tree must be clean;
//   7. run the command with TRACEGATE_ROLE_EPOCH, so its own `tracegate role check` fences
//      the traffic shift; the role is renewed while it runs and released after.
// Start and end go to the release bus (advisory). Exit: the deploy command's own code, or
// one of DEPLOY_EX below when it never ran.
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import * as busApi from '../bus.mjs';
import { EX, RoleError, claim, guardStore, parseTtl, release, renew, settings, storeOf } from '../role/index.mjs';
import { POOL_KEY, deviceOf, normalize as normalizePool } from '../role/pool.mjs';
import { applyMachineEnv, checkArgs, loadDeployConfig } from './config.mjs';
import { approvalState, consumeApproval, modeOf, readApprovals, readPolicy } from './policy.mjs';

export const DEPLOY_EX = Object.freeze({ OK: 0, USAGE: 2, HELD: EX.HELD, FENCED: EX.FENCED, STORE: EX.STORE, NOT_TARGET: EX.NOT_TARGET,
  POLICY_OFF: 8, NOT_APPROVED: 9, NOT_TIP: 10, GATE_DEVICE: 11, CHECKOUT: 12, TIMEOUT: 124 });

const SHA = /^[a-f0-9]{40}$/;
const roleOf = (project) => `deployer:${project}`;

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

/** Is this device registered with the gate capability? Then it never deploys. */
export function gateCapable(host, opts = {}) {
  const s = settings();
  const st = storeOf(opts, s);
  const pool = normalizePool(guardStore(() => st.read(POOL_KEY)).data);
  const dev = deviceOf(pool, host);
  return !!dev && Array.isArray(dev.capabilities) && dev.capabilities.includes('gate');
}

function runStep({ run, cwd }, { dir, env, args = [], timeoutMs = 0, log }) {
  log(`▶ ${run}${args.length ? ` ${args.join(' ')}` : ''} (in ${cwd})`);
  return new Promise((resolve) => {
    // The arguments follow the command as separate words ("$@"), never as shell text.
    const child = spawn('/bin/sh', ['-c', `${run} "$@"`, 'sh', ...args], { cwd: `${dir}/${cwd}`, env, stdio: ['ignore', 'inherit', 'inherit'] });
    let timer = null; let timedOut = false;
    if (timeoutMs > 0) timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 10_000).unref(); }, timeoutMs);
    child.once('error', (e) => { if (timer) clearTimeout(timer); log(`could not start: ${e.message}`); resolve(127); });
    child.once('exit', (code, signal) => { if (timer) clearTimeout(timer); resolve(timedOut ? DEPLOY_EX.TIMEOUT : code ?? (signal ? 128 : 1)); });
  });
}

/** Deploy `name`. Returns { verdict, exitCode, project, commit?, why?, epoch? }. Never throws for
 * an expected refusal. `opts`: { sha, args, waitMin, log, cfg, requestedBy } */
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
  const host = settings().host;

  try {
    if (gateCapable(host)) return out('refused', DEPLOY_EX.GATE_DEVICE, { why: `${host} is registered with the gate capability: a deploy device never runs pull-request code. Give gates and deploys separate machines (docs/design/deploy-device.md)` });
  } catch (e) { return out('refused', e.exitCode ?? DEPLOY_EX.STORE, { why: e.message }); }

  // 3. The commit is the fetched tip; a caller's --sha can only make the run stricter.
  let tip;
  try { tip = fetchTip(p); } catch (e) { return out('refused', e.deploy ?? DEPLOY_EX.CHECKOUT, { why: e.message }); }
  if (opts.sha && opts.sha !== tip) return out('refused', DEPLOY_EX.NOT_TIP, { commit: opts.sha, why: `refusing: ${opts.sha} is not the tip of ${p.remote}/${p.base} (${tip})` });

  // 4. Policy, as this device verifies it.
  let mode;
  try { mode = modeOf(readPolicy(), name, cfg.trust); } catch (e) { return out('refused', e.exitCode ?? DEPLOY_EX.STORE, { why: e.message }); }
  if (mode.mode === 'off') return out('refused', DEPLOY_EX.POLICY_OFF, { commit: tip, why: mode.why ?? `${name}'s deploy policy is off` });
  if (mode.mode === 'ask') {
    const until = Date.now() + Math.max(0, Number(opts.waitMin ?? 0)) * 60_000;
    for (;;) {
      let st;
      try { st = approvalState(readApprovals(), name, tip, cfg.trust); } catch (e) { return out('refused', e.exitCode ?? DEPLOY_EX.STORE, { why: e.message }); }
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
  if (mode.mode === 'ask') {
    let used = null;
    try { used = consumeApproval(name, tip, cfg.trust); } catch (e) { drop(); return out('refused', e.exitCode ?? DEPLOY_EX.STORE, { commit: tip, why: e.message }); }
    if (!used) { drop(); return out('refused', DEPLOY_EX.NOT_APPROVED, { commit: tip, why: `the approval of ${tip.slice(0, 12)} was used or withdrawn before this deploy could take it` }); }
  }

  const lease = busApi.claim({ kind: 'deploy', target: name, tree: tip, note: `deploy ${name} ${tip.slice(0, 12)} on ${host}${args.length ? ` (${args.join(' ')})` : ''}${opts.requestedBy ? `, requested by ${opts.requestedBy}` : ''}` });
  if (!lease.ok && lease.why !== 'off') log(`bus: ${lease.why} (advisory; carrying on)`);
  const finish = (r) => {
    if (lease.ok) busApi.release(lease.id, { result: `${r.verdict} exit ${r.exitCode}`, tree: tip });
    drop();
    return r;
  };

  // 6. A clean, detached checkout of the tip; install; the tip again.
  const env = { ...process.env, ...p.env, TRACEGATE_ROLE: role, TRACEGATE_ROLE_EPOCH: String(epoch),
    TRACEGATE_DEPLOY_PROJECT: name, TRACEGATE_DEPLOY_COMMIT: tip };
  try {
    git(p.checkout, ['checkout', '--quiet', '--force', '--detach', tip]);
    git(p.checkout, ['clean', '-ffdxq', ...p.keep.flatMap((k) => ['-e', k])]);
    if (git(p.checkout, ['rev-parse', 'HEAD']) !== tip || git(p.checkout, ['status', '--porcelain', '--untracked-files=no']) !== '') throw Object.assign(new Error('the checkout is not a clean copy of the tip'), { deploy: DEPLOY_EX.CHECKOUT });
  } catch (e) { return finish(out('refused', e.deploy ?? DEPLOY_EX.CHECKOUT, { commit: tip, epoch, why: e.message })); }
  log(`deploying ${name} ${tip.slice(0, 12)} (${p.remote}/${p.base}) on ${host}`);
  for (const s of p.install) {
    const code = await runStep(s, { dir: p.checkout, env, log });
    if (code !== 0) return finish(out('failed', code, { commit: tip, epoch, phase: 'install', why: `install step exited ${code}: ${s.run}` }));
  }
  try {
    const again = fetchTip(p);
    if (again !== tip) return finish(out('refused', DEPLOY_EX.NOT_TIP, { commit: tip, epoch, why: `${p.remote}/${p.base} moved to ${again.slice(0, 12)} during the install: ${tip.slice(0, 12)} is no longer the tip. Run again` }));
    if (git(p.checkout, ['rev-parse', 'HEAD']) !== tip || git(p.checkout, ['status', '--porcelain', '--untracked-files=no']) !== '') {
      return finish(out('refused', DEPLOY_EX.CHECKOUT, { commit: tip, epoch, why: 'the install changed tracked files: the tree is no longer the tip' }));
    }
  } catch (e) { return finish(out('refused', e.deploy ?? DEPLOY_EX.CHECKOUT, { commit: tip, epoch, why: e.message })); }

  // 7. The deploy, holding the role.
  const every = Math.max(1000, Math.floor(parseTtl(opts.ttl ?? '30m') / 3));
  const heartbeat = setInterval(() => {
    try { renew(role, { epoch }); } catch (e) { log(`lost ${role}: ${e.message} (the deploy's own role check stops it before the traffic shift)`); }
  }, every);
  let code;
  try { code = await runStep(p.command, { dir: p.checkout, env, args, timeoutMs: Math.round(p.maxMin * 60_000), log }); } finally { clearInterval(heartbeat); }
  log(`${name} ${tip.slice(0, 12)}: deploy exit ${code}`);
  return finish(out(code === 0 ? 'deployed' : 'failed', code, { commit: tip, epoch }));
}
