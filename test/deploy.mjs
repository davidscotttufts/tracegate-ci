#!/usr/bin/env node
// Deploy device tests (src/deploy/): `tracegate deploy run | listen | policy | approve`.
//
// "Machines" are TRACEGATE_HOST values running the real CLI against one file:// role
// store and one directory bus. The project's "real remote" is a local bare repository;
// its deploy command is a stub script that records its arguments, environment and the
// result of its own `tracegate role check`. Signatures are real `ssh-keygen -Y` ones
// with a software ed25519 key (a security key needs a touch); the deploy device is told
// to accept software keys except in the check that proves it refuses them by default.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(PKG, 'src', 'cli.mjs');
let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

if (spawnSync('ssh-keygen', ['-?'], { encoding: 'utf8' }).error) { console.log('  (ssh-keygen not found: skipped)'); process.exit(0); }

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-deploy-')));
const P = (...a) => path.join(tmp, ...a);
const baseEnv = { ...process.env };
for (const k of Object.keys(baseEnv)) if (k.startsWith('TRACEGATE') || k.startsWith('GIT_')) delete baseEnv[k];
Object.assign(baseEnv, { HOME: P('home'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', TRACEGATE_HOOK: 'off', TRACEGATE_ROLES_TIMEOUT_MS: '20000' });
fs.mkdirSync(P('home'));
const git = (dir, ...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: baseEnv }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };

// The project's real remote, a pusher (another person merging to main), and the deploy device's checkouts.
spawnSync('git', ['init', '-q', '--bare', '-b', 'main', P('origin.git')], { env: baseEnv });
spawnSync('git', ['clone', '-q', P('origin.git'), P('pusher')], { env: baseEnv });
fs.mkdirSync(P('pusher', 'scripts'));
fs.writeFileSync(P('pusher', 'scripts', 'deploy.sh'), `#!/bin/bash
{ echo "args=$*"; echo "epoch=$TRACEGATE_ROLE_EPOCH"; echo "commit=$TRACEGATE_DEPLOY_COMMIT"; echo "head=$(git rev-parse HEAD)"; echo "owrole=$OPENWOP_DEPLOY_ROLE"; echo "unattended=\${OPENWOP_DEPLOY_UNATTENDED:-}"
  "$NODE" "$TG_CLI" role check "deployer:$TRACEGATE_DEPLOY_PROJECT" --epoch "$TRACEGATE_ROLE_EPOCH" >/dev/null 2>&1; echo "check=$?"; } >> "$DEPLOY_OUT"
exit "\${DEPLOY_EXIT_CODE:-0}"
`);
fs.writeFileSync(P('pusher', '.gitignore'), 'node_modules/\n');
git(P('pusher'), 'add', '.'); git(P('pusher'), 'commit', '-q', '-m', 'one'); git(P('pusher'), 'push', '-q', 'origin', 'HEAD:main');
const pushCommit = (m) => { git(P('pusher'), 'commit', '-q', '--allow-empty', '-m', m); git(P('pusher'), 'push', '-q', 'origin', 'HEAD:main'); return git(P('pusher'), 'rev-parse', 'HEAD'); };
const firstSha = git(P('pusher'), 'rev-parse', 'HEAD');
let tip = pushCommit('two');
for (const c of ['webapp', 'moving', 'slow', 'flip', 'gsapp', 'livey']) spawnSync('git', ['clone', '-q', P('origin.git'), P(c)], { env: baseEnv });
fs.writeFileSync(P('push.sh'), `#!/bin/sh\n[ -f "${P('moved')}" ] && exit 0\ntouch "${P('moved')}"\ngit -C "${P('pusher')}" commit -q --allow-empty -m moved && git -C "${P('pusher')}" push -q origin HEAD:main\n`);

// A person's signing key, and the deploy device's allowed signers.
spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'person', '-f', P('person')], { env: baseEnv });
spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'agent', '-f', P('agent')], { env: baseEnv });
fs.writeFileSync(P('allowed_signers'), `person@example.invalid ${fs.readFileSync(P('person.pub'), 'utf8').trim()}\n`);

const OUT = P('deploy-out.txt');
fs.mkdirSync(P('tgbin'));
fs.writeFileSync(P('tgbin', 'tracegate'), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`); fs.chmodSync(P('tgbin', 'tracegate'), 0o755);
const FENCED_PATH = `${P('tgbin')}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
const project = (name, extra = {}) => ({ checkout: P(name), install: [], command: 'bash scripts/deploy.sh',
  env: { DEPLOY_OUT: OUT, TG_CLI: CLI, NODE: process.execPath, PATH: FENCED_PATH }, ...extra });
const deviceConfig = (over = {}) => ({ device: 'tower-1', rolesStore: `file://${P('roles')}`, bus: P('bus'), pollSec: 1,
  deployers: { allowedSigners: P('allowed_signers'), allowSoftwareKeys: true }, stateDir: P('state'),
  projects: { webapp: project('webapp'), moving: project('moving', { install: [`sh ${P('push.sh')}`] }) }, ...over });
const writeDevice = (c = deviceConfig()) => fs.writeFileSync(P('deploy.json'), JSON.stringify(c));
writeDevice();

// The deploy device runs the CLI with its deploy.json; a person or another machine without one.
const device = (args, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: tmp, env: { ...baseEnv, TRACEGATE_DEPLOY_CONFIG: P('deploy.json'), ...extra }, encoding: 'utf8', timeout: 120_000 });
const person = (host, args, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: tmp,
  env: { ...baseEnv, TRACEGATE_HOST: host, TRACEGATE_ROLES_STORE: `file://${P('roles')}`, TRACEGATE_BUS: P('bus'),
    TRACEGATE_DEPLOY_CONFIG: P('none.json'), TRACEGATE_DEPLOY_SIGNING_KEY: P('person'), ...extra }, encoding: 'utf8', timeout: 60_000 });
const deployed = () => { try { return fs.readFileSync(OUT, 'utf8'); } catch { return ''; } };
const reset = () => fs.rmSync(OUT, { force: true });
const why = (r) => `exit ${r.status}: ${(r.stderr || '').trim().split('\n').slice(-2).join(' | ')}`;

// ── the pool: only a registered deploy device deploys ──────────────────────────
let r = device(['deploy', 'run', 'webapp']);
check('pool: a device that is not in the pool never deploys (exit 11)', r.status === 11 && /not in the pool/.test(r.stderr) && deployed() === '', why(r));
person('laptop', ['pool', 'device', 'set', 'tower-1', '--capabilities', 'deploy']);

// ── policy: off by default, signed by a person, verified on the device ─────────
reset();
r = device(['deploy', 'run', 'webapp']);
check('policy: a project with no policy is off (exit 8) and nothing deploys', r.status === 8 && deployed() === '' && /off until a person sets one/.test(r.stderr), why(r));
r = person('laptop', ['deploy', 'policy', 'set', 'webapp', 'auto'], { TRACEGATE_DEPLOY_SIGNING_KEY: P('agent') });
check('policy: setting it signs with the given key', r.status === 0, why(r));
r = device(['deploy', 'run', 'webapp']);
check('policy: an entry signed by a key that is not an allowed signer counts as off', r.status === 8 && /not validly signed/.test(r.stderr) && deployed() === '', why(r));
// A store write without a signature (an agent with store access) is not a policy.
{
  const f = fs.readdirSync(P('roles')).find((n) => n.includes('deploy-policy'));
  check('policy: the policy lives in the role store, beside the pool', !!f);
}
r = person('laptop', ['deploy', 'policy', 'set', 'webapp', 'auto', '--reason', 'tower live']);
check('policy: a person sets webapp to auto with their key', r.status === 0, why(r));
writeDevice(deviceConfig({ deployers: { allowedSigners: P('allowed_signers') } }));
r = device(['deploy', 'run', 'webapp']);
check('policy: by default only security-key (sk-) signers count; a software key is off', r.status === 8 && /sk-/.test(r.stderr) && deployed() === '', why(r));
writeDevice();

// ── run: the fetched tip, the role, the epoch, the bus ─────────────────────────
reset();
r = device(['deploy', 'run', 'webapp', '--', '--preflight-only']);
let out = deployed();
check('run: auto deploys the tip of origin/main', r.status === 0 && out.includes(`commit=${tip}`) && out.includes(`head=${tip}`), `${why(r)} ${out}`);
check('run: the allowed argument reaches the command', out.includes('args=--preflight-only'), out);
check('run: OPENWOP_DEPLOY_ROLE names deployer:<project> for openwop-app\'s deploy-role.sh', out.includes('owrole=deployer:webapp'), out);
check("run: the command gets TRACEGATE_ROLE_EPOCH and its own `role check` passes", /epoch=\d+/.test(out) && out.includes('check=0'), out);
check('run: the checkout is detached at the tip', git(P('webapp'), 'rev-parse', 'HEAD') === tip && spawnSync('git', ['-C', P('webapp'), 'symbolic-ref', '-q', 'HEAD'], { env: baseEnv }).status !== 0);
r = person('laptop', ['role', 'status', 'deployer:webapp', '--json']);
check('run: the role is released after the deploy', r.status === 0 && JSON.parse(r.stdout).record?.holder === null, r.stdout.slice(0, 200));
r = person('laptop', ['bus', 'status', '--json']);
{ const ev = r.status === 0 ? JSON.parse(r.stdout).events : [];
  check('run: start and end go to the bus', ev.some((e) => e.kind === 'start' && e.work === 'deploy' && e.target === 'webapp') && ev.some((e) => e.kind === 'end' && e.work === 'deploy' && /deployed exit 0/.test(e.result ?? '')), JSON.stringify(ev).slice(0, 300)); }

// ── run: only the tip ───────────────────────────────────────────────────────────
reset();
r = device(['deploy', 'run', 'webapp', '--sha', firstSha]);
check('tip: a commit that is not the tip of origin/main is refused (exit 10), nothing runs', r.status === 10 && /is not the tip/.test(r.stderr) && deployed() === '', why(r));
person('laptop', ['deploy', 'policy', 'set', 'moving', 'auto']);
fs.rmSync(P('moved'), { force: true }); reset();
r = device(['deploy', 'run', 'moving']);
check('tip: main moving during the install stops the deploy (exit 10) before the command', r.status === 10 && /during the install/.test(r.stderr) && deployed() === '', why(r));
tip = git(P('pusher'), 'rev-parse', 'HEAD');

