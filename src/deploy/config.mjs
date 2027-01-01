// The deploy device's own configuration: which projects THIS machine deploys, from
// which checkout, with which install steps, command and allowed arguments.
//
// It is machine-local (`$TRACEGATE_DEPLOY_CONFIG`, else ~/.config/tracegate/deploy.json),
// never read from a project's tracegate.config.json: the commit being deployed must not
// choose its own deploy command, arguments or checkout (docs/design/deploy-device.md).
//
//   { "device": "tracegate-deploy-1",            // the pool name it claims roles as (else the host name)
//     "rolesStore": "gs://bucket/tracegate",     // the role store (else TRACEGATE_ROLES_STORE / config)
//     "bus": "gs://bucket/bus",                  // the release bus (else TRACEGATE_BUS / config)
//     "requireNode": "^v?22\\.",                 // optional: a regular expression for `node --version`
//     "deployers": { "allowedSigners": "/etc/tracegate/deployers" },  // who may sign policy and
//                                                 // approvals (ssh allowed_signers; sk- keys only unless
//                                                 // "allowSoftwareKeys": true). Optional
//                                                 // "policySigners" / "approvalSigners" narrow one
//                                                 // kind on this device: a device's owner can say
//                                                 // only they turn on auto, or approve, here.
//                                                 // Each may be a list of "github:<login>" (their
//                                                 // GitHub signing keys, pinned) and paths
//     "projects": {
//       "webapp": {
//         "checkout": "/srv/deploy/webapp",      // a clone on this machine, used only for deploys
//         "remote": "origin", "base": "main",    // it deploys the tip of <remote>/<base>
//         "install": ["npm ci --no-audit --no-fund"],
//         "command": "bash scripts/deploy.sh",   // run with the allowed arguments as "$@"
//         "args": ["--preflight-only", "--backend-only", "--frontend-only"],
//         "keep": ["node_modules", "scripts/deploy.env"],   // untracked paths `git clean` keeps
//         "env": { "DEPLOY_ENV": "prod" },
//         "maxMin": 90,                          // then a stop is asked for (never a kill)...
//         "stopGraceMin": 30,                    // ...and the group is stopped after this (>= the canary)
//         "live": {                              // optional (field note 7): what is live now
//           "probe": "bash scripts/live-sha.sh", // prints the live commit (7-40 hex) as its last line
//           "deployable": ["backend/**", "frontend/**", "package-lock.json"],  // what a deploy ships
//           "stamp": "bash scripts/stamp-live.sh", // moves the live stamp to TRACEGATE_DEPLOY_COMMIT
//           "timeoutSec": 60 },                 // for the probe
//         "retry": {                             // optional (field note 8); a top-level "retry" is the default
//           "exitCodes": [75],                   // these exits are a LOAD refusal, not a product failure
//           "patterns": ["conformance refused: load"],  // ...or a failing run whose output tail matches one
//           "noRetryAfter": ["traffic shifted"], // never re-run once any output line matched one of these
//           "max": 2, "waitSec": 60 } } } }      // re-runs, under the same role, with a role check first
//   A tip that is already live is answered "already-live": nothing runs, no role, no approval
//   used. When the live commit is an ancestor of the tip and no "deployable" path differs
//   between them, "stamp" moves the stamp under the deployer role instead of a full deploy.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { githubLogin } from './github-signers.mjs';

export const configPath = (env = process.env, home = os.homedir()) =>
  env.TRACEGATE_DEPLOY_CONFIG || path.join(home, '.config', 'tracegate', 'deploy.json');

// Never allowed, whatever a project's config lists: each turns off a check that stands
// between a commit and production (the canary, the live verification, certification).
export const NEVER_ARGS = Object.freeze(['--no-canary', '--allow-unverified-live', '--skip-certify']);
export const DEFAULT_ARGS = Object.freeze(['--preflight-only', '--backend-only', '--frontend-only']);
export const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REF_PART = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;
const ARG = /^--[a-z0-9][a-z0-9-]{0,63}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
// Set by `deploy run` itself; a project's env cannot replace them.
const RESERVED_ENV = new Set(['TRACEGATE_ROLE', 'TRACEGATE_ROLE_EPOCH', 'TRACEGATE_HOST', 'TRACEGATE_ROLES_STORE',
  'TRACEGATE_DEPLOY_PROJECT', 'TRACEGATE_DEPLOY_COMMIT', 'TRACEGATE_BUS',
  // Set only for runs `deploy listen` starts (unattended); a hand run never gets it from config.
  'OPENWOP_DEPLOY_UNATTENDED']);

