// The pool: which devices there are, what each may do, and which devices may deploy
// each project. One record, in the role store (stores.mjs) under the reserved key
// "@pool", so every machine reads the same answer and every change is a
// compare-and-swap with an audit entry, as a role's is.
//
//   { schema: "tracegate.pool/v1",
//     devices: { "<name>": { capabilities: ["gate", "deploy"], kind, note, updatedAt, updatedBy } },
//     deploy:  { "<project>": { devices: ["<name>", …] | "any", reason, updatedAt, updatedBy } },
//     history: [ { at, host, user, action, subject, from, to, reason } ] }
//
// A DEVICE is anything that can run tracegate under a name: a laptop, a Linux box, a
// cloud runner. Its name is the host name tracegate resolves on it (TRACEGATE_HOST,
// "hostEnv", the Mac's LocalHostName, os.hostname()). Nothing here is cloud-specific.
// Capabilities: "gate" (it runs gates) and "deploy" (it may deploy).
//
// A PROJECT'S DEPLOY TARGET is an ordered list of devices, or "any" (every device with
// the deploy capability). "*" is the default for projects with no entry of their own.
// The order is a preference, shown to people and tools: the first live device listed is
// the primary. Any listed device may claim the project's deployer role; the role lease
// (index.mjs) is what keeps two of them from deploying at once.
//
// Who may hold `deployer:<project>` (and the global `deployer`, project "*"):
//   - a project with a target: only the devices it lists ("any": the deploy-capable ones);
//   - a project with none: any device, unless the pool records that device WITHOUT the
//     deploy capability (an unregistered device keeps today's behaviour);
// The role code checks this before claim, take, renew and accepting a handover, and
// again in `role check` right before the irreversible step: a target changed mid-deploy
// fences the old device there, exactly as a `take` does.
//
// Everything here is pure: the store and the clock come from the caller.

export const POOL_KEY = '@pool';
export const SCHEMA = 'tracegate.pool/v1';
export const CAPABILITIES = Object.freeze(['gate', 'deploy']);
export const ANY = 'any';
export const DEFAULT_PROJECT = '*';
const HISTORY_MAX = 200;
const DEVICE_RE = /^[A-Za-z0-9][\w.-]{0,99}$/;
const PROJECT_RE = /^(?:\*|[\w.@][\w.@-]{0,99})$/;

export class PoolError extends Error {}

/** A record read from the store (or null) as a whole pool. */
export function normalize(data) {
  const p = data && typeof data === 'object' ? data : {};
  return {
    schema: SCHEMA,
    devices: p.devices && typeof p.devices === 'object' ? p.devices : {},
    deploy: p.deploy && typeof p.deploy === 'object' ? p.deploy : {},
    history: Array.isArray(p.history) ? p.history : [],
  };
}

const key = (name) => String(name).toLowerCase();
/** The registered device a name means (names compare without case), or null. */
export function deviceOf(pool, name) {
  const k = key(name);
  const hit = Object.keys(pool.devices).find((d) => key(d) === k);
  return hit ? { name: hit, ...pool.devices[hit] } : null;
}
const can = (dev, cap) => Array.isArray(dev?.capabilities) && dev.capabilities.includes(cap);

/** The project a deployer role is for: `deployer:P` → P, `deployer` → "*", anything else → null. */
export function projectOfRole(role) {
  const [base, ...rest] = String(role).split(':');
  if (base !== 'deployer') return null;
  return rest.length ? rest.join(':') : DEFAULT_PROJECT;
}

/**
 * A project's deploy target: { project, from, rule: 'list'|'any'|'unrestricted', devices, primary }.
 * `from` is the entry that applies (the project's own, or "*"), null when none does.
 */
export function targetOf(pool, project) {
  const own = pool.deploy[project];
  const entry = own ?? pool.deploy[DEFAULT_PROJECT] ?? null;
  const from = own ? project : entry ? DEFAULT_PROJECT : null;
  if (!entry) return { project, from: null, rule: 'unrestricted', devices: [], primary: null, entry: null };
  if (entry.devices === ANY) {
    const devices = Object.keys(pool.devices).filter((d) => can(pool.devices[d], 'deploy')).sort();
    return { project, from, rule: 'any', devices, primary: null, entry };
  }
  const devices = Array.isArray(entry.devices) ? entry.devices : [];
  return { project, from, rule: 'list', devices, primary: devices[0] ?? null, entry };
}

/** May `host` deploy `project`? → { ok, why }. */
export function mayDeploy(pool, project, host) {
  const t = targetOf(pool, project);
  const dev = deviceOf(pool, host);
  if (t.rule === 'unrestricted') {
    if (dev && !can(dev, 'deploy')) return { ok: false, why: `${host} is in the pool without the deploy capability (it has ${dev.capabilities.join(', ') || 'none'})` };
    return { ok: true, why: `no deploy target is set for ${project}` };
  }
  const src = t.from === DEFAULT_PROJECT && project !== DEFAULT_PROJECT ? ' (from "*")' : '';
  if (t.rule === 'any') {
    if (can(dev, 'deploy')) return { ok: true, why: `${project}'s target is any deploy-capable device${src}` };
    return { ok: false, why: `${project}'s target is any deploy-capable device${src}, and ${host} ${dev ? 'lacks the deploy capability' : 'is not in the pool'}` };
  }
  if (t.devices.some((d) => key(d) === key(host))) {
    if (dev && !can(dev, 'deploy')) return { ok: false, why: `${host} is listed for ${project} but has lost the deploy capability` };
    return { ok: true, why: `${host} is a deploy target for ${project}` };
  }
  return { ok: false, why: `${host} is not a deploy target for ${project} (targets${src}: ${t.devices.join(', ') || 'none'})` };
}