// ── arguments: a fixed allowlist, and three that are never allowed ──────────────
reset();
r = device(['deploy', 'run', 'webapp', '--', '--no-canary']);
check('args: --no-canary is refused (exit 2), nothing runs', r.status === 2 && /never allowed/.test(r.stderr) && deployed() === '', why(r));
r = device(['deploy', 'run', 'webapp', '--', '--allow-unverified-live']);
check('args: --allow-unverified-live is refused', r.status === 2 && deployed() === '', why(r));
r = device(['deploy', 'run', 'webapp', '--', '--skip-certify']);
check('args: --skip-certify is refused', r.status === 2 && deployed() === '', why(r));
r = device(['deploy', 'run', 'webapp', '--', '--something-else']);
check('args: an argument not on the list is refused', r.status === 2 && /not an allowed argument/.test(r.stderr) && deployed() === '', why(r));
r = device(['deploy', 'run', 'webapp', '--', '--backend-only;touch', P('pwned')]);
check('args: shell text is refused, never evaluated', r.status === 2 && !fs.existsSync(P('pwned')), why(r));
writeDevice(deviceConfig({ projects: { webapp: project('webapp', { args: ['--preflight-only', '--no-canary'] }) } }));
r = device(['deploy', 'run', 'webapp', '--', '--no-canary']);
check('args: a config that lists --no-canary is refused as a whole', r.status === 2 && /can never be allowed/.test(r.stderr) && deployed() === '', why(r));
writeDevice();

// ── ask: a signed approval of exactly this commit, used once ───────────────────
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'ask']);
reset();
r = device(['deploy', 'run', 'webapp']);
check('ask: no approval, no deploy (exit 9)', r.status === 9 && /no approval/.test(r.stderr) && deployed() === '', why(r));
const approved = tip;
r = person('laptop', ['deploy', 'approve', 'webapp', approved, '--reason', 'release 1']);
check('ask: a person approves commit A', r.status === 0, why(r));
tip = pushCommit('three');
r = device(['deploy', 'run', 'webapp']);
check('ask: main moved after approving A: B is never deployed on A\'s approval (exit 9, says so)', r.status === 9 && /main moved since the approval/.test(r.stderr) && deployed() === '', why(r));
r = person('laptop', ['deploy', 'approve', 'webapp', tip], { TRACEGATE_DEPLOY_SIGNING_KEY: P('agent') });
r = device(['deploy', 'run', 'webapp']);
check('ask: an approval signed by a key that is not an allowed signer is no approval', r.status === 9 && /does not verify/.test(r.stderr) && deployed() === '', why(r));
r = person('laptop', ['deploy', 'approve', 'webapp', tip]);
r = device(['deploy', 'run', 'webapp']);
check('ask: an approval of exactly the tip deploys it', r.status === 0 && deployed().includes(`commit=${tip}`), why(r));
reset();
r = device(['deploy', 'run', 'webapp']);
check('ask: an approval is used up by the deploy it allowed', r.status === 9 && deployed() === '', why(r));
r = person('laptop', ['deploy', 'approve', 'webapp', tip, '--ttl', '1s']);
sleep(1500);
r = device(['deploy', 'run', 'webapp']);
check('ask: an expired approval is no approval', r.status === 9 && deployed() === '', why(r));
r = person('laptop', ['deploy', 'approve', 'webapp', 'HEAD']);
check('ask: an approval names a full commit, never a ref', r.status === 2, why(r));
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'auto']);

// ── role and deploy target ──────────────────────────────────────────────────────
r = person('mac-b', ['role', 'claim', 'deployer:webapp']);
reset();
r = device(['deploy', 'run', 'webapp']);
check('role: deployer:webapp held by another device: skipped (exit 3), nothing runs', r.status === 3 && deployed() === '', why(r));
person('mac-b', ['role', 'release', 'deployer:webapp']);
person('laptop', ['pool', 'device', 'set', 'tower-1', '--capabilities', 'deploy']);
person('laptop', ['pool', 'device', 'set', 'tower-2', '--capabilities', 'deploy']);
person('laptop', ['deploy-target', 'set', 'webapp', 'tower-2']);
r = device(['deploy', 'run', 'webapp']);
check('target: a device the deploy target does not list: skipped (exit 7), nothing runs', r.status === 7 && deployed() === '', why(r));
person('laptop', ['deploy-target', 'set', 'webapp', 'tower-1']);
person('laptop', ['pool', 'device', 'set', 'tower-1', '--capabilities', 'gate,deploy']);
r = device(['deploy', 'run', 'webapp']);
check('gate: a device registered with the gate capability never deploys (exit 11)', r.status === 11 && /never runs pull-request code/.test(r.stderr) && deployed() === '', why(r));
r = device(['deploy', 'listen', '--once']);
check('gate: ...and never listens for deploys', r.status === 11, why(r));
person('laptop', ['pool', 'device', 'set', 'tower-1', '--capabilities', 'deploy']);

// ── listen: a request names a project and nothing else ─────────────────────────
tip = pushCommit('for-listen');
reset();
person('mac-b', ['bus', 'note', '--to', 'tower-1', '--text', `deploy-request webapp ${firstSha}`]);
person('mac-b', ['bus', 'note', '--to', 'tower-2', '--text', 'deploy-request webapp']);
r = device(['deploy', 'listen', '--once', '--catch-up']);
check('listen: a request carrying a commit (or anything else) is ignored', r.status === 0 && deployed() === '' && /nothing else/.test(r.stderr), why(r));
check('listen: each poll leaves the device\'s sign of life on the bus (presence/<device>.json)', fs.existsSync(P('bus', 'presence', 'tower-1.json')) && JSON.parse(fs.readFileSync(P('bus', 'presence', 'tower-1.json'), 'utf8')).role === 'listener');
r = person('mac-b', ['deploy', 'request', 'webapp', '--to', 'tower-1']);
person('mac-c', ['deploy', 'request', 'webapp', '--to', 'tower-1']);
r = device(['deploy', 'listen', '--once', '--catch-up']);
check("listen: two requests for one project in a pass are ONE deploy of main's tip", r.status === 0 && deployed().includes(`commit=${tip}`) && deployed().split('commit=').length === 2, `${why(r)} ${deployed()}`);
r = person('mac-b', ['bus', 'status', '--json', '--n', '50']);
{ const ev = JSON.parse(r.stdout).events;
  check('listen: the result goes back to each requester', ['mac-b', 'mac-c'].every((h) => ev.some((e) => e.kind === 'note' && e.to === h && /^deploy-result webapp [0-9a-f]{12} deployed exit 0/.test(e.text))), r.stdout.slice(-400)); }
reset();
person('mac-b', ['deploy', 'request', 'webapp', '--to', 'tower-1']);
r = device(['deploy', 'listen', '--once']);
check('listen: a restarted listener still answers requests that came while it was down', /request from mac-b/.test(r.stderr), why(r));
check('listen: a request for a tip this device already deployed does not redeploy it', r.status === 0 && deployed() === '', `${why(r)} ${deployed()}`);
r = person('mac-b', ['bus', 'status', '--json', '--n', '50']);
check('listen: ...and says so to the requester', JSON.parse(r.stdout).events.some((e) => e.kind === 'note' && e.to === 'mac-b' && /^deploy-result webapp [0-9a-f]{12} unchanged exit 0/.test(e.text)), r.stdout.slice(-300));
reset();
r = device(['deploy', 'listen', '--once', '--catch-up']);
check('listen: a request is handled once, even with --catch-up', r.status === 0 && deployed() === '', why(r));
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'off']);
person('mac-b', ['deploy', 'request', 'webapp', '--to', 'tower-1']);
r = device(['deploy', 'listen', '--once', '--catch-up']);
check('listen: a request for a project whose policy is off deploys nothing', r.status === 0 && deployed() === '', why(r));
r = device(['deploy', 'listen', '--print-unit']);
{ const stop = Number(/TimeoutStopSec=(\d+)/.exec(r.stdout)?.[1]);
  check('listen: --print-unit prints a systemd unit whose stop timeout outlasts maxMin + stopGraceMin', r.status === 0 && /ExecStart=.* deploy listen/.test(r.stdout) && /KillMode=mixed/.test(r.stdout) && stop > (90 + 30) * 60, r.stdout); }

// ── review fixes: rollback, reuse, signer names, numeric flags ─────────────────
const { openStore } = await import('../src/role/stores.mjs');
const roleStore = openStore(`file://${P('roles')}`);
const storeEdit = (key, fn) => { const { gen, data } = roleStore.read(key); if (!roleStore.write(key, gen, fn(structuredClone(data)))) throw new Error('lost a race'); };
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'auto']);
const oldAuto = structuredClone(roleStore.read('@deploy-policy').data.projects.webapp);
sleep(20);
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'off']);
r = device(['deploy', 'run', 'webapp']);
check('rollback: a signed off is accepted (exit 8)', r.status === 8, why(r));
storeEdit('@deploy-policy', (d) => { d.projects.webapp = oldAuto; return d; });
reset();
r = device(['deploy', 'run', 'webapp']);
check('rollback: an older signed auto put back after a signed off is refused (off)', r.status === 8 && /rollback/.test(r.stderr) && deployed() === '', why(r));
storeEdit('@deploy-policy', (d) => { delete d.projects.webapp; return d; });
r = device(['deploy', 'run', 'webapp']);
check('rollback: a vanished entry is off', r.status === 8 && /last accepted/.test(r.stderr) && deployed() === '', why(r));

person('laptop', ['deploy', 'policy', 'set', 'webapp', 'ask']);
tip = pushCommit('reuse');
person('laptop', ['deploy', 'approve', 'webapp', tip]);
reset();
r = device(['deploy', 'run', 'webapp']);
check('reuse: the approval deploys its commit once', r.status === 0 && deployed().includes(`commit=${tip}`), why(r));
storeEdit('@deploy-approvals', (d) => { for (const x of d.approvals) delete x.usedAt; return d; });
reset();
r = device(['deploy', 'run', 'webapp']);
check('reuse: deleting usedAt in the store does not revive a used approval', r.status === 9 && /already used/.test(r.stderr) && deployed() === '', why(r));