export class DeployConfigError extends Error {}
const fail = (m) => { throw new DeployConfigError(`deploy config: ${m}`); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function step(s, name) {
  const v = typeof s === 'string' ? { run: s, cwd: '.' } : s;
  if (!isObject(v) || typeof v.run !== 'string' || !v.run || v.run.length > 4096 || /[\x00\r\n]/.test(v.run)) fail(`${name}: a command string, or { "run", "cwd" }`);
  const cwd = v.cwd ?? '.';
  if (typeof cwd !== 'string' || cwd.startsWith('/') || cwd.split('/').some((p) => p === '..' || p === '')) fail(`${name}: cwd must be relative to the checkout`);
  for (const k of Object.keys(v)) if (!['run', 'cwd'].includes(k)) fail(`${name}: unknown key ${k}`);
  return { run: v.run, cwd };
}

/** One project's deploy, checked, with defaults. */
export function normalizeProject(name, p, defaults = {}) {
  if (!PROJECT.test(name)) fail(`project name ${JSON.stringify(name)}`);
  if (!isObject(p)) fail(`projects.${name}: an object`);
  const known = ['checkout', 'remote', 'base', 'install', 'command', 'args', 'keep', 'env', 'maxMin', 'stopGraceMin', 'installMaxMin', 'live', 'retry'];
  for (const k of Object.keys(p)) if (!known.includes(k)) fail(`projects.${name}: unknown key ${k} (known: ${known.join(', ')})`);
  if (typeof p.checkout !== 'string' || !path.isAbsolute(p.checkout)) fail(`projects.${name}.checkout: an absolute path to a clone on this machine`);
  const remote = p.remote ?? 'origin';
  const base = p.base ?? 'main';
  if (!REF_PART.test(remote) || remote.includes('/')) fail(`projects.${name}.remote: a remote name`);
  if (!REF_PART.test(base) || base.includes('..')) fail(`projects.${name}.base: a branch name`);
  const install = (p.install === undefined ? [] : Array.isArray(p.install) ? p.install : [p.install]).map((s, i) => step(s, `projects.${name}.install[${i}]`));
  if (install.length > 32) fail(`projects.${name}.install: at most 32 steps`);
  const command = step(p.command, `projects.${name}.command`);
  const args = p.args ?? [...DEFAULT_ARGS];
  if (!Array.isArray(args) || args.length > 32 || !args.every((a) => typeof a === 'string' && ARG.test(a))) fail(`projects.${name}.args: a list of flags such as "--preflight-only" (no values)`);
  const never = args.filter((a) => NEVER_ARGS.includes(a));
  if (never.length) fail(`projects.${name}.args: ${never.join(', ')} can never be allowed (it turns off a production check)`);
  const keep = p.keep ?? ['node_modules'];
  if (!Array.isArray(keep) || !keep.every((k) => typeof k === 'string' && k && !k.startsWith('/') && !k.split('/').includes('..') && !/[\x00-\x1f*?[\]]/.test(k))) fail(`projects.${name}.keep: relative paths`);
  const env = p.env ?? {};
  if (!isObject(env)) fail(`projects.${name}.env: an object`);
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME.test(k) || RESERVED_ENV.has(k)) fail(`projects.${name}.env: ${k} is not allowed`);
    if (typeof v !== 'string') fail(`projects.${name}.env.${k}: a string`);
  }
  const maxMin = p.maxMin ?? 90;
  if (!(Number.isFinite(maxMin) && maxMin > 0 && maxMin <= 360)) fail(`projects.${name}.maxMin: 1..360`);
  // How long a deploy that is told to stop (a stop signal, or maxMin passed) still gets to
  // finish or roll back before its process group is stopped. At least the canary's length.
  const stopGraceMin = p.stopGraceMin ?? 30;
  if (!(Number.isFinite(stopGraceMin) && stopGraceMin > 0 && stopGraceMin <= 240)) fail(`projects.${name}.stopGraceMin: 1..240 (at least as long as the canary)`);
  // The install steps together get this long; then they are stopped (nothing is live yet).
  const installMaxMin = p.installMaxMin ?? 30;
  if (!(Number.isFinite(installMaxMin) && installMaxMin > 0 && installMaxMin <= 240)) fail(`projects.${name}.installMaxMin: 1..240`);
  const live = p.live === undefined ? null : liveOf(p.live, `projects.${name}.live`);
  const retry = p.retry === undefined ? (defaults.retry ?? null) : p.retry === null ? null : retryOf(p.retry, `projects.${name}.retry`);
  return { name, checkout: p.checkout, remote, base, install, command, args: [...args], keep: [...keep], env: { ...env }, maxMin, stopGraceMin, installMaxMin, live, retry };
}

