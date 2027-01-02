// `tracegate deploy-target …` (and the shared code of `tracegate pool …`, pool-cmd.mjs): read
// and change the pool (pool.mjs) in the role store. Every write is a compare-and-swap with an audit entry.
//
// Who may change it: anyone whose machine can write the role store. That store is the
// pool's membership: a machine signed into it and running tracegate may change any
// setting, and every change records the device and user that made it.
import { EX, RoleError, guardStore, me, mutate, settings, storeOf } from './index.mjs';
import {
  ANY, DEFAULT_PROJECT, POOL_KEY, PoolError, clearTarget, isPending, mayDeploy, normalize, removeDevice, setDevice, setSetting, setTarget, targetOf,
} from './pool.mjs';

export const DEPLOY_TARGETS_SCHEMA = 'tracegate.deploy-targets/v1';
const VALUE_FLAGS = new Set(['reason', 'capabilities', 'kind', 'note', 'project', 'key', 'signature']);

/** The bare words of an argv, skipping flags and the values of the flags that take one. */
export function positionals(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    if (a.startsWith('--')) { if (!a.includes('=') && VALUE_FLAGS.has(a.slice(2)) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++; continue; }
    out.push(a);
  }
  return out;
}

const roleFor = (project) => (project === DEFAULT_PROJECT ? 'deployer' : `deployer:${project}`);

function open(opts) {
  const s = settings();
  return { s, st: storeOf(opts, s) };
}

function edit(opts, fn) {
  const { s, st } = open(opts);
  const by = me(s);
  const next = mutate(st, POOL_KEY, (data, now) => {
    try { return fn(normalize(data), by, now); } catch (e) { if (e instanceof PoolError) throw new RoleError(EX.USAGE, e.message); throw e; }
  });
  return { s, st, pool: normalize(next) };
}

/**
 * Everything a dashboard or an agent needs: the devices, each project's deploy target,
 * who holds its deployer role now, and whether THIS device may deploy it.
 */