person('laptop', ['deploy', 'policy', 'set', 'webapp', 'auto']);
fs.writeFileSync(P('allowed_signers_named'), `sk-person ${fs.readFileSync(P('person.pub'), 'utf8').trim()}\n`);
writeDevice(deviceConfig({ deployers: { allowedSigners: P('allowed_signers_named') } }));
r = device(['deploy', 'run', 'webapp']);
check('signers: a principal named sk-… with a software key is not a security key', r.status === 8 && /sk-/.test(r.stderr), why(r));
{ const { SK_ED25519, signerLines } = await import('../src/deploy/sign.mjs');
  check('signers: the key type is read after the principals and options', signerLines('sk-d ssh-ed25519 AAAA').length === 0
    && signerLines(`d namespaces="a b" ${SK_ED25519} AAAA`).length === 1 && signerLines(`d cert-authority ${SK_ED25519} AAAA`).length === 0); }
writeDevice();

// ── narrower signers: a device's owner keeps auto and approvals there to themselves ──
spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'owner', '-f', P('owner')], { env: baseEnv });
fs.writeFileSync(P('owner_signers'), `owner@example.invalid ${fs.readFileSync(P('owner.pub'), 'utf8').trim()}\n`);
const owned = () => deviceConfig({ deployers: { allowedSigners: P('allowed_signers'), policySigners: P('owner_signers'), approvalSigners: P('owner_signers'), allowSoftwareKeys: true } });
const owner = (args) => person('owner-pc', args, { TRACEGATE_DEPLOY_SIGNING_KEY: P('owner') });
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'ask']);
writeDevice(owned());
tip = pushCommit('owned');
reset();
r = device(['deploy', 'run', 'webapp']);
check("owner: a policy the device's owner did not sign is off there (exit 8)", r.status === 8 && /for this device/.test(r.stderr) && deployed() === '', why(r));
r = owner(['deploy', 'policy', 'cosign', 'webapp']);
check('owner: the owner co-signs the same policy entry', r.status === 0 && roleStore.read('@deploy-policy').data.projects.webapp.cosigns?.length === 1, why(r));
r = owner(['deploy', 'policy', 'cosign', 'webapp']);
r = person('laptop', ['deploy', 'policy', 'show', 'webapp', '--json']);
check('owner: policy show --json names the co-signers', (() => { try { return JSON.parse(r.stdout)[0].cosignedBy.length === 1; } catch { return false; } })(), r.stdout.slice(0, 300));
check('owner: ...once (a second co-sign by the same key adds nothing)', r.status === 0 && roleStore.read('@deploy-policy').data.projects.webapp.cosigns.length === 1, why(r));
person('laptop', ['deploy', 'approve', 'webapp', tip]);
reset();
r = device(['deploy', 'run', 'webapp']);
check("owner: ...then ask holds there, and another person's approval is not enough (exit 9)", r.status === 9 && deployed() === '', why(r));
r = owner(['deploy', 'approve', 'webapp', tip]);
reset();
r = device(['deploy', 'run', 'webapp']);
check("owner: the owner's own approval deploys", r.status === 0 && deployed().includes(`commit=${tip}`), why(r));
writeDevice();
tip = pushCommit('elsewhere');
person('laptop', ['deploy', 'approve', 'webapp', tip]);
reset();
r = device(['deploy', 'run', 'webapp']);
check("owner: a device without narrower lists still takes the other person's policy and approval", r.status === 0 && deployed().includes(`commit=${tip}`), why(r));
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'auto']);
writeDevice(owned());
tip = pushCommit('new-mode');
reset();
r = device(['deploy', 'run', 'webapp']);
check("owner: a new mode drops the co-signatures, so auto without the owner's signature is off there", r.status === 8 && !roleStore.read('@deploy-policy').data.projects.webapp.cosigns && deployed() === '', why(r));
r = person('laptop', ['deploy', 'policy', 'cosign', 'nosuch']);
check('owner: co-signing a project with no policy is refused', r.status !== 0 && /no policy to co-sign/.test(r.stderr), why(r));
writeDevice();