/** A project's "live" block (field note 7), checked. */
function liveOf(v, name) {
  if (!isObject(v)) fail(`${name}: { "probe", "deployable"?, "stamp"?, "timeoutSec"? }`);
  for (const k of Object.keys(v)) if (!['probe', 'deployable', 'stamp', 'timeoutSec'].includes(k)) fail(`${name}: unknown key ${k}`);
  const probe = step(v.probe, `${name}.probe`);
  let deployable = null;
  if (v.deployable !== undefined) {
    const ok = Array.isArray(v.deployable) && v.deployable.length > 0 && v.deployable.length <= 64
      && v.deployable.every((d) => typeof d === 'string' && d && !d.startsWith('/') && !d.startsWith(':') && !d.split('/').includes('..') && !/[\x00-\x1f]/.test(d));
    if (!ok) fail(`${name}.deployable: a non-empty list of paths or globs relative to the checkout (at most 64)`);
    deployable = [...v.deployable];
  }
  const stamp = v.stamp === undefined ? null : step(v.stamp, `${name}.stamp`);
  if (stamp && !deployable) fail(`${name}.stamp needs "deployable": the stamp may move only when no deployable path changed`);
  const timeoutSec = v.timeoutSec ?? 60;
  if (!(Number.isFinite(timeoutSec) && timeoutSec >= 1 && timeoutSec <= 300)) fail(`${name}.timeoutSec: 1..300`);
  return { probe, deployable, stamp, timeoutSec };
}

/** A "retry" block (field note 8), checked: which outcomes are a load refusal, and how many
 * re-runs it gets. */
export function retryOf(v, name) {
  if (!isObject(v)) fail(`${name}: { "exitCodes"?, "patterns"?, "noRetryAfter"?, "max"?, "waitSec"? }`);
  for (const k of Object.keys(v)) if (!['exitCodes', 'patterns', 'noRetryAfter', 'max', 'waitSec'].includes(k)) fail(`${name}: unknown key ${k}`);
  const exitCodes = v.exitCodes ?? [75];
  if (!Array.isArray(exitCodes) || exitCodes.length > 16 || !exitCodes.every((c) => Number.isInteger(c) && c >= 1 && c <= 255)) fail(`${name}.exitCodes: exit codes 1..255 (0 is success)`);
  const res = (k) => {
    const list = v[k] ?? [];
    if (!Array.isArray(list) || list.length > 32 || !list.every((x) => typeof x === 'string' && x && x.length <= 500)) fail(`${name}.${k}: a list of regular expressions`);
    return list.map((x) => { try { return new RegExp(x); } catch { return fail(`${name}.${k}: ${JSON.stringify(x)} is not a regular expression`); } });
  };
  const patterns = res('patterns'); const noRetryAfter = res('noRetryAfter');
  const max = v.max ?? 2;
  if (!(Number.isInteger(max) && max >= 0 && max <= 10)) fail(`${name}.max: 0..10 re-runs`);
  const waitSec = v.waitSec ?? 60;
  if (!(Number.isFinite(waitSec) && waitSec >= 0 && waitSec <= 3600)) fail(`${name}.waitSec: 0..3600`);
  return { exitCodes: [...exitCodes], patterns, noRetryAfter, max, waitSec };
}