export function snapshot(opts = {}) {
  const { s, st } = open(opts);
  const pool = normalize(guardStore(() => st.read(POOL_KEY)).data);
  const projects = new Set(Object.keys(pool.deploy));
  for (const p of [opts.project, s.repo].flat()) if (p && p !== true) projects.add(String(p));
  if (opts.project && opts.project !== true) for (const p of [...projects]) if (p !== String(opts.project)) projects.delete(p);
  const now = Date.now();
  const rows = [...projects].sort((a, b) => (a === DEFAULT_PROJECT) - (b === DEFAULT_PROJECT) || a.localeCompare(b)).map((project) => {
    const t = targetOf(pool, project);
    const role = roleFor(project);
    const rec = guardStore(() => st.read(role)).data;
    const isLive = !!rec?.holder && Date.parse(rec.until) > now;
    const holder = rec?.holder ? { host: rec.holder.host, user: rec.holder.user ?? null, epoch: rec.epoch, until: rec.until, live: isLive,
      allowed: mayDeploy(pool, project, rec.holder.host).ok } : null;
    return { project, role, rule: t.rule, from: t.from, devices: t.devices, primary: t.primary,
      reason: t.entry?.reason ?? null, updatedAt: t.entry?.updatedAt ?? null, updatedBy: t.entry?.updatedBy ?? null,
      holder, thisDevice: mayDeploy(pool, project, s.host) };
  });
  const devices = Object.entries(pool.devices).map(([name, d]) => ({ name, capabilities: d.capabilities ?? [], kind: d.kind ?? null, note: d.note ?? null, updatedAt: d.updatedAt ?? null, updatedBy: d.updatedBy ?? null,
    status: isPending(d) ? 'pending' : 'active', joinedAt: d.joinedAt ?? null, approvedBy: d.admit?.by ?? null, approvedAt: d.admit?.at ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    schema: DEPLOY_TARGETS_SCHEMA, host: s.host, repo: s.repo ?? null, store: st.kind ?? null, generatedAt: new Date(now).toISOString(),
    devices, gateDevices: devices.filter((d) => d.status === 'active' && d.capabilities.includes('gate')).map((d) => d.name),
    deployDevices: devices.filter((d) => d.status === 'active' && d.capabilities.includes('deploy')).map((d) => d.name),
    pendingDevices: devices.filter((d) => d.status === 'pending').map((d) => d.name),
    settings: pool.settings ?? {}, projects: rows, history: pool.history.slice(-20),
  };
}

export function setDeployTarget(project, devices, opts = {}) {
  if (!project || project === true) throw new RoleError(EX.USAGE, 'deploy-target set: name a project ("*" is the default for every project)');
  return edit(opts, (pool, by, now) => setTarget(pool, String(project), devices.map(String), opts, by, now));
}
export function clearDeployTarget(project, opts = {}) {
  if (!project || project === true) throw new RoleError(EX.USAGE, 'deploy-target clear: name a project');
  return edit(opts, (pool, by, now) => clearTarget(pool, String(project), opts, by, now));
}
export function setPoolDevice(name, opts = {}) {
  if (!name || name === true) throw new RoleError(EX.USAGE, 'pool device set: name a device');
  return edit(opts, (pool, by, now) => setDevice(pool, String(name), opts, by, now));
}
export function setPoolSetting(name, value, opts = {}) {
  if (!name || name === true) throw new RoleError(EX.USAGE, 'pool set: name a setting (peers)');
  if (value !== null && (value === undefined || value === true)) throw new RoleError(EX.USAGE, `pool set ${name}: give a value`);
  return edit(opts, (pool, by, now) => setSetting(pool, String(name), value === null ? null : String(value), opts, by, now));
}
export function removePoolDevice(name, opts = {}) {
  if (!name || name === true) throw new RoleError(EX.USAGE, 'pool device remove: name a device');
  return edit(opts, (pool, by, now) => removeDevice(pool, String(name), opts, by, now));
}

// ── printing ───────────────────────────────────────────────────────────────────
export const PEERS_EQUAL_LINE = "every device acts within its own deploy authority; none waits for another device's answer; notes between devices are FYI";
export const describePeers = (settings) => (settings?.peers === 'equal' ? `peers: equal — ${PEERS_EQUAL_LINE}` : 'peers: not set');

function describeProject(p) {
  const target = p.rule === 'unrestricted' ? 'none set: any device not recorded without "deploy"'
    : p.rule === 'any' ? `any deploy-capable device (${p.devices.join(', ') || 'none yet'})` : p.devices.map((d, i) => (i === 0 ? `${d} (primary)` : d)).join(', ');
  const h = p.holder;
  const holder = !h ? 'nobody' : `${h.host} at epoch ${h.epoch}${h.live ? ` until ${h.until}` : ' (expired)'}${h.allowed ? '' : ' — NOT a target any more: its next `role check` fails'}`;
  return [`${p.project}${p.from === DEFAULT_PROJECT && p.project !== DEFAULT_PROJECT ? ' (target from "*")' : ''}`,
    `  target   ${target}${p.updatedBy ? `  [set by ${p.updatedBy} ${p.updatedAt}${p.reason ? `: ${p.reason}` : ''}]` : ''}`,
    `  ${p.role.padEnd(8)} held by ${holder}`,
    `  here     ${p.thisDevice.ok ? 'may deploy' : 'may NOT deploy'} (${p.thisDevice.why})`].join('\n');
}

export function print(snap, { json } = {}) {
  if (json) { console.log(JSON.stringify(snap, null, 2)); return; }
  console.log(`pool (${snap.store ?? '?'} store; this device: ${snap.host})`);
  console.log(`  ${describePeers(snap.settings)}`);
  if (!snap.devices.length) console.log('  no devices recorded (`tracegate pool join --capabilities gate,deploy` on each machine)');
  for (const d of snap.devices) console.log(`  ${d.name.padEnd(24)} ${(d.capabilities.join(',') || 'none').padEnd(12)} ${d.status === 'pending' ? `PENDING since ${d.joinedAt} (\`tracegate pool approve ${d.name}\`) ` : ''}${d.kind ?? ''}${d.note ? `  ${d.note}` : ''}`);
  for (const p of snap.projects) console.log(`\n${describeProject(p)}`);
  if (!snap.projects.length) console.log('\nno deploy targets set: every device may deploy every project (`tracegate deploy-target set <project> <device…>`)');
}

export function run(fn) {
  try { return fn() ?? EX.OK; } catch (e) {
    if (!(e instanceof RoleError)) throw e;
    console.error(`tracegate: ${e.message}`);
    return e.exitCode;
  }
}

/** `tracegate deploy-target show [<project>] | set <project> <device…>|any [--reason r] | clear <project>`. */
export function deployTargetCli(sub, argv, o = {}) {
  const [, project, ...devices] = positionals(argv);
  return run(() => {
    if (sub === 'show' || sub === undefined) { print(snapshot({ ...o, project: project ?? o.project }), { json: o.json }); return EX.OK; }
    if (sub === 'set') {
      const { pool, s } = setDeployTarget(project, devices, o);
      const t = targetOf(pool, project);
      console.log(`${project}: deploy target is now ${t.rule === 'any' ? 'any deploy-capable device' : t.devices.join(', ')} (set by ${s.host})`);
      const snap = snapshot({ ...o, project });
      const h = snap.projects[0]?.holder;
      if (h?.live && !h.allowed) console.log(`  ${h.host} holds ${roleFor(project)} at epoch ${h.epoch} and is no longer a target: it cannot renew, and its next \`role check\` fails, so it stops before its traffic shift. Nothing is killed.`);
      return EX.OK;
    }
    if (sub === 'clear') { clearDeployTarget(project, o); console.log(`${project}: deploy target cleared${project === DEFAULT_PROJECT ? '' : ' (the "*" default applies, if set)'}`); return EX.OK; }
    console.error(`usage: tracegate deploy-target show [<project>] [--json] | set <project> <device…>|${ANY} [--reason "…"] | clear <project> [--reason "…"]`);
    return EX.USAGE;
  });
}
