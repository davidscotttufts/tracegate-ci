// `tracegate deploy doctor [<project>]`: is this machine ready to be a deploy device?
// Read-only: it fetches nothing into a checkout's branches, claims nothing, writes nothing.
//
//   config     deploy.json loads; the device name
//   pool       this device is registered with `deploy` and without `gate` (never gates)
//   node       Node >= 22, and `requireNode` when set
//   git        each project's checkout is a clone, and its remote answers (`git ls-remote`)
//   command    each project's deploy command is installed (its program is on PATH, or the
//              script it names exists at the remote tip)
//   fence      `tracegate` is on the PATH the deploy command gets, so its `role check` runs
//   bus        the release bus is reachable (listen and the start/end events need it)
//   roles      the role store is reachable, and who holds deployer:<project>
//   policy     each project's mode as this device verifies it (unsigned counts as off)
//   signers    the allowed_signers file exists and holds a security-key (sk-) signer
//   github:<login>  each GitHub signer: its pinned key fingerprints, new keys waiting for a pin,
//              keys removed on GitHub (no longer trusted), GitHub unreachable
//   identity   the cloud identity deploys run as (gcloud's active account), when gcloud exists
//   identity:<bucket>  each bucket the bus and role store use, the account it resolves to
//              (~/.config/tracegate/accounts.json, else gcloud's active one), and a token for it
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as busApi from '../bus.mjs';
import { bucketOf } from '../accounts.mjs';
import { checkIdentity, gcloudCommand } from '../gcloud.mjs';
import { shellBin } from '../shell.mjs';
import { effectiveTrust, githubLogins, showPins } from './github-signers.mjs';
import { guardStore, settings, status as roleStatus, storeOf } from '../role/index.mjs';
import { POOL_KEY, deviceOf, isPending, normalize as normalizePool } from '../role/pool.mjs';
import { describePeers } from '../role/pool-cli.mjs';
import { applyMachineEnv, loadDeployConfig } from './config.mjs';
import { readPolicy } from './policy.mjs';
import { UNATTENDED_ENV, admissionHolds, probeLive } from './run.mjs';
import { deviceMode, stateProblem } from './state.mjs';
import { signerLines } from './sign.mjs';

