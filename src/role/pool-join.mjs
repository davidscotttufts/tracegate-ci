// `tracegate pool join` and `tracegate pool approve`: adding a machine to the pool is one
// command on it and one signed click by a person (docs/design/pool-join.md).
//
// JOIN, on the new machine, in a checkout of a project that uses the pool:
//   1. When the role store is a GitHub repo ("roles.store": "git+https://github.com/o/r" or
//      its scp-style ssh form), it checks `gh auth status` and that this GitHub account can
//      write that repo. Being a collaborator on the pool repo IS pool membership.
//   2. When it joins with "deploy" and the machine has no deploy config yet, it writes one
//      from the project's device template ("pool": {"device": {...}} in tracegate.config.json),
//      once, printing every command it will run. It never overwrites a deploy config, and
//      nothing reads the template again: deploys keep reading only the machine-local file,
//      so a later commit cannot change what this machine runs (docs/design/deploy-device.md).
//   3. It records the device in the pool: PENDING, unless it is the pool's first device.
//   4. With a deploy config, it remembers that it joined (deploy/state.mjs): from then on
//      it deploys only under an admission signed by one of its own approvers.
//   5. It runs `deploy doctor`, which says what is still missing.
//
// APPROVE, by a person, anywhere: signs the device's admission (role/pool.mjs admitPayload)
// with their SSH key and stores it. An agent must not run it (hooks/lease-guard.mjs).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configPath, loadDeployConfig } from '../deploy/config.mjs';
import { defaultSigningKey, sign } from '../deploy/sign.mjs';
import { rememberPoolJoined } from '../deploy/state.mjs';
import { EX, RoleError, guardStore, me, mutate, settings, storeOf } from './index.mjs';
import { ADMIT_NAMESPACE, POOL_KEY, PoolError, admitDevice, admitPayload, deviceOf, isPending, joinDevice, normalize } from './pool.mjs';

const gh = () => process.env.TRACEGATE_GH || 'gh';