// ── edits: each returns the next pool, or throws PoolError ─────────────────────

function stamp(pool, by, now, entry) {
  const h = [...pool.history, { at: new Date(now).toISOString(), host: by.host, user: by.user ?? null, ...entry }];
  return { ...pool, history: h.slice(-HISTORY_MAX) };
}

function parseCaps(v) {
  if (v === undefined || v === null || v === true) throw new PoolError(`--capabilities is required (${CAPABILITIES.join(', ')}, comma-separated, or "none")`);
  const caps = String(v) === 'none' ? [] : String(v).split(',').map((s) => s.trim()).filter(Boolean);
  for (const c of caps) if (!CAPABILITIES.includes(c)) throw new PoolError(`unknown capability "${c}" (known: ${CAPABILITIES.join(', ')})`);
  return [...new Set(caps)].sort();
}

/** Projects whose own target lists `name`. */
const listedIn = (pool, name) => Object.entries(pool.deploy).filter(([, e]) => Array.isArray(e.devices) && e.devices.some((d) => key(d) === key(name))).map(([p]) => p);

export function setDevice(pool, name, { capabilities, kind, note } = {}, by, now) {
  if (!DEVICE_RE.test(String(name ?? ''))) throw new PoolError(`bad device name ${JSON.stringify(name)} (letters, digits, ".", "_" and "-")`);
  const caps = parseCaps(capabilities);
  const had = deviceOf(pool, name);
  const nm = had?.name ?? String(name);
  if (had && can(had, 'deploy') && !caps.includes('deploy')) {
    const uses = listedIn(pool, nm);
    if (uses.length) throw new PoolError(`${nm} is a deploy target for ${uses.join(', ')}; change those targets before taking away its deploy capability`);
  }
  const dev = { capabilities: caps, ...(kind && kind !== true ? { kind: String(kind).slice(0, 40) } : had?.kind ? { kind: had.kind } : {}),
    ...(note && note !== true ? { note: String(note).slice(0, 200) } : had?.note ? { note: had.note } : {}),
    updatedAt: new Date(now).toISOString(), updatedBy: by.host };
  const next = { ...pool, devices: { ...pool.devices, [nm]: dev } };
  return stamp(next, by, now, { action: had ? 'device-set' : 'device-add', subject: nm, from: had ? had.capabilities : null, to: caps, reason: null });
}

export function removeDevice(pool, name, { reason } = {}, by, now) {
  const had = deviceOf(pool, name);
  if (!had) throw new PoolError(`no device ${JSON.stringify(name)} in the pool`);
  const uses = listedIn(pool, had.name);
  if (uses.length) throw new PoolError(`${had.name} is a deploy target for ${uses.join(', ')}; change those targets first`);
  const devices = { ...pool.devices }; delete devices[had.name];
  return stamp({ ...pool, devices }, by, now, { action: 'device-remove', subject: had.name, from: had.capabilities, to: null, reason: reason && reason !== true ? String(reason).slice(0, 500) : null });
}

export function setTarget(pool, project, names, { reason } = {}, by, now) {
  if (!PROJECT_RE.test(String(project ?? ''))) throw new PoolError(`bad project name ${JSON.stringify(project)}`);
  if (!names?.length) throw new PoolError('name at least one device, or "any"');
  let devices;
  if (names.length === 1 && names[0] === ANY) devices = ANY;
  else {
    if (names.includes(ANY)) throw new PoolError('"any" stands alone');
    devices = [];
    for (const n of names) {
      const dev = deviceOf(pool, n);
      if (!dev) throw new PoolError(`${n} is not in the pool; add it first: tracegate pool device set ${n} --capabilities deploy (or run \`tracegate pool join\` on it)`);
      if (!can(dev, 'deploy')) throw new PoolError(`${dev.name} lacks the deploy capability (it has ${dev.capabilities.join(', ') || 'none'})`);
      if (!devices.includes(dev.name)) devices.push(dev.name);
    }
  }
  const prev = pool.deploy[project] ?? null;
  const entry = { devices, reason: reason && reason !== true ? String(reason).slice(0, 500) : null, updatedAt: new Date(now).toISOString(), updatedBy: by.host };
  return stamp({ ...pool, deploy: { ...pool.deploy, [project]: entry } }, by, now,
    { action: 'target-set', subject: project, from: prev?.devices ?? null, to: devices, reason: entry.reason });
}

export function clearTarget(pool, project, { reason } = {}, by, now) {
  const prev = pool.deploy[project];
  if (!prev) throw new PoolError(`${project} has no deploy target of its own`);
  const deploy = { ...pool.deploy }; delete deploy[project];
  return stamp({ ...pool, deploy }, by, now, { action: 'target-clear', subject: project, from: prev.devices, to: null, reason: reason && reason !== true ? String(reason).slice(0, 500) : null });
}