// ── GitHub signers: "github:<login>" keys, pinned on first use; a new key needs a person's pin ──
{
  const { verdict } = await import('../hooks/lease-guard.mjs');
  const gs = await import('../src/deploy/github-signers.mjs');
  for (const k of ['gh1', 'gh2']) spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', k, '-f', P(k)], { env: baseEnv });
  const pub = (k) => fs.readFileSync(P(`${k}.pub`), 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
  const fpOf = (k) => gs.parseKey(pub(k)).fingerprint;
  fs.mkdirSync(P('ghkeys'));
  const onGitHub = (...ks) => fs.writeFileSync(P('ghkeys', 'octo-dev.json'), JSON.stringify(ks.map((k, i) => ({ id: i + 1, key: pub(k), title: k }))));
  const offline = () => fs.rmSync(P('ghkeys', 'octo-dev.json'), { force: true });
  const GH = { TRACEGATE_GITHUB_KEYS_DIR: P('ghkeys') };
  const ghDevice = (args) => device(args, GH);
  const signAs = (k, args) => person('gh-pc', args, { TRACEGATE_DEPLOY_SIGNING_KEY: P(k) });
  const pins = () => { try { return JSON.parse(fs.readFileSync(P('state', 'github-signers.json'), 'utf8'))['octo-dev'] ?? null; } catch { return null; } };
  const pinned = () => (pins()?.keys ?? []).map((k) => k.fingerprint);
  const doctorRows = () => { const d = ghDevice(['deploy', 'doctor', '--json']); try { return JSON.parse(d.stdout).checks.filter((c) => c.what === 'github:octo-dev'); } catch { return []; } };

  check('github: login rules (letters, digits, single inner hyphens, 1-39)', ['octo-dev', 'a', 'A1-b2', 'x'.repeat(39)].every((l) => gs.LOGIN.test(l))
    && ['-octo', 'octo-', 'oc--to', 'oc_to', 'x'.repeat(40), '', 'a b'].every((l) => !gs.LOGIN.test(l)));
  for (const bad of ['github:-octo', 'github:oc--to', 'github:', 'relative/path']) {
    writeDevice(deviceConfig({ deployers: { allowedSigners: P('allowed_signers'), approvalSigners: [bad], allowSoftwareKeys: true } }));
    reset();
    r = ghDevice(['deploy', 'run', 'webapp']);
    check(`github: a bad signer entry ${JSON.stringify(bad)} is refused by the config`, r.status !== 0 && /deployers\.approvalSigners/.test(r.stderr) && deployed() === '', why(r));
  }

  // a. First use pins what GitHub lists; a policy co-signed by that key counts, end to end.
  writeDevice(deviceConfig({ deployers: { allowedSigners: P('allowed_signers'), policySigners: ['github:octo-dev'], approvalSigners: ['github:octo-dev', P('allowed_signers')], allowSoftwareKeys: true } }));
  onGitHub('gh1');
  r = ghDevice(['deploy', 'signers', 'show', '--json']);
  check('github: first use pins the keys GitHub lists', r.status === 0 && pinned().join() === fpOf('gh1') && !!pins()?.pinnedAt, why(r));
  r = signAs('gh1', ['deploy', 'policy', 'cosign', 'webapp']);
  tip = pushCommit('gh-first');
  reset();
  r = ghDevice(['deploy', 'run', 'webapp']);
  check('github: a policy co-signed by a pinned GitHub key deploys (ssh-keygen verify, principal <login>@github)', r.status === 0 && deployed().includes(`commit=${tip}`), why(r));
  r = ghDevice(['deploy', 'doctor', '--json']);
  check('github: doctor names the signer as octo-dev@github and lists its pinned fingerprint', (() => { try { const c = JSON.parse(r.stdout).checks; return c.some((x) => x.what === 'webapp: policy' && /octo-dev@github/.test(x.detail)) && c.some((x) => x.what === 'github:octo-dev' && x.level === 'ok' && x.detail.includes(fpOf('gh1'))); } catch { return false; } })(), r.stdout.slice(0, 400));

  // b. A key added on GitHub after the pin is not trusted until a person pins it.
  r = signAs('gh2', ['deploy', 'policy', 'set', 'webapp', 'auto', '--reason', 'gh2']);
  onGitHub('gh1', 'gh2');
  tip = pushCommit('gh-new-key');
  reset();
  r = ghDevice(['deploy', 'run', 'webapp']);
  check('github: a key added on GitHub after the pin is not trusted (policy off, exit 8)', r.status === 8 && deployed() === '' && pinned().join() === fpOf('gh1') && pins()?.pending?.length === 1, why(r));
  check('github: doctor says the new key is waiting for `signers pin`', doctorRows().some((c) => c.level === 'warn' && /1 new key\(s\) on GitHub not pinned/.test(c.detail) && /signers pin octo-dev/.test(c.detail)));

  // c. GitHub unreachable: the pin, never more.
  offline();
  reset();
  r = ghDevice(['deploy', 'run', 'webapp']);
  check('github: offline does not widen trust (the unpinned key still counts for nothing)', r.status === 8 && deployed() === '' && /unreachable/.test(r.stderr), why(r));
  r = ghDevice(['deploy', 'signers', 'pin', 'octo-dev']);
  check('github: pinning while GitHub is unreachable is refused, and pins nothing', r.status !== 0 && /nothing pinned/.test(r.stderr) && pinned().join() === fpOf('gh1'), why(r));

  // d. A person pins: the new key is trusted.
  onGitHub('gh1', 'gh2');
  r = ghDevice(['deploy', 'signers', 'pin', 'nosuch-login']);
  check('github: pinning a login the device does not name is refused', r.status !== 0 && /not in this device's signer lists/.test(r.stderr), why(r));
  r = ghDevice(['deploy', 'signers', 'pin', '--all']);
  check('github: `signers pin --all` trusts every key GitHub lists now', r.status === 0 && pinned().sort().join() === [fpOf('gh1'), fpOf('gh2')].sort().join(), why(r));
  reset();
  r = ghDevice(['deploy', 'run', 'webapp']);
  check('github: ...and a policy signed by the newly pinned key deploys', r.status === 0 && deployed().includes(`commit=${tip}`), why(r));

  // e. A key GitHub stops listing is untrusted at once.
  onGitHub('gh1');
  tip = pushCommit('gh-removed');
  reset();
  r = ghDevice(['deploy', 'run', 'webapp']);
  check('github: a key removed on GitHub is untrusted at once (exit 8)', r.status === 8 && deployed() === '' && pinned().join() === fpOf('gh1'), why(r));
  check('github: doctor says the removed key is no longer trusted', doctorRows().some((c) => c.level === 'warn' && /key removed on GitHub: no longer trusted/.test(c.detail) && c.detail.includes(fpOf('gh2'))));
  onGitHub('gh1', 'gh2');
  r = ghDevice(['deploy', 'signers', 'show', '--json']);
  check('github: ...and a removed key that comes back needs a new pin', (() => { try { const x = JSON.parse(r.stdout)[0]; return x.keys.length === 1 && x.pending.length === 1; } catch { return false; } })(), r.stdout.slice(0, 300));

  // f. Offline uses the pin.
  r = signAs('gh1', ['deploy', 'policy', 'set', 'webapp', 'auto', '--reason', 'gh1']);
  offline();
  reset();
  r = ghDevice(['deploy', 'run', 'webapp']);
  check('github: GitHub unreachable: the pinned key still counts, and the run says so', r.status === 0 && deployed().includes(`commit=${tip}`) && /using the 1 pinned key/.test(r.stderr), why(r));

  // Pure rules, directly.
  const k1 = gs.parseKey(pub('gh1')); const k2 = gs.parseKey(pub('gh2'));
  const first = gs.reconcile(undefined, { ok: true, keys: [k1] });
  const later = gs.reconcile(first, { ok: true, keys: [k2] });
  check('github: reconcile drops a vanished key and holds a new one', later.keys.length === 0 && later.pending[0]?.fingerprint === k2.fingerprint && later.removed[0]?.fingerprint === k1.fingerprint);
  const off = gs.reconcile(undefined, { ok: false, why: 'x' });
  check('github: an offline first use pins nothing (first use is the first successful read)', off.keys.length === 0 && !off.checkedAt && gs.reconcile(off, { ok: true, keys: [k1] }).keys.length === 1);
  check('github: a user GitHub no longer has keeps no key', gs.reconcile(first, { ok: false, gone: true }).keys.length === 0);
  check('hook: an agent cannot run `deploy signers pin`, but can `deploy signers show`', !!verdict('npx tracegate deploy signers pin octo-dev', { env: {} }) && !!verdict('tracegate deploy signers pin --all', { env: {} }) && !verdict('tracegate deploy signers show', { env: {} }));
  writeDevice();
}

for (const v of ['abc', '0', '-1']) {
  r = device(['deploy', 'run', 'webapp', '--wait-min', v]);
  check(`flags: --wait-min ${v} is refused (exit 2)`, r.status === 2 && /above 0/.test(r.stderr), why(r));
}
r = device(['deploy', 'run', 'webapp', '--wait-min']);
check('flags: --wait-min without a value is refused', r.status === 2, why(r));

// ── the policy is read again right before the command ─────────────────────────
person('laptop', ['deploy', 'policy', 'set', 'flip', 'auto']);
writeDevice(deviceConfig({ projects: { webapp: project('webapp'), flip: project('flip', {
  install: ['"$NODE" "$TG_CLI" deploy policy set flip off >/dev/null 2>&1'],
  env: { DEPLOY_OUT: OUT, TG_CLI: CLI, NODE: process.execPath, PATH: FENCED_PATH, TRACEGATE_DEPLOY_SIGNING_KEY: P('person') } }) } }));
reset();
r = device(['deploy', 'run', 'flip']);
check('policy: turned off while the deploy prepared: it stops before the command (exit 8)', r.status === 8 && /changed while this deploy prepared/.test(r.stderr) && deployed() === '', why(r));
r = person('laptop', ['role', 'status', 'deployer:flip', '--json']);
check('policy: ...and the role is released', JSON.parse(r.stdout).record?.holder === null, r.stdout.slice(0, 200));

// ── a stop or the time limit never kills a deploy mid-canary ──────────────────
const SLOW_OUT = P('slow-out.txt');
const slow = (command, maxMin, stopGraceMin) => {
  writeDevice(deviceConfig({ projects: { slow: project('slow', { command, maxMin, stopGraceMin }) } }));
  fs.rmSync(SLOW_OUT, { force: true });
};
const slowLog = () => { try { return fs.readFileSync(SLOW_OUT, 'utf8'); } catch { return ''; } };
person('laptop', ['deploy', 'policy', 'set', 'slow', 'auto']);
const trapped = (body) => `trap 'echo term >> ${SLOW_OUT}' TERM; echo started >> ${SLOW_OUT}; ${body}`;
slow(trapped(`sleep 2; echo done >> ${SLOW_OUT}`), 0.01, 0.15);
r = device(['deploy', 'run', 'slow']);
check('stop: past maxMin the deploy is not killed: it finishes inside the grace (exit 0)', r.status === 0 && /done/.test(slowLog()) && !/term/.test(slowLog()) && /NOT killed/.test(r.stderr), `${why(r)} ${slowLog()}`);
slow(trapped(`sleep 60 & echo $! > ${P('bg.pid')}; sleep 30`), 0.01, 0.02);
const t0 = Date.now();
r = device(['deploy', 'run', 'slow']);
{ const bg = Number(fs.readFileSync(P('bg.pid'), 'utf8')); let alive = true; try { process.kill(bg, 0); } catch { alive = false; }
  check('stop: once the grace runs out, the whole process group is stopped (exit 124)', r.status === 124 && !alive && Date.now() - t0 < 55_000, `${why(r)} alive=${alive}`); }
r = person('laptop', ['role', 'status', 'deployer:slow', '--json']);
check('stop: the role is released after the group has exited', JSON.parse(r.stdout).record?.holder === null, r.stdout.slice(0, 300));
slow(trapped(`sleep 3; echo done >> ${SLOW_OUT}`), 5, 0.3);
{ const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [CLI, 'deploy', 'run', 'slow'], { cwd: tmp, env: { ...baseEnv, TRACEGATE_DEPLOY_CONFIG: P('deploy.json') }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((res) => child.once('exit', (c) => res(c)));
  for (let i = 0; i < 200 && !/started/.test(slowLog()); i++) await new Promise((res) => setTimeout(res, 50));
  child.kill('SIGTERM');
  const code = await exited;
  check('stop: SIGTERM during the deploy lets it finish; the deploy itself never sees the signal', code === 0 && /done/.test(slowLog()) && !/term/.test(slowLog()) && /SIGTERM received/.test(err), `exit ${code} ${slowLog()} ${err.slice(-300)}`); }
writeDevice();

// ── a large gs:// bus: the listener reads only what is new ────────────────────
fs.writeFileSync(P('gcloud'), `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
const root = process.env.FAKE_GCS; const a = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'calls'), JSON.stringify(a) + '\\n');
const loc = (u) => path.join(root, u.replace(/^gs:\\/\\//, '').replace(/#\\d+$/, ''));
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const miss = () => { process.stderr.write('One or more URLs matched no objects (404)'); process.exit(1); };
if (a[0] === 'storage' && a[1] === 'ls' && process.env.FAKE_LS_FAIL) { process.stderr.write('ServiceException: 503 backend unavailable'); process.exit(1); }
if (a[0] === 'storage' && a[1] === 'cat' && process.env.FAKE_CAT_FAIL && a[2].includes('/events/')) { process.stderr.write('ServiceException: 503 backend unavailable'); process.exit(1); }
if (a[0] === 'storage' && a[1] === 'ls') { let n; try { n = fs.readdirSync(loc(a[2])).sort(); } catch { miss(); } for (const f of n) console.log(a[2].replace(/\\/?$/, '/') + f); process.exit(0); }
if (a[0] === 'storage' && a[1] === 'cat') { sleep(Number(process.env.FAKE_CAT_MS || 0)); const f = loc(a[2]); if (!fs.existsSync(f)) miss(); process.stdout.write(fs.readFileSync(f)); process.exit(0); }
if (a[0] === 'storage' && a[1] === 'objects') { const f = loc(a[3]); if (!fs.existsSync(f)) miss(); console.log(fs.readFileSync(f + '.gen', 'utf8')); process.exit(0); }
if (a[0] === 'storage' && a[1] === 'cp') { const f = loc(a[3]); const m = /--if-generation-match=(\\d+)/.exec(a.join(' ')); const cur = fs.existsSync(f) ? Number(fs.readFileSync(f + '.gen', 'utf8')) : 0;
  if (m && Number(m[1]) !== cur) { process.stderr.write('412 precondition failed'); process.exit(1); }
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, fs.readFileSync(0)); fs.writeFileSync(f + '.gen', String(cur + 1)); process.exit(0); }
process.stderr.write('unexpected'); process.exit(2);
`);
fs.chmodSync(P('gcloud'), 0o755);
fs.mkdirSync(P('gcs', 'my-bucket', 'bus', 'events'), { recursive: true });
for (let i = 0; i < 300; i++) fs.writeFileSync(P('gcs', 'my-bucket', 'bus', 'events', `20261231T00${String(i).padStart(4, '0')}Z-old-${i}.json`), JSON.stringify({ at: '2026-12-31T00:00:00Z', host: 'old', kind: 'note', to: 'tower-9', text: 'hello' }));
const GS_BUS = 'gs://my-bucket/bus';
const gsEnv = { TRACEGATE_GCLOUD: P('gcloud'), FAKE_GCS: P('gcs'), FAKE_CAT_MS: '60', TRACEGATE_BUS_TIMEOUT_MS: '5000' };
writeDevice(deviceConfig({ bus: GS_BUS, stateDir: P('state-gs'), projects: { gsapp: project('gsapp') } }));
person('laptop', ['deploy', 'policy', 'set', 'gsapp', 'auto']);
r = device(['deploy', 'listen', '--once'], gsEnv);
check('gs bus: a listener starting on 300 events lists them once and reads none', r.status === 0 && !/unavailable/.test(r.stderr)
  && fs.readFileSync(P('gcs', 'calls'), 'utf8').split('\n').filter((l) => l.includes('"cat"') && l.includes('/events/')).length === 0, why(r));
person('mac-b', ['deploy', 'request', 'gsapp', '--to', 'tower-1'], { ...gsEnv, TRACEGATE_BUS: GS_BUS });
fs.writeFileSync(P('gcs', 'calls'), '');
reset();
r = device(['deploy', 'listen', '--once'], gsEnv);
{ const cats = fs.readFileSync(P('gcs', 'calls'), 'utf8').split('\n').filter((l) => l.includes('"cat"') && l.includes('/events/')).length;
  check('gs bus: the next pass reads only the new request, and deploys', r.status === 0 && deployed().includes('commit=') && cats === 1 && !/unavailable/.test(r.stderr), `${why(r)} cats=${cats}`); }
writeDevice();

// ── review round 3: A–F ─────────────────────────────────────────────────────────
const busNotes = (to) => { const x = person('mac-b', ['bus', 'status', '--json', '--n', '80']); return JSON.parse(x.stdout).events.filter((e) => e.kind === 'note' && e.to === to).map((e) => e.text); };

// B. A failed read of an event is retried, never lost.
tip = pushCommit('gs-retry');
person('mac-b', ['deploy', 'request', 'gsapp', '--to', 'tower-1'], { ...gsEnv, TRACEGATE_BUS: GS_BUS });
writeDevice(deviceConfig({ bus: GS_BUS, stateDir: P('state-gs'), projects: { gsapp: project('gsapp') } }));
reset();
r = device(['deploy', 'listen', '--once'], { ...gsEnv, FAKE_CAT_FAIL: '1' });
check('read failure: a request whose read failed deploys nothing and is not marked seen', r.status === 0 && deployed() === '' && /trying it again next poll/.test(r.stderr), why(r));
r = device(['deploy', 'listen', '--once'], gsEnv);
check('read failure: ...and the next poll reads it and deploys', r.status === 0 && deployed().includes(`commit=${tip}`), `${why(r)} ${deployed()}`);

// C. A first start whose listing failed saves nothing; an old request is answered "expired".
writeDevice(deviceConfig({ bus: GS_BUS, stateDir: P('state-c'), projects: { gsapp: project('gsapp') } }));
r = device(['deploy', 'listen', '--once'], { ...gsEnv, FAKE_LS_FAIL: '1' });
check('first start: a failed listing saves no state, so the backlog is still skipped later', r.status === 0 && !fs.existsSync(P('state-c', 'listen-seen.json')), why(r));
writeDevice();
tip = pushCommit('old-request');
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'auto']);
fs.writeFileSync(P('bus', 'events', `20000101T000000000Z-mac-b-0ld001.json`), JSON.stringify({ at: new Date(Date.now() - 2 * 3600_000).toISOString(), host: 'mac-b', kind: 'note', to: 'tower-1', text: 'deploy-request webapp' }));
reset();
r = device(['deploy', 'listen', '--once']);
check('expired: a request older than requestMaxAgeMin deploys nothing', r.status === 0 && deployed() === '' && /older than 60 min/.test(r.stderr), why(r));
check('expired: ...and the requester is told', busNotes('mac-b').some((t) => /^deploy-result webapp - expired/.test(t)));

// A. The listener records an "off" even when no deploy ran after it.
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'auto']);
const autoA = structuredClone(roleStore.read('@deploy-policy').data.projects.webapp);
sleep(20);
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'off']);
writeDevice(deviceConfig({ stateDir: P('state-a') }));
r = device(['deploy', 'listen', '--once']);
check('listener policy: a poll records the signed off', r.status === 0 && fs.existsSync(P('state-a', 'policy-seen.json')), why(r));
storeEdit('@deploy-policy', (d) => { d.projects.webapp = autoA; return d; });
reset();
r = device(['deploy', 'run', 'webapp']);
check('listener policy: an older auto put back after an off only the listener saw is refused', r.status === 8 && /rollback/.test(r.stderr) && deployed() === '', why(r));
writeDevice();
person('laptop', ['deploy', 'policy', 'set', 'webapp', 'auto']);