export function doctor(project, o = {}) {
  const rows = [];
  const say = (level, what, detail) => { rows.push({ level, what, detail }); if (!o.json) console.log(`  ${level === 'ok' ? '✓' : level === 'warn' ? '!' : '✗'} ${what}${detail ? ` — ${detail}` : ''}`); };
  let cfg;
  try { cfg = loadDeployConfig(); } catch (e) { say('fail', 'config', e.message); return finish(rows, o); }
  applyMachineEnv(cfg);
  const host = settings().host;
  say('ok', 'config', `${cfg.file}; device ${host}`);
  say('ok', 'unattended', `a run \`deploy listen\` starts sets ${UNATTENDED_ENV}=1 (unattended: under openwop-app ADR 0991 D9 it refuses when the bus is away); a hand \`deploy run\` ${process.env[UNATTENDED_ENV] ? `gets ${UNATTENDED_ENV}=${process.env[UNATTENDED_ENV]} from this environment` : 'does not set it'}`);
  { const bad = stateProblem(cfg);
    if (bad) say('fail', 'state', bad.message); else say('ok', 'state', cfg.stateDir); }

  // GitHub signers are read fresh first, so the policy rows and the signer rows below see the
  // same keys a deploy would.
  let t = cfg.trust; let tErr = null;
  try { t = effectiveTrust(cfg, { maxAgeMs: 0 }); } catch (e) { tErr = e; }

  const v = process.versions.node;
  if (Number(v.split('.')[0]) < 22) say('fail', 'node', `${v}: Node 22 or later`);
  else if (cfg.requireNode && !new RegExp(cfg.requireNode).test(`v${v}`)) say('fail', 'node', `v${v} does not match requireNode ${cfg.requireNode}`);
  else say('ok', 'node', `v${v}`);

  let st = null;
  try {
    st = storeOf({}, settings());
    const pool = normalizePool(guardStore(() => st.read(POOL_KEY)).data);
    const dev = deviceOf(pool, host);
    if (dev && isPending(dev)) say('fail', 'pool', `${host} joined the pool and waits for a person to approve it (\`tracegate pool approve ${dev.name}\`, or Approve on the Pool panel)`);
    else if (!dev) say('fail', 'pool', `${host} is not in the pool: \`tracegate pool join --capabilities deploy\` (never gate)`);
    else if (dev.capabilities?.includes('gate')) say('fail', 'pool', `${host} has the gate capability: a deploy device never runs pull-request code (\`tracegate pool device set ${host} --capabilities deploy\`)`);
    else if (!dev.capabilities?.includes('deploy')) say('fail', 'pool', `${host} lacks the deploy capability`);
    else { const a = admissionHolds(dev, cfg); if (a.ok) say('ok', 'pool', `${host}: ${dev.capabilities.join(', ')} (${a.why})`); else say('fail', 'pool', a.why); }
    say('ok', 'peers', describePeers(pool.settings));
  } catch (e) { say('fail', 'roles', `role store unreachable: ${e.message}`); st = null; }

  const names = project ? [project] : Object.keys(cfg.projects);
  for (const n of names) {
    const p = cfg.projects[n];
    if (!p) { say('fail', n, 'not configured on this device'); continue; }
    const g = (args) => spawnSync('git', ['-C', p.checkout, ...args], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (g(['rev-parse', '--git-dir']).status !== 0) { say('fail', `${n}: git`, `${p.checkout} is not a clone`); continue; }
    const ls = g(['ls-remote', '--exit-code', p.remote, `refs/heads/${p.base}`]);
    const tip = ls.status === 0 ? ls.stdout.split(/\s/)[0] : null;
    if (tip) say('ok', `${n}: git`, `${p.remote}/${p.base} at ${tip.slice(0, 12)}`);
    else say('fail', `${n}: git`, `${p.remote} does not answer for ${p.base}: ${(ls.stderr || '').trim().split('\n').pop() ?? ''}`);
    const words = p.command.run.trim().split(/\s+/);
    const prog = words[0];
    const onPath = prog.includes('/') ? fs.existsSync(path.resolve(p.checkout, p.command.cwd, prog)) : spawnSync(shellBin(), ['-c', `command -v "$1"`, 'sh', prog], { windowsHide: true }).status === 0;
    const script = /^(bash|sh|node)$/.test(prog) && words[1] && !words[1].startsWith('-') ? words[1] : null;
    let scriptOk = true;
    // The remote's tip may not be fetched here yet (doctor never fetches): then the script is
    // checked in the last fetched tip, and the detail says which commit was looked at.
    let at = tip;
    if (tip && g(['cat-file', '-e', `${tip}^{commit}`]).status !== 0) at = g(['rev-parse', '--verify', '-q', `refs/remotes/${p.remote}/${p.base}^{commit}`]).stdout.trim() || null;
    if (script && at) scriptOk = g(['cat-file', '-e', `${at}:${path.posix.join(p.command.cwd === '.' ? '' : p.command.cwd, script)}`]).status === 0;
    if (!onPath) say('fail', `${n}: command`, `${prog} is not installed`);
    else if (!scriptOk) say('fail', `${n}: command`, `${script} is not in ${at.slice(0, 12)}${at !== tip ? ' (the last fetched tip; the remote tip is not fetched yet)' : ''}`);
    else say('ok', `${n}: command`, `${p.command.run} (args allowed: ${p.args.join(', ') || 'none'})`);
    // Field note 7: what the live probe says now, against the remote tip.
    if (p.live) {
      const pr = probeLive(p);
      if (!pr.ok) say('warn', `${n}: live`, `${pr.why}: every deploy runs in full`);
      else say('ok', `${n}: live`, `${pr.raw.slice(0, 12)}${tip ? (pr.sha === tip ? ` — the tip ${tip.slice(0, 12)} is already live` : ` — the tip is ${tip.slice(0, 12)}`) : ''}${pr.sha ? '' : ' (not in this checkout yet)'}; deployable: ${p.live.deployable ? p.live.deployable.join(', ') : 'not declared'}; stamp: ${p.live.stamp ? p.live.stamp.run : 'none'}`);
    }
    if (p.retry) say('ok', `${n}: retry`, `a load refusal is exit ${p.retry.exitCodes.join('/')}${p.retry.patterns.length ? ` or output matching ${p.retry.patterns.map((r) => `/${r.source}/`).join(', ')}` : ''}; up to ${p.retry.max} re-run(s), ${p.retry.waitSec} s apart${p.retry.noRetryAfter.length ? `, never after ${p.retry.noRetryAfter.map((r) => `/${r.source}/`).join(', ')}` : ''}`);
    // The deploy's own role fence (openwop-app scripts/lib/deploy-role.sh) runs
    // `tracegate role check`. Since openwop-app #8375 it fails closed under an epoch when the
    // CLI is missing, so without it on the command's PATH every deploy stops before the shift.
    const cmdEnv = { ...process.env, ...p.env };
    const tg = spawnSync(shellBin(), ['-c', 'command -v tracegate'], { encoding: 'utf8', env: cmdEnv, windowsHide: true });
    if (tg.status === 0 && tg.stdout.trim()) say('ok', `${n}: fence`, `the deploy's PATH has the tracegate CLI: ${tg.stdout.trim()}`);
    else say('fail', `${n}: fence`, `the PATH the deploy command gets has no tracegate CLI (${cmdEnv.PATH ?? ''}): its \`role check\` cannot run, so the deploy stops before its traffic shift. Install tracegate-ci globally, or set PATH in projects.${n}.env`);
    if (st) {
      try {
        const r = roleStatus(`deployer:${n}`, { store: st });
        say('ok', `${n}: role`, r.record?.holder ? `deployer:${n} held by ${r.record.holder.host} at epoch ${r.record.epoch}${r.live ? '' : ' (expired)'}` : `deployer:${n} is free`);
        if (r.deployTarget?.thisDevice && !r.deployTarget.thisDevice.ok) say('fail', `${n}: target`, r.deployTarget.thisDevice.why);
        const m = deviceMode(cfg, n, readPolicy({ store: st }));
        say(m.mode === 'off' ? 'warn' : 'ok', `${n}: policy`, m.mode === 'off' ? m.why ?? 'off' : `${m.mode} (signed by ${m.by})`);
      } catch (e) { say('fail', `${n}: role`, e.message); }
    }
  }

  const b = busApi.busStatus({ n: 1 });
  if (b.ok) say('ok', 'bus', b.url);
  else say(b.why === 'off' ? 'warn' : 'fail', 'bus', b.why === 'off' ? 'no bus configured: `deploy listen` and the start/end events need one' : `unavailable: ${b.why}`);
  // Each bucket as the identity it really runs as: the default account passing proves nothing
  // about a bucket that names another (field note 1).
  let storeUrl = null; try { storeUrl = settings().url; } catch { /* reported above */ }
  const urls = [busApi.busUrl(), storeUrl].filter((u) => bucketOf(u));
  for (const bkt of [...new Set(urls.map(bucketOf))]) {
    const r = checkIdentity(`gs://${bkt}`);
    say(r.ok ? 'ok' : 'fail', `identity:${bkt}`, r.line);
  }

  if (tErr) say('fail', 'signers', `GitHub signers: ${tErr.message}`);
  for (const w of t.problems ?? []) say('warn', 'signers', w);
  const pins = showPins(cfg);
  for (const login of githubLogins(cfg.trust)) {
    const p = pins[login];
    if (!p || !p.checkedAt) { say('fail', `github:${login}`, p?.why ? `never read from GitHub (${p.why}): nothing trusted yet` : 'never read from GitHub: nothing trusted yet'); continue; }
    const fp = p.keys.map((k) => k.fingerprint).join(', ');
    if (p.status === 'gone') say('fail', `github:${login}`, 'no such GitHub user any more: no key trusted');
    else say(p.keys.length ? 'ok' : 'fail', `github:${login}`, p.keys.length ? `${p.keys.length} pinned signing key(s): ${fp}${p.status === 'offline' ? ` (GitHub unreachable: ${p.why})` : ''}` : 'no pinned signing key: add one on GitHub (Settings, SSH and GPG keys, as a Signing Key), then a person runs `tracegate deploy signers pin ' + login + '`');
    if (p.pending?.length) say('warn', `github:${login}`, `${p.pending.length} new key(s) on GitHub not pinned (${p.pending.map((k) => k.fingerprint).join(', ')}): a person runs \`tracegate deploy signers pin ${login}\` if they are theirs`);
    if (p.removed?.length) say('warn', `github:${login}`, `key removed on GitHub: no longer trusted (${p.removed.map((k) => k.fingerprint).join(', ')})`);
  }
  if (!t.allowedSigners) say('warn', 'signers', 'no deployers.allowedSigners: every project is off or unapproved here');
  else {
    try {
      const all = signerLines(fs.readFileSync(t.allowedSigners, 'utf8'), { allowSoftwareKeys: true });
      const sk = signerLines(fs.readFileSync(t.allowedSigners, 'utf8'));
      if (!sk.length && !t.allowSoftwareKeys) say('fail', 'signers', `${t.allowedSigners} has no security-key (sk-) signer`);
      else say(t.allowSoftwareKeys ? 'warn' : 'ok', 'signers', `${all.length} signer(s)${t.allowSoftwareKeys ? '; software keys allowed: approval is a convention, not a control' : ', security keys only'}`);
    } catch (e) { say('fail', 'signers', e.message); }
  }
  // A narrower list for one kind of decision: who may turn on auto here, or approve here.
  for (const [k, what] of [['policySigners', 'policy'], ['approvalSigners', 'approvals']]) {
    const f = t[k];
    if (!f) continue;
    try {
      const n = signerLines(fs.readFileSync(f, 'utf8'), { allowSoftwareKeys: t.allowSoftwareKeys }).length;
      const names = [...new Set(signerLines(fs.readFileSync(f, 'utf8'), { allowSoftwareKeys: t.allowSoftwareKeys }).map((l) => l.trim().split(/\s+/)[0]))];
      say(n ? 'ok' : 'fail', `signers:${what}`, n ? `${what} here only from ${names.join(', ')} (${f})` : `${f} has no usable signer: ${what === 'policy' ? 'every project is off' : 'nothing can be approved'} here`);
    } catch (e) { say('fail', `signers:${what}`, e.message); }
  }

  // Through gcloudCommand: on Windows gcloud is gcloud.cmd, which Node cannot start by name.
  const [gfile, gargs, gextra] = gcloudCommand(process.env.TRACEGATE_GCLOUD || 'gcloud', ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)']);
  const id = spawnSync(gfile, gargs, { encoding: 'utf8', timeout: 30_000, ...gextra });
  if (id.error?.code === 'ENOENT') say('warn', 'identity', 'gcloud is not installed (skip if this device deploys nowhere on Google Cloud)');
  else if (id.status === 0 && id.stdout.trim()) say('ok', 'identity', id.stdout.trim().split('\n')[0]);
  else say('fail', 'identity', 'no active gcloud account (on a VM: its service account; check the access scopes)');
  return finish(rows, o);
}

function finish(rows, o) {
  const failed = rows.filter((r) => r.level === 'fail').length;
  if (o.json) console.log(JSON.stringify({ ok: !failed, checks: rows }, null, 2));
  else console.log(failed ? `deploy doctor: ${failed} problem(s)` : 'deploy doctor: ready');
  return failed ? 1 : 0;
}