/** The whole file, checked. Throws DeployConfigError, or returns null when there is none. */
export function loadDeployConfig({ env = process.env, home = os.homedir(), required = true } = {}) {
  const file = configPath(env, home);
  if (!fs.existsSync(file)) {
    if (!required) return null;
    fail(`no ${file}: this machine deploys nothing (see docs/guide.md#deploy-devices)`);
  }
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(`${file}: ${e.message}`); }
  if (!isObject(raw)) fail(`${file}: an object`);
  const known = ['device', 'rolesStore', 'bus', 'requireNode', 'deployers', 'projects', 'pollSec', 'stateDir', 'requestMaxAgeMin', 'retry'];
  for (const k of Object.keys(raw)) if (!known.includes(k)) fail(`unknown key ${k} (known: ${known.join(', ')})`);
  if (raw.device !== undefined && !(typeof raw.device === 'string' && DEVICE.test(raw.device))) fail('device: letters, digits, . _ - (max 64)');
  for (const k of ['rolesStore', 'bus']) if (raw[k] !== undefined && !(typeof raw[k] === 'string' && raw[k] && !/[\x00-\x1f]/.test(raw[k]))) fail(`${k}: a store URL`);
  if (raw.requireNode !== undefined) { try { new RegExp(raw.requireNode); } catch { fail('requireNode: a regular expression'); } }
  if (!isObject(raw.projects) || !Object.keys(raw.projects).length) fail('projects: at least one project');
  const projects = {};
  const retry = raw.retry === undefined ? null : retryOf(raw.retry, 'retry');
  for (const [n, p] of Object.entries(raw.projects)) projects[n] = normalizeProject(n, p, { retry });
  const d = raw.deployers ?? {};
  if (!isObject(d)) fail('deployers: { "allowedSigners": "/abs/path", "policySigners"?: "/abs/path", "approvalSigners"?: "/abs/path", "allowSoftwareKeys"?: false }');
  for (const k of Object.keys(d)) if (!['allowedSigners', 'policySigners', 'approvalSigners', 'allowSoftwareKeys'].includes(k)) fail(`deployers: unknown key ${k}`);
  for (const k of ['allowedSigners', 'policySigners', 'approvalSigners']) {
    if (d[k] === undefined || (typeof d[k] === 'string' && path.isAbsolute(d[k]))) continue;
    // Or a list: GitHub logins ("github:<login>", their signing keys, pinned: github-signers.mjs)
    // and absolute paths, mixed.
    const okEntry = (e) => (typeof e === 'string' && (path.isAbsolute(e) || githubLogin(e) !== null));
    if (!(Array.isArray(d[k]) && d[k].length && d[k].length <= 50 && d[k].every(okEntry))) fail(`deployers.${k}: an absolute path, or a list of "github:<login>" and absolute paths (a login: letters, digits and single hyphens, at most 39)`);
  }
  if (d.allowSoftwareKeys !== undefined && typeof d.allowSoftwareKeys !== 'boolean') fail('deployers.allowSoftwareKeys: true or false');
  const pollSec = raw.pollSec ?? 30;
  if (!(Number.isFinite(pollSec) && pollSec >= 1)) fail('pollSec: a number of seconds');
  // A request older than this (by the event's own time) is answered "expired", never run.
  const requestMaxAgeMin = raw.requestMaxAgeMin ?? 60;
  if (!(Number.isFinite(requestMaxAgeMin) && requestMaxAgeMin > 0 && requestMaxAgeMin <= 24 * 60)) fail('requestMaxAgeMin: 1..1440 minutes');
  return { file, device: raw.device ?? null, rolesStore: raw.rolesStore ?? null, bus: raw.bus ?? null,
    requireNode: raw.requireNode ?? null, projects, pollSec, requestMaxAgeMin,
    trust: { allowedSigners: d.allowedSigners ?? null, policySigners: d.policySigners ?? null, approvalSigners: d.approvalSigners ?? null, allowSoftwareKeys: d.allowSoftwareKeys === true },
    stateDir: raw.stateDir ?? path.join(home, '.local', 'state', 'tracegate', 'deploy') };
}

/** Point the role store, the bus and this machine's name at the deploy config's, for this
 * process and every child it starts (deploy.sh's own `tracegate role check` included). */
export function applyMachineEnv(cfg, env = process.env) {
  if (!cfg) return;
  if (cfg.device) env.TRACEGATE_HOST = cfg.device;
  if (cfg.rolesStore) env.TRACEGATE_ROLES_STORE = cfg.rolesStore;
  if (cfg.bus) env.TRACEGATE_BUS = cfg.bus;
}

/** The allowed subset of `args`, or a refusal naming the first that is not. */
export function checkArgs(project, args) {
  for (const a of args) {
    if (NEVER_ARGS.includes(a)) return { ok: false, why: `${a} is never allowed: it turns off a production check` };
    if (!project.args.includes(a)) return { ok: false, why: `${a} is not an allowed argument for ${project.name} (allowed: ${project.args.join(', ') || 'none'})` };
  }
  return { ok: true };
}