// D. A damaged state file refuses; it never reads as empty.
fs.writeFileSync(P('state', 'last-deployed.json'), '{"webapp": ');
reset();
r = device(['deploy', 'run', 'webapp']);
check('damaged state: deploy run refuses (exit 13)', r.status === 13 && /damaged/.test(r.stderr) && deployed() === '', why(r));
r = device(['deploy', 'listen', '--once']);
check('damaged state: deploy listen refuses (exit 13)', r.status === 13, why(r));
fs.rmSync(P('state', 'last-deployed.json'));
fs.writeFileSync(P('state', 'used-approvals.json'), '{}');
r = device(['deploy', 'run', 'webapp']);
check('damaged state: the wrong shape is damage too', r.status === 13 && deployed() === '', why(r));
fs.rmSync(P('state', 'used-approvals.json'));

// F. A tip that failed here is not retried on request.
tip = pushCommit('will-fail');
writeDevice(deviceConfig({ projects: { webapp: project('webapp', { env: { DEPLOY_OUT: OUT, TG_CLI: CLI, NODE: process.execPath, PATH: FENCED_PATH, DEPLOY_EXIT_CODE: '1' } }) } }));
person('mac-b', ['deploy', 'request', 'webapp', '--to', 'tower-1']);
reset();
r = device(['deploy', 'listen', '--once']);
check('failed-before: (setup) the deploy fails once', deployed().includes(`commit=${tip}`) && busNotes('mac-b').some((t) => t.startsWith(`deploy-result webapp ${tip.slice(0, 12)} failed exit 1`)), `${why(r)} ${deployed()}`);
writeDevice();
person('mac-b', ['deploy', 'request', 'webapp', '--to', 'tower-1']);
reset();
r = device(['deploy', 'listen', '--once']);
check('failed-before: a request for the same failed tip deploys nothing', deployed() === '' && busNotes('mac-b').some((t) => t.startsWith(`deploy-result webapp ${tip.slice(0, 12)} failed-before`)), `${why(r)} ${deployed()}`);
r = device(['deploy', 'run', 'webapp']);
check('failed-before: a person running deploy run by hand tries it again', r.status === 0 && deployed().includes(`commit=${tip}`), why(r));