/** The GitHub repo a role store URL names ("owner/repo"), or null when it is not one. */
export function githubRepoOf(url) {
  const m = /^git\+(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?(?:#.*)?$/.exec(String(url ?? ''));
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Can this machine's GitHub account write the pool repo? → { ok, why, login? }. */
export function githubAccess(repo) {
  const run = (args) => spawnSync(gh(), args, { encoding: 'utf8', timeout: 30_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  const who = run(['api', 'user', '--jq', '.login']);
  if (who.error?.code === 'ENOENT') return { ok: false, why: 'the GitHub CLI (gh) is not installed: install it, then `gh auth login`' };
  if (who.status !== 0) return { ok: false, why: 'not signed in to GitHub: run `gh auth login`' };
  const login = who.stdout.trim();
  const perm = run(['api', `repos/${repo}`, '--jq', '.permissions.push']);
  if (perm.status !== 0) return { ok: false, why: `${login} cannot see ${repo}: ask a pool owner to invite ${login} as a collaborator`, login };
  if (perm.stdout.trim() !== 'true') return { ok: false, why: `${login} can read ${repo} but not write it: ask a pool owner for write access`, login };
  return { ok: true, why: `${login} can write ${repo}`, login };
}

/** The project's device template with {home}, {device} and {user} filled in. */
export function fillTemplate(tpl, { home = os.homedir(), device, user = os.userInfo().username } = {}) {
  const fill = (v) => (typeof v === 'string' ? v.replaceAll('{home}', home).replaceAll('{device}', device).replaceAll('{user}', user)
    : Array.isArray(v) ? v.map(fill) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v);
  return { ...fill(tpl), device };
}

/** Every command a deploy config would run, for a person to read before it is written. */
const commandsOf = (cfg) => Object.entries(cfg.projects ?? {}).flatMap(([n, p]) => [...(p.install ?? []).map((c) => `${n}: install  ${c}`), `${n}: deploy   ${typeof p.command === 'string' ? p.command : p.command?.run}`]);

export function join(o = {}) {
  const s = settings();
  const out = [];
  const log = (m) => { out.push(m); if (!o.json) console.log(m); };
  const caps = String(o.capabilities ?? '');
  // 1. GitHub membership, when the pool lives in a GitHub repo.
  const repo = githubRepoOf(s.url);
  if (repo && !o['skip-github']) {
    const a = githubAccess(repo);
    if (!a.ok) throw new RoleError(EX.STORE, `pool join: ${a.why}`);
    log(`✓ github  ${a.why}`);
  }
  // 2. The deploy config, from the project's template, once.
  let wrote = null;
  const file = configPath();
  if (caps.split(',').includes('deploy')) {
    if (fs.existsSync(file)) log(`✓ config  ${file} exists; left as it is`);
    else {
      const tpl = s.c?.pool?.device;
      if (!tpl || typeof tpl !== 'object') log(`! config  no deploy config (${file}) and no device template in the project ("pool": {"device": {...}}): roles work as they are, but \`tracegate deploy\` needs that config (docs/design/deploy-device.md)`);
    }
    if (!fs.existsSync(file) && s.c?.pool?.device && typeof s.c.pool.device === 'object') {
      const tpl = s.c.pool.device;
      const cfg = fillTemplate(tpl, { device: s.host });
      if (!cfg.rolesStore && s.url) cfg.rolesStore = s.url;
      if (!cfg.bus && s.c?.bus) cfg.bus = typeof s.c.bus === 'string' ? s.c.bus : s.c.bus.url;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      wrote = file;
      log(`✓ config  wrote ${file} from the project's device template. It will run:`);
      for (const c of commandsOf(cfg)) log(`            ${c}`);
    }
  }
  // 3. The pool record.
  const st = storeOf(o, s);
  const by = me(s);
  let next;
  try {
    next = normalize(mutate(st, POOL_KEY, (data, now) => {
      try { return joinDevice(normalize(data), s.host, o, by, now); } catch (e) { if (e instanceof PoolError) throw new RoleError(EX.USAGE, e.message); throw e; }
    }));
  } catch (e) {
    if (wrote) { fs.rmSync(wrote, { force: true }); log(`  removed ${wrote} again: the join did not happen`); }
    throw e;
  }
  const dev = deviceOf(next, s.host);
  // 4. Remember the join on a deploy device.
  let dcfg = null;
  if (fs.existsSync(file)) {
    try { dcfg = loadDeployConfig(); } catch (e) { log(`! config  ${e.message}`); }
    if (dcfg && dev.joinedAt) rememberPoolJoined(dcfg, s.host, dev.joinedAt);
  }
  if (isPending(dev)) log(`… pool    ${dev.name}: pending with ${dev.capabilities.join(', ') || 'no capabilities'}. A pool owner approves it with \`tracegate pool approve ${dev.name}\`, or Approve on the control tower's Pool panel. Until then it does nothing.`);
  else log(`✓ pool    ${dev.name}: in the pool with ${dev.capabilities.join(', ') || 'no capabilities'}`);
  return { device: dev, wrote, pending: isPending(dev), deployConfig: !!dcfg };
}

/** `tracegate pool approve <device>`: a person signs the device's admission. */
export function approve(name, o = {}) {
  if (!name || name === true) throw new RoleError(EX.USAGE, 'pool approve: name a device');
  const s = settings();
  const st = storeOf(o, s);
  const pool = normalize(guardStore(() => st.read(POOL_KEY)).data);
  const dev = deviceOf(pool, name);
  if (!dev) throw new RoleError(EX.USAGE, `no device ${JSON.stringify(name)} in the pool`);
  if (!isPending(dev)) throw new RoleError(EX.USAGE, `${dev.name} is not pending`);
  const payload = admitPayload(dev.name, dev.capabilities, dev.joinedAt);
  if (o['print-payload']) { process.stdout.write(payload); return { payload }; }
  let signature = o.signature && o.signature !== true ? fs.readFileSync(String(o.signature), 'utf8') : null;
  if (!signature) {
    try { signature = sign(payload, ADMIT_NAMESPACE, o.key && o.key !== true ? String(o.key) : defaultSigningKey()); } catch (e) { throw new RoleError(EX.USAGE, `pool approve: ${e.message}`); }
  }
  const by = me(s);
  const next = normalize(mutate(st, POOL_KEY, (data, now) => {
    try {
      const cur = deviceOf(normalize(data), dev.name);
      if (cur?.joinedAt !== dev.joinedAt || admitPayload(cur.name, cur.capabilities, cur.joinedAt) !== payload) throw new PoolError(`${dev.name} joined again or changed while you approved: run approve again`);
      return admitDevice(normalize(data), dev.name, { signature, signer: `${by.host} (${by.user ?? '?'})` }, by, now);
    } catch (e) { if (e instanceof PoolError) throw new RoleError(EX.USAGE, e.message); throw e; }
  }));
  return { device: deviceOf(next, dev.name) };
}