// E. A stop during the install ends the run before the command starts.
{ const { spawn } = await import('node:child_process');
  writeDevice(deviceConfig({ projects: { slow: project('slow', { install: [`echo installing >> ${SLOW_OUT}; sleep 5`], command: `echo ran >> ${SLOW_OUT}` }) } }));
  fs.rmSync(SLOW_OUT, { force: true });
  pushCommit('install-stop');
  const child = spawn(process.execPath, [CLI, 'deploy', 'run', 'slow'], { cwd: tmp, env: { ...baseEnv, TRACEGATE_DEPLOY_CONFIG: P('deploy.json') }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((res) => child.once('exit', (c) => res(c)));
  for (let i = 0; i < 400 && !/installing/.test(slowLog()); i++) await new Promise((res) => setTimeout(res, 50));
  child.kill('SIGTERM');
  const code = await exited;
  check('stop: SIGTERM during the install stops before the deploy command (exit 14)', code === 14 && !/ran/.test(slowLog()) && /before the deploy command started/.test(err), `exit ${code} ${slowLog()} ${err.slice(-300)}`);
  r = person('laptop', ['role', 'status', 'deployer:slow', '--json']);
  check('stop: ...and releases the role', JSON.parse(r.stdout).record?.holder === null, r.stdout.slice(0, 200));
  writeDevice(); }
writeDevice(deviceConfig({ projects: { webapp: project('webapp', { installMaxMin: 200 }) } }));
r = device(['deploy', 'listen', '--print-unit']);
check('stop: the unit\'s stop timeout includes the install time', Number(/TimeoutStopSec=(\d+)/.exec(r.stdout)?.[1]) >= (200 + 90 + 30) * 60, r.stdout);
writeDevice();

// ── H: exit 75 is "refused for now"; listener runs are unattended ──────────────
const envWith = (extra) => ({ DEPLOY_OUT: OUT, TG_CLI: CLI, NODE: process.execPath, PATH: FENCED_PATH, ...extra });
tip = pushCommit('hand-run');
reset();
r = device(['deploy', 'run', 'webapp']);
check('unattended: a hand deploy run does not set OPENWOP_DEPLOY_UNATTENDED', r.status === 0 && /unattended=\n/.test(deployed()), `${why(r)} ${deployed()}`);
reset();
r = device(['deploy', 'run', 'webapp'], { OPENWOP_DEPLOY_UNATTENDED: '1' });
check('unattended: ...unless the person passes it in their own env', /unattended=1\n/.test(deployed()), deployed());
writeDevice(deviceConfig({ projects: { webapp: project('webapp', { env: envWith({ OPENWOP_DEPLOY_UNATTENDED: '1' }) }) } }));
r = device(['deploy', 'run', 'webapp']);
check('unattended: deploy.json cannot set it for hand runs', r.status === 2 && /OPENWOP_DEPLOY_UNATTENDED is not allowed/.test(r.stderr), why(r));

tip = pushCommit('refused-for-now');
writeDevice(deviceConfig({ projects: { webapp: project('webapp', { env: envWith({ DEPLOY_EXIT_CODE: '75' }) }) } }));
person('mac-b', ['deploy', 'request', 'webapp', '--to', 'tower-1']);
reset();
r = device(['deploy', 'listen', '--once']);
check('unattended: a run the listener starts sets OPENWOP_DEPLOY_UNATTENDED=1', /unattended=1\n/.test(deployed()), deployed());
check('exit 75: answered retry-later', busNotes('mac-b').some((t) => t.startsWith(`deploy-result webapp ${tip.slice(0, 12)} retry-later exit 75`)), why(r));
check('exit 75: not recorded as a failed tip', !JSON.stringify((() => { try { return JSON.parse(fs.readFileSync(P('state', 'last-failed.json'), 'utf8')); } catch { return {}; } })()).includes(tip));
writeDevice();
reset();
r = device(['deploy', 'listen', '--once']);
check('exit 75: the request stays retryable: the next poll deploys it', r.status === 0 && deployed().includes(`commit=${tip}`), `${why(r)} ${deployed()}`);
writeDevice(deviceConfig({ projects: { webapp: project('webapp', { env: envWith({ DEPLOY_EXIT_CODE: '75' }) }) } }));
tip = pushCommit('hand-75');
r = device(['deploy', 'run', 'webapp', '--json']);
{ let j = null; try { j = JSON.parse(r.stdout); } catch { /* shown */ }
  check('exit 75: a hand run says retry-later and keeps the exit code', r.status === 75 && j?.verdict === 'retry-later', `${why(r)} ${r.stdout.slice(0, 200)}`); }
check('exit 75: ...and a hand run records no failed tip either', !JSON.stringify((() => { try { return JSON.parse(fs.readFileSync(P('state', 'last-failed.json'), 'utf8')); } catch { return {}; } })()).includes(tip));
writeDevice();

// ── field note 7: a commit that is already live costs nothing ─────────────────
{
  const LIVE = P('live-sha'); const STAMP = P('stamp-out.txt');
  fs.writeFileSync(P('stamp.sh'), `#!/bin/sh\n"$NODE" "$TG_CLI" role check "deployer:$TRACEGATE_DEPLOY_PROJECT" --epoch "$TRACEGATE_ROLE_EPOCH" >/dev/null 2>&1; c=$?\necho "commit=$TRACEGATE_DEPLOY_COMMIT live=$TRACEGATE_LIVE_COMMIT epoch=$TRACEGATE_ROLE_EPOCH check=$c" >> "${STAMP}"\n`);
  const liveCfg = (over = {}) => deviceConfig({ projects: { webapp: project('webapp'), livey: project('livey', { live: { probe: `cat ${LIVE}`, deployable: ['app/**'], stamp: `sh ${P('stamp.sh')}`, ...over } }) } });
  const pushFile = (f, text, m) => { fs.mkdirSync(path.dirname(P('pusher', f)), { recursive: true }); fs.writeFileSync(P('pusher', f), text); git(P('pusher'), 'add', f); git(P('pusher'), 'commit', '-q', '-m', m); git(P('pusher'), 'push', '-q', 'origin', 'HEAD:main'); return git(P('pusher'), 'rev-parse', 'HEAD'); };
  const stamped = () => { try { return fs.readFileSync(STAMP, 'utf8'); } catch { return ''; } };
  const lastOf = (n) => { try { return JSON.parse(fs.readFileSync(P('state', 'last-deployed.json'), 'utf8'))[n]?.sha ?? null; } catch { return null; } };
  const used = () => { try { return fs.readFileSync(P('state', 'used-approvals.json'), 'utf8'); } catch { return ''; } };
  const j = (x) => { try { return JSON.parse(x.stdout); } catch { return {}; } };
  writeDevice(liveCfg());
  const t1 = pushFile('app/a.txt', 'one\n', 'live: app one');
  fs.writeFileSync(LIVE, `${t1}\n`);
  person('laptop', ['deploy', 'policy', 'set', 'livey', 'ask']);
  person('laptop', ['deploy', 'approve', 'livey', t1]);
  const before = used();
  reset();
  r = device(['deploy', 'run', 'livey', '--json']);
  const held = j(person('laptop', ['role', 'status', 'deployer:livey', '--json']));
  check('live: a tip that is already live is answered already-live (exit 0): no install, no command, no role', r.status === 0 && j(r).verdict === 'already-live' && deployed() === '' && !held.record?.holder, `${why(r)} ${r.stdout.slice(0, 200)} ${JSON.stringify(held).slice(0, 200)}`);
  check('live: ...and it uses no approval (the policy is not even read)', used() === before, used());
  person('laptop', ['deploy', 'policy', 'set', 'livey', 'auto']);
  person('mac-b', ['deploy', 'request', 'livey', '--to', 'tower-1']);
  r = device(['deploy', 'listen', '--once']);
  check('live: the listener answers already-live to the requester', busNotes('mac-b').some((t) => t.startsWith(`deploy-result livey ${t1.slice(0, 12)} already-live exit 0`)), why(r));

  const t2 = pushFile('test/t.txt', 'a test\n', 'live: test only');
  reset();
  r = device(['deploy', 'run', 'livey', '--json']);
  check('live: a change outside the deployable paths is stamped, not deployed', r.status === 0 && j(r).verdict === 'stamped' && deployed() === '' && stamped().includes(`commit=${t2} live=${t1}`) && lastOf('livey') === t2, `${why(r)} ${r.stdout.slice(0, 200)} ${stamped()}`);
  check('live: the stamp runs holding deployer:<project>, and its own role check passes', /epoch=\d+ check=0/.test(stamped()), stamped());

  fs.writeFileSync(LIVE, `${t2}\n`);
  const t3 = pushFile('app/a.txt', 'two\n', 'live: app two');
  fs.rmSync(STAMP, { force: true });
  reset();
  r = device(['deploy', 'run', 'livey', '--json']);
  check('live: a change to a deployable path deploys in full', r.status === 0 && j(r).verdict === 'deployed' && deployed().includes(`commit=${t3}`) && stamped() === '', `${why(r)} ${deployed()} ${stamped()}`);

  // A live commit with the same deployable content that is NOT an ancestor of the tip.
  const side = git(P('livey'), 'commit-tree', `${t3}^{tree}`, '-p', firstSha, '-m', 'side');
  fs.writeFileSync(LIVE, `${side}\n`);
  const t4 = pushFile('test/t.txt', 'b test\n', 'live: test only again');
  reset();
  r = device(['deploy', 'run', 'livey', '--json']);
  check('live: a live commit that is not an ancestor of the tip deploys in full, even with no deployable change', r.status === 0 && j(r).verdict === 'deployed' && deployed().includes(`commit=${t4}`) && stamped() === '' && /not an ancestor/.test(r.stderr), `${why(r)} ${stamped()}`);

  fs.rmSync(LIVE, { force: true });
  const t5 = pushFile('test/t.txt', 'c test\n', 'live: probe away');
  reset();
  r = device(['deploy', 'run', 'livey', '--json']);
  check('live: a probe that fails deploys in full, and says why', r.status === 0 && j(r).verdict === 'deployed' && deployed().includes(`commit=${t5}`) && /live probe exited/.test(r.stderr), why(r));
  fs.writeFileSync(LIVE, `${t5}\n`);
  r = device(['deploy', 'run', 'livey', '--', '--preflight-only']);
  check('live: a run with arguments never takes a shortcut', r.status === 0 && deployed().includes('args=--preflight-only'), why(r));
  writeDevice(liveCfg({ deployable: undefined }));
  r = device(['deploy', 'run', 'livey']);
  check('live: "stamp" without "deployable" is refused by the config check (exit 2)', r.status === 2 && /stamp needs "deployable"/.test(r.stderr), why(r));
  writeDevice(liveCfg());
  r = device(['deploy', 'doctor', '--json'], { TRACEGATE_GCLOUD: P('no-gcloud') });
  check('live: doctor shows what the probe says', (() => { try { return /already live/.test(JSON.parse(r.stdout).checks.find((c) => c.what === 'livey: live').detail); } catch { return false; } })(), r.stdout.slice(0, 300));
  writeDevice();
}

// ── field note 8: a load refusal re-runs and is not a failed tip ──────────────
{
  const COUNT = P('load-count');
  fs.writeFileSync(P('loady.sh'), `#!/bin/sh
n=$(cat "${COUNT}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${COUNT}"
"$NODE" "$TG_CLI" role check "deployer:$TRACEGATE_DEPLOY_PROJECT" --epoch "$TRACEGATE_ROLE_EPOCH" >/dev/null 2>&1; c=$?
echo "run=$n check=$c commit=$TRACEGATE_DEPLOY_COMMIT" >> "$DEPLOY_OUT"
[ "$n" = 1 ] && [ -n "$RELEASE_ON_FIRST" ] && "$NODE" "$TG_CLI" role release "deployer:$TRACEGATE_DEPLOY_PROJECT" >/dev/null 2>&1
if [ "$n" -le "\${FAIL_TIMES:-0}" ]; then echo "\${FAIL_LINE:-}" >&2; exit "\${FAIL_CODE:-76}"; fi
exit 0
`);
  const loady = (retry, envx = {}) => { fs.rmSync(COUNT, { force: true }); reset(); writeDevice(deviceConfig({ projects: { webapp: project('webapp', { command: `sh ${P('loady.sh')}`, retry, env: envWith(envx) }) } })); };
  const runs = () => (deployed().match(/^run=/gm) ?? []).length;
  const j = (x) => { try { return JSON.parse(x.stdout); } catch { return {}; } };
  const fileHas = (f, sha) => { try { return JSON.stringify(JSON.parse(fs.readFileSync(P('state', f), 'utf8'))).includes(sha); } catch { return false; } };

  tip = pushCommit('load-1');
  loady({ exitCodes: [76], max: 2, waitSec: 0 }, { FAIL_TIMES: '2' });
  r = device(['deploy', 'run', 'webapp', '--json']);
  check('retry: a load exit code re-runs, under the role, and the third run deploys', r.status === 0 && j(r).verdict === 'deployed' && j(r).attempts === 3 && runs() === 3 && !/check=[^0]/.test(deployed()), `${why(r)} ${deployed()}`);
  tip = pushCommit('load-2');
  loady({ exitCodes: [76], patterns: ['conformance refused'], max: 2, waitSec: 0 }, { FAIL_TIMES: '1', FAIL_CODE: '1', FAIL_LINE: 'deploy: conformance refused: machine load 41' });
  r = device(['deploy', 'run', 'webapp', '--json']);
  check('retry: a failing run whose output matches a load pattern re-runs', r.status === 0 && j(r).verdict === 'deployed' && runs() === 2, `${why(r)} ${deployed()}`);
  tip = pushCommit('load-3');
  loady({ exitCodes: [76], max: 1, waitSec: 0 }, { FAIL_TIMES: '9' });
  r = device(['deploy', 'run', 'webapp', '--json']);
  check('retry: max is honoured: 1 re-run, then load-refused with the exit code', r.status === 76 && j(r).verdict === 'load-refused' && j(r).class === 'load' && runs() === 2, `${why(r)} ${deployed()}`);
  check('retry: a load refusal is not a failed tip: it is kept apart (last-load.json)', !fileHas('last-failed.json', tip) && fileHas('last-load.json', tip));
  person('mac-b', ['deploy', 'request', 'webapp', '--to', 'tower-1']);
  fs.rmSync(COUNT, { force: true }); reset();
  r = device(['deploy', 'listen', '--once']);
  check('retry: a request for that tip runs again (no failed-before) and the requester hears load-refused', runs() === 2 && busNotes('mac-b').some((t) => t.startsWith(`deploy-result webapp ${tip.slice(0, 12)} load-refused exit 76`)), `${why(r)} ${deployed()}`);
  tip = pushCommit('load-4');
  loady({ exitCodes: [76], patterns: ['conformance refused'], max: 2, waitSec: 0 }, { FAIL_TIMES: '9', FAIL_CODE: '1', FAIL_LINE: 'TypeError: product bug' });
  r = device(['deploy', 'run', 'webapp', '--json']);
  check('retry: a product failure runs once and is a failed tip, as before', r.status === 1 && j(r).verdict === 'failed' && j(r).class === 'product' && runs() === 1 && fileHas('last-failed.json', tip), `${why(r)} ${deployed()}`);
  tip = pushCommit('load-5');
  loady({ exitCodes: [76], noRetryAfter: ['traffic shifted'], max: 2, waitSec: 0 }, { FAIL_TIMES: '9', FAIL_LINE: 'traffic shifted to the new revision' });
  r = device(['deploy', 'run', 'webapp', '--json']);
  check('retry: never re-run once an output line matched noRetryAfter (past the point of no return)', j(r).verdict === 'failed' && runs() === 1, `${why(r)} ${deployed()}`);
  tip = pushCommit('load-6');
  loady({ exitCodes: [76], max: 2, waitSec: 1 }, { FAIL_TIMES: '9', RELEASE_ON_FIRST: '1' });
  r = device(['deploy', 'run', 'webapp', '--json']);
  check('retry: the role is checked before each re-run: a lost role means no re-run (exit 4)', r.status === 4 && j(r).verdict === 'refused' && runs() === 1 && /before re-running/.test(j(r).why ?? ''), `${why(r)} ${deployed()}`);
  loady({ exitCodes: [0] });
  r = device(['deploy', 'run', 'webapp']);
  check('retry: exit 0 can never be a load code (config refused, exit 2)', r.status === 2 && /exitCodes/.test(r.stderr), why(r));
  writeDevice(deviceConfig({ retry: { max: 3, waitSec: 5 }, projects: { webapp: project('webapp') } }));
  r = device(['deploy', 'doctor', '--json'], { TRACEGATE_GCLOUD: P('no-gcloud') });
  check('retry: a top-level retry is every project\'s default, and doctor shows it', (() => { try { return /exit 75; up to 3 re-run\(s\), 5 s apart/.test(JSON.parse(r.stdout).checks.find((c) => c.what === 'webapp: retry').detail); } catch { return false; } })(), r.stdout.slice(0, 300));
  writeDevice();
}

// ── doctor, and the hook ────────────────────────────────────────────────────────
writeDevice(deviceConfig({ projects: { webapp: project('webapp'), moving: project('moving', { env: { PATH: '/usr/bin:/bin' } }) } }));
r = device(['deploy', 'doctor', '--json'], { TRACEGATE_GCLOUD: P('no-gcloud') });
writeDevice();
{ let j = null; try { j = JSON.parse(r.stdout); } catch { /* printed below */ }
  const by = (w) => j?.checks.find((c) => c.what === w);
  check('doctor: git remote, command, node, bus, role store and signers are checked', !!j && by('webapp: git')?.level === 'ok' && by('webapp: command')?.level === 'ok'
    && by('node')?.level === 'ok' && by('bus')?.level === 'ok' && by('pool')?.level === 'ok' && !!by('signers') && !!by('identity'), JSON.stringify(j?.checks.filter((c) => c.level !== 'ok')).slice(0, 800));
  check('doctor: reports which mode a listener-started run uses', /OPENWOP_DEPLOY_UNATTENDED=1/.test(by('unattended')?.detail ?? ''), JSON.stringify(by('unattended')));
  check("doctor: fails when tracegate is not on the deploy command's PATH (its role check would be skipped)", by('webapp: fence')?.level === 'ok' && by('moving: fence')?.level === 'fail' && r.status === 1, JSON.stringify([by('webapp: fence'), by('moving: fence')]));
  check('doctor: shows the pool-wide peers setting, as ok when it is not set', by('peers')?.level === 'ok' && by('peers')?.detail === 'peers: not set', JSON.stringify(by('peers'))); }
person('laptop', ['deploy-target', 'set', 'webapp', 'tower-2']);
r = person('laptop', ['pool', 'device', 'remove', 'tower-1']);
check('doctor: (setup) tower-1 leaves the pool', r.status === 0, why(r));
person('laptop', ['pool', 'set', 'peers', 'equal']);
r = device(['deploy', 'doctor', '--json'], { TRACEGATE_GCLOUD: P('no-gcloud') });
check('doctor: a device that is not in the pool is an error', (() => { try { return JSON.parse(r.stdout).checks.find((c) => c.what === 'pool')?.level === 'fail'; } catch { return false; } })(), r.stdout.slice(0, 300));
check('doctor: shows peers equal once a person sets it', (() => { try { return /^peers: equal — /.test(JSON.parse(r.stdout).checks.find((c) => c.what === 'peers')?.detail); } catch { return false; } })(), r.stdout.slice(0, 300));
{ // The SessionStart brief (hooks/pool-brief.mjs).
  const { brief, briefFor, CACHE_MS, PEERS_EQUAL_BRIEF } = await import('../hooks/pool-brief.mjs');
  const cacheDir = fs.mkdtempSync(P('brief-')); let reads = 0;
  const env = { ...baseEnv, TRACEGATE_HOOK: '', TRACEGATE_HOST: 'laptop', TRACEGATE_ROLES_STORE: `file://${P('roles')}`, TRACEGATE_DEPLOY_CONFIG: P('none.json') };
  const real = brief({ root: tmp, env, cacheDir, read: undefined });
  check('brief: with peers=equal, a session in a tracegate repo gets the SessionStart brief (read through the role store)', real?.hookSpecificOutput?.hookEventName === 'SessionStart' && real.hookSpecificOutput.additionalContext === PEERS_EQUAL_BRIEF && /Never wait for an answer from another device/.test(PEERS_EQUAL_BRIEF), JSON.stringify(real));
  const counting = () => { reads++; return {}; };
  const c2 = fs.mkdtempSync(P('brief-'));
  brief({ root: tmp, env, cacheDir: c2, read: counting, now: 1_000 }); const cached = brief({ root: tmp, env, cacheDir: c2, read: counting, now: 1_000 + CACHE_MS - 1 }); brief({ root: tmp, env, cacheDir: c2, read: counting, now: 1_000 + CACHE_MS + 1 });
  check('brief: the answer is cached for 10 minutes, then read again; peers not set prints nothing', reads === 2 && cached === null && briefFor({}) === null, `reads=${reads}`);
  let boom; try { boom = brief({ root: tmp, env, cacheDir: fs.mkdtempSync(P('brief-')), read: () => { throw new Error('store down'); } }); } catch (e) { boom = `threw: ${e.message}`; }
  const off = brief({ root: tmp, env: { ...env, TRACEGATE_HOOK: 'off' }, cacheDir: fs.mkdtempSync(P('brief-')), read: () => ({ peers: 'equal' }) });
  const noRepo = brief({ root: null, env, read: () => ({ peers: 'equal' }) });
  const hook = spawnSync(process.execPath, [path.join(path.dirname(CLI), '..', 'hooks', 'pool-brief.mjs')], { input: JSON.stringify({ cwd: P('not-a-repo') }), encoding: 'utf8', timeout: 20_000 });
  check('brief: a failing store, TRACEGATE_HOOK=off or a repo without tracegate prints nothing, and the hook exits 0', boom === null && off === null && noRepo === null && hook.status === 0 && hook.stdout === '', `${JSON.stringify(boom)} ${hook.status} ${hook.stdout}`);
}

// ── Windows: no /bin/sh for Node, no process groups ─────────────────────────────
{
  const sh = await import('../src/shell.mjs');
  check('windows: commands run with Git Bash sh, or TRACEGATE_SHELL; elsewhere /bin/sh', sh.shellBin({}, 'win32') === 'sh' && sh.shellBin({ TRACEGATE_SHELL: 'C:/Program Files/Git/bin/bash.exe' }, 'win32') === 'C:/Program Files/Git/bin/bash.exe' && sh.shellBin({}, 'darwin') === '/bin/sh');
  check('windows: no detached process group there (it would open a console); POSIX keeps its group', !sh.groupSpawnOptions('win32').detached && sh.groupSpawnOptions('win32').windowsHide === true && sh.groupSpawnOptions('linux').detached === true);
  const calls = []; const run = (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { status: 0 }; };
  sh.stopTree(4242, { platform: 'win32', run }); sh.stopTree(4242, { platform: 'win32', run, hard: true });
  check('windows: a stop ends the whole process tree (taskkill /T), the hard stop forces it (/F)', calls[0] === 'taskkill /PID 4242 /T' && calls[1] === 'taskkill /PID 4242 /T /F', calls.join(' | '));
  const { gcloudCommand } = await import('../src/gcloud.mjs');
  const [f, a] = gcloudCommand('gcloud', ['auth', 'list'], { platform: 'win32', env: { PATH: 'C:\\sdk\\bin', PATHEXT: '.EXE;.CMD' }, exists: (p) => p === 'C:\\sdk\\bin\\gcloud.cmd' });
  check("windows: doctor's gcloud check goes through gcloud.cmd via cmd.exe", /cmd\.exe$/i.test(f) && a.join(' ').includes('gcloud.cmd'), `${f} ${a.join(' ')}`);
}

// ── pool join: one command on the machine, one signed approval by a person ─────
{
  const J = (...a) => P('join', ...a);
  fs.mkdirSync(J('proj'), { recursive: true }); fs.mkdirSync(J('home'));
  git(J('proj'), 'init', '-q', '-b', 'main');
  const store = `file://${J('roles')}`;
  const tpl = { deployers: { allowedSigners: P('allowed_signers'), allowSoftwareKeys: true }, stateDir: '{home}/jstate', pollSec: 1, projects: { webapp: project('webapp') } };
  fs.writeFileSync(J('proj', 'tracegate.config.json'), JSON.stringify({ roles: { store }, pool: { device: tpl } }));
  const cfgFile = J('home', '.config', 'tracegate', 'deploy.json');
  const at = (host, args, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: J('proj'),
    env: { ...baseEnv, HOME: J('home'), TRACEGATE_HOST: host, TRACEGATE_GCLOUD: P('no-gcloud'), TRACEGATE_DEPLOY_SIGNING_KEY: P('person'), ...extra }, encoding: 'utf8', timeout: 120_000 });
  const poolRec = () => { const d = path.join(J('roles'), fs.readdirSync(J('roles')).find((n) => n.includes('pool'))); const g = Math.max(...fs.readdirSync(d).filter((f) => /^\d+\.json$/.test(f)).map((f) => Number(f.split('.')[0]))); return { file: path.join(d, `${g}.json`), next: path.join(d, `${g + 1}.json`), data: JSON.parse(fs.readFileSync(path.join(d, `${g}.json`), 'utf8')) }; };
  const show = () => JSON.parse(at('owner-box', ['pool', 'show', '--json'], { TRACEGATE_DEPLOY_CONFIG: J('none.json') }).stdout || '{}');

  r = at('owner-box', ['pool', 'join', '--capabilities', 'gate'], { TRACEGATE_DEPLOY_CONFIG: J('none.json') });
  check('join: the first device of an empty pool is active at once', r.status === 0 && show().gateDevices?.join() === 'owner-box' && !fs.existsSync(cfgFile), why(r) + r.stdout);
  r = at('joiner-1', ['pool', 'join', '--capabilities', 'deploy', '--no-doctor']);
  const written = (() => { try { return JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch { return null; } })();
  check("join: a deploy device with no config gets one from the project's template, filled in, and says what it will run", r.status === 0 && written?.device === 'joiner-1' && written.stateDir === J('home', 'jstate') && written.rolesStore === store && /webapp: deploy +bash scripts\/deploy\.sh/.test(r.stdout), why(r) + r.stdout);
  const s1 = show();
  check('join: a later device joins PENDING, with no capability until a person approves it', s1.pendingDevices?.join() === 'joiner-1' && !s1.deployDevices.includes('joiner-1') && s1.devices.find((d) => d.name === 'joiner-1')?.status === 'pending' && /PENDING/.test(at('owner-box', ['pool', 'show'], { TRACEGATE_DEPLOY_CONFIG: J('none.json') }).stdout), JSON.stringify(s1.devices));
  check('join: the device remembers that it joined', fs.existsSync(J('home', 'jstate', 'pool-joined.json')));
  r = at('joiner-1', ['deploy', 'run', 'webapp']);
  check('join: a pending device never deploys (exit 11)', r.status === 11 && /waits for a person to approve it/.test(r.stderr), why(r));
  r = at('owner-box', ['deploy-target', 'set', 'webapp', 'joiner-1'], { TRACEGATE_DEPLOY_CONFIG: J('none.json') });
  check('join: a pending device cannot be made a deploy target (exit 2)', r.status === 2 && /pending/.test(r.stderr), why(r));
  fs.writeFileSync(cfgFile, JSON.stringify({ ...written, pollSec: 7 }));
  r = at('joiner-1', ['pool', 'join', '--capabilities', 'deploy', '--no-doctor']);
  check('join: joining again never overwrites the deploy config', r.status === 0 && JSON.parse(fs.readFileSync(cfgFile, 'utf8')).pollSec === 7 && /left as it is/.test(r.stdout), why(r) + r.stdout);
  r = at('joiner-1', ['deploy', 'doctor', '--json']);
  check('join: deploy doctor says the device waits for approval', (() => { try { return /waits for a person/.test(JSON.parse(r.stdout).checks.find((c) => c.what === 'pool').detail); } catch { return false; } })(), r.stdout.slice(0, 300));

  // A repo writer edits the record to drop "pending": the device still refuses, unsigned.
  { const { data, next } = poolRec(); delete data.devices['joiner-1'].status; delete data.devices['joiner-1'].joinedAt; fs.writeFileSync(next, JSON.stringify(data)); }
  r = at('joiner-1', ['deploy', 'run', 'webapp']);
  check('join: a record edited to drop "pending" (and when it joined) does not make a joined device deploy (no signed approval)', r.status === 11 && /no signed approval/.test(r.stderr), why(r));
  at('owner-box', ['pool', 'device', 'remove', 'joiner-1'], { TRACEGATE_DEPLOY_CONFIG: J('none.json') });
  at('joiner-1', ['pool', 'join', '--capabilities', 'deploy', '--no-doctor']);

  r = at('owner-box', ['pool', 'approve', 'joiner-1'], { TRACEGATE_DEPLOY_CONFIG: J('none.json'), TRACEGATE_DEPLOY_SIGNING_KEY: P('agent') });
  const rAgent = at('joiner-1', ['deploy', 'run', 'webapp']);
  check("join: an approval signed by a key that is not one of the device's approvers does not count", r.status === 0 && rAgent.status === 11 && /does not verify/.test(rAgent.stderr), `${why(r)} / ${why(rAgent)}`);
  at('owner-box', ['pool', 'device', 'remove', 'joiner-1'], { TRACEGATE_DEPLOY_CONFIG: J('none.json') });
  at('joiner-1', ['pool', 'join', '--capabilities', 'deploy', '--no-doctor']);
  r = at('owner-box', ['pool', 'approve', 'joiner-1'], { TRACEGATE_DEPLOY_CONFIG: J('none.json') });
  const s2 = show();
  const rOk = at('joiner-1', ['deploy', 'run', 'webapp']);
  check('join: a person approves it with their key; it becomes active and passes the pool check (here: stops at the policy, off)', r.status === 0 && /approved with deploy/.test(r.stdout) && s2.deployDevices.includes('joiner-1') && !!s2.devices.find((d) => d.name === 'joiner-1').approvedBy && rOk.status === 8, `${why(r)} / ${why(rOk)}`);
  { // The device's approvers may be GitHub logins: the same approval verifies through the pinned key.
    const { admissionHolds } = await import('../src/deploy/run.mjs');
    const ghState = J('home', 'jstate');
    const [type, key] = fs.readFileSync(`${P('person')}.pub`, 'utf8').trim().split(/\s+/);
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(ghState, 'github-signers.json'), JSON.stringify({ 'octo-dev': { keys: [{ type, key }], pending: [], removed: [], pinnedAt: now, checkedAt: now, status: 'ok' } }));
    const held = admissionHolds({ ...poolRec().data.devices['joiner-1'], name: 'joiner-1' }, { stateDir: ghState, trust: { allowedSigners: P('allowed_signers'), approvalSigners: ['github:octo-dev'], allowSoftwareKeys: true } });
    check('join: an approval verifies when the device names its approvers as github:<login> (pinned keys)', held.ok && /octo-dev@github/.test(held.why), JSON.stringify(held));
  }
  { const { data, next } = poolRec(); data.devices['joiner-1'].capabilities = ['deploy', 'gate']; fs.writeFileSync(next, JSON.stringify(data)); }
  { const { data, next } = poolRec(); data.devices['joiner-1'].capabilities = ['deploy']; data.devices['joiner-1'].admit.payload = data.devices['joiner-1'].admit.payload.replace('joiner-1', 'joiner-2'); fs.writeFileSync(next, JSON.stringify(data)); }
  r = at('joiner-1', ['deploy', 'run', 'webapp']);
  check("join: an approval copied from another device's entry does not count", r.status === 11 && /not for this device/.test(r.stderr), why(r));
  r = at('owner-box', ['pool', 'approve', 'owner-box'], { TRACEGATE_DEPLOY_CONFIG: J('none.json') });
  check('approve: an active device is not pending (exit 2)', r.status === 2 && /not pending/.test(r.stderr), why(r));

  // The pool in a GitHub repo: membership is collaborator access, checked before anything else.
  fs.writeFileSync(J('gh'), '#!/bin/sh\ncase "$*" in\n  "api user --jq .login") echo octo-dev ;;\n  "api repos/octo-org/pool --jq .permissions.push") echo "${GH_PUSH:-true}" ;;\n  *) exit 1 ;;\nesac\n'); fs.chmodSync(J('gh'), 0o755);
  const ghEnv = { TRACEGATE_GH: J('gh'), TRACEGATE_ROLES_STORE: 'git+https://github.com/octo-org/pool', TRACEGATE_DEPLOY_CONFIG: J('none.json') };
  r = at('reader-1', ['pool', 'join', '--capabilities', 'gate'], { ...ghEnv, GH_PUSH: 'false' });
  check('join: a GitHub account that can only read the pool repo is told to ask for write access', r.status !== 0 && /octo-dev can read octo-org\/pool but not write it/.test(r.stderr), why(r));
  r = at('reader-1', ['pool', 'join', '--capabilities', 'gate'], { ...ghEnv, TRACEGATE_GH: J('no-gh') });
  check('join: without the GitHub CLI it says to install it', r.status !== 0 && /not installed/.test(r.stderr), why(r));
  const { githubRepoOf } = await import('../src/role/pool-join.mjs');
  check('join: GitHub pool repos are read from https, ssh and scp-style store URLs', githubRepoOf('git+https://github.com/o/r.git') === 'o/r' && githubRepoOf(`git+${['git', 'github.com'].join('@')}:o/r`) === 'o/r' && githubRepoOf('git+ssh://git@github.com/o/r#refs/x') === 'o/r' && githubRepoOf('gs://b/roles') === null);
}
const { verdict } = await import('../hooks/lease-guard.mjs');
check('hook: an agent cannot run `deploy approve`, `deploy policy set`, `deploy policy cosign` or `pool approve`', !!verdict('npx tracegate deploy approve webapp abc', { env: {} }) && !!verdict('tracegate deploy policy set webapp auto', { env: {} }) && !!verdict('tracegate deploy policy cosign webapp', { env: {} }) && !!verdict('tracegate pool approve joiner-1', { env: {} }) && !verdict('tracegate deploy run webapp', { env: {}, hasTracegate: () => true }));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${fail ? `== deploy: ${fail} of ${pass + fail} checks FAILED ==` : `== deploy: ${pass} of ${pass} checks passed ==`}`);
process.exit(fail ? 1 : 0);
