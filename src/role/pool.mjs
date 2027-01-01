// The pool: which devices there are, what each may do, and which devices may deploy
// each project. One record, in the role store (stores.mjs) under the reserved key
// "@pool", so every machine reads the same answer and every change is a
// compare-and-swap with an audit entry, as a role's is.
//
//   { schema: "tracegate.pool/v1",
//     devices: { "<name>": { capabilities: ["gate", "deploy"], kind, note, updatedAt, updatedBy,
//                            status?: "pending", joinedAt?, admit?: { payload, signature, by, at } } },
//     deploy:  { "<project>": { devices: ["<name>", …] | "any", reason, updatedAt, updatedBy } },
//     settings: { peers: "equal" },   (optional; a setting that is not set has no key)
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
// JOINING (`tracegate pool join`): a device that joins a pool which already has an active
// device is recorded PENDING with the capabilities it asked for. A pending device has no
// capability at all: it cannot be a deploy target, hold a deployer role or gate. A person
// admits it (`tracegate pool approve <device>`, or Approve on the control tower's Pool panel)
// by signing admitPayload() with their SSH key; the signature is stored in the device's entry.
// The first device of an empty pool is active at once (someone has to start the pool).
// The joined device itself remembers that it joined (deploy/run.mjs), and from then on
// deploys only while its entry carries an admission signed by one of ITS approvers: a repo
// writer who edits the record to drop "pending" does not make it deploy.
//
// POOL SETTINGS apply to every device. `peers: "equal"` says the devices are equal
// members: each one, and the agent on it, acts within its own deploy authority and its own
// signed policy, and never waits for another device's (or its owner's) answer. Notes
// between devices are information, not requests for permission. It changes no check: it
// is what `pool show`, `deploy doctor` and the agents' session brief (hooks/pool-brief.mjs) say.
//
// Everything here is pure: the store and the clock come from the caller.

export const POOL_KEY = '@pool';
export const SCHEMA = 'tracegate.pool/v1';
export const CAPABILITIES = Object.freeze(['gate', 'deploy']);
export const ANY = 'any';
export const DEFAULT_PROJECT = '*';
export const PEER_MODES = Object.freeze(['equal']);
export const SETTINGS = Object.freeze({ peers: PEER_MODES });
const HISTORY_MAX = 200;
const DEVICE_RE = /^[A-Za-z0-9][\w.-]{0,99}$/;
const PROJECT_RE = /^(?:\*|[\w.@][\w.@-]{0,99})$/;

export class PoolError extends Error {}

/** Only the settings this version knows, with values it knows; null when none is set. */
function cleanSettings(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {};
  for (const [k, modes] of Object.entries(SETTINGS)) if (modes.includes(v[k])) out[k] = v[k];
  return Object.keys(out).length ? out : null;
}

/** A record read from the store (or null) as a whole pool. */
export function normalize(data) {
  const p = data && typeof data === 'object' ? data : {};
  return {
    schema: SCHEMA,
    devices: p.devices && typeof p.devices === 'object' ? p.devices : {},
    deploy: p.deploy && typeof p.deploy === 'object' ? p.deploy : {},
    ...(cleanSettings(p.settings) ? { settings: cleanSettings(p.settings) } : {}),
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
/** A pending device (joined, not yet admitted) has no capability at all. */
export const isPending = (dev) => dev?.status === 'pending';
const can = (dev, cap) => !isPending(dev) && Array.isArray(dev?.capabilities) && dev.capabilities.includes(cap);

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
    if (isPending(dev)) return { ok: false, why: `${host} joined the pool and waits for a person to approve it (\`tracegate pool approve ${dev.name}\`)` };
    if (dev && !can(dev, 'deploy')) return { ok: false, why: `${host} is in the pool without the deploy capability (it has ${dev.capabilities.join(', ') || 'none'})` };
    return { ok: true, why: `no deploy target is set for ${project}` };
  }
  const src = t.from === DEFAULT_PROJECT && project !== DEFAULT_PROJECT ? ' (from "*")' : '';
  if (isPending(dev)) return { ok: false, why: `${host} joined the pool and waits for a person to approve it (\`tracegate pool approve ${dev.name}\`)` };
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
    // A pending device stays pending (only a signed approval admits it), and a joined
    // device keeps its admission: the device itself re-checks it against these capabilities.
    ...(isPending(had) ? { status: 'pending' } : {}), ...(had?.joinedAt ? { joinedAt: had.joinedAt } : {}), ...(had?.admit ? { admit: had.admit } : {}),
    updatedAt: new Date(now).toISOString(), updatedBy: by.host };
  const next = { ...pool, devices: { ...pool.devices, [nm]: dev } };
  return stamp(next, by, now, { action: had ? 'device-set' : 'device-add', subject: nm, from: had ? had.capabilities : null, to: caps, reason: null });
}

/** Set (or, with value null, unset) a pool-wide setting. */
export function setSetting(pool, name, value, { reason } = {}, by, now) {
  const k = String(name ?? '');
  if (!Object.hasOwn(SETTINGS, k)) throw new PoolError(`unknown pool setting ${JSON.stringify(name)} (known: ${Object.keys(SETTINGS).join(', ')})`);
  if (value !== null && !SETTINGS[k].includes(value)) throw new PoolError(`bad value ${JSON.stringify(value)} for ${k} (known: ${SETTINGS[k].join(', ')})`);
  const from = pool.settings?.[k] ?? null;
  const rest = { ...(pool.settings ?? {}) }; delete rest[k];
  const merged = value === null ? rest : { ...rest, [k]: value };
  const next = { ...pool }; delete next.settings;
  if (Object.keys(merged).length) next.settings = merged;
  return stamp(next, by, now, { action: value === null ? 'pool-unset' : 'pool-set', subject: k, from, to: value,
    reason: reason && reason !== true ? String(reason).slice(0, 300) : null });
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
      if (isPending(dev)) throw new PoolError(`${dev.name} is pending: approve it first (\`tracegate pool approve ${dev.name}\`)`);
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

// ── joining and admission ──────────────────────────────────────────────────────

export const ADMIT_NAMESPACE = 'tracegate-pool-admit';
/** The exact text a person signs to admit a device: its name, the capabilities it asked
 * for, and when it joined (so an admission never carries over to a later join). */
export const admitPayload = (name, capabilities, joinedAt) =>
  `tracegate.pool-admit/v1\ndevice ${String(name).toLowerCase()}\ncapabilities ${[...capabilities].sort().join(',') || 'none'}\njoined ${joinedAt}\n`;

const active = (pool) => Object.values(pool.devices).filter((d) => !isPending(d));

/**
 * `tracegate pool join` on device `name`. The first device of an empty pool is active; any
 * other joins pending. A device already active that asks for no more than it has stays
 * active (re-running join is harmless); asking for more makes it pending again.
 */
export function joinDevice(pool, name, { capabilities, kind, note } = {}, by, now) {
  if (!DEVICE_RE.test(String(name ?? ''))) throw new PoolError(`bad device name ${JSON.stringify(name)} (letters, digits, ".", "_" and "-")`);
  const caps = parseCaps(capabilities);
  const had = deviceOf(pool, name);
  const nm = had?.name ?? String(name);
  const keeps = had && !isPending(had) && caps.every((c) => had.capabilities?.includes(c));
  if (keeps) return setDevice(pool, nm, { capabilities: caps, kind, note }, by, now);
  if (!active(pool).length || (active(pool).length === 1 && had && !isPending(had))) {
    const next = setDevice(pool, nm, { capabilities: caps, kind, note }, by, now);
    return { ...next, history: [...next.history.slice(0, -1), { ...next.history.at(-1), action: 'device-join', reason: 'first device of the pool: active at once' }] };
  }
  if (had && can(had, 'deploy') && listedIn(pool, nm).length && !caps.includes('deploy')) throw new PoolError(`${nm} is a deploy target for ${listedIn(pool, nm).join(', ')}; change those targets first`);
  const at = new Date(now).toISOString();
  const dev = { capabilities: caps, status: 'pending', joinedAt: at, ...(kind && kind !== true ? { kind: String(kind).slice(0, 40) } : had?.kind ? { kind: had.kind } : {}),
    ...(note && note !== true ? { note: String(note).slice(0, 200) } : had?.note ? { note: had.note } : {}), updatedAt: at, updatedBy: by.host };
  return stamp({ ...pool, devices: { ...pool.devices, [nm]: dev } }, by, now, { action: 'device-join', subject: nm, from: had ? had.capabilities : null, to: caps, reason: 'pending: waits for a person to approve it' });
}

/** Admit a pending device with a person's signature over admitPayload(). The signature is
 * checked where it matters, on the device (deploy/run.mjs); the caller checks its shape. */
export function admitDevice(pool, name, { signature, signer } = {}, by, now) {
  const had = deviceOf(pool, name);
  if (!had) throw new PoolError(`no device ${JSON.stringify(name)} in the pool`);
  if (!isPending(had)) throw new PoolError(`${had.name} is not pending (it is active with ${had.capabilities.join(', ') || 'no capabilities'})`);
  if (typeof signature !== 'string' || !signature.includes('BEGIN SSH SIGNATURE')) throw new PoolError('approve: a signature is required');
  const at = new Date(now).toISOString();
  const payload = admitPayload(had.name, had.capabilities, had.joinedAt);
  const { name: _n, status: _s, ...rest } = had;
  const dev = { ...rest, admit: { payload, signature, by: signer ?? `${by.host} (${by.user ?? '?'})`, at }, updatedAt: at, updatedBy: by.host };
  return stamp({ ...pool, devices: { ...pool.devices, [had.name]: dev } }, by, now, { action: 'device-approve', subject: had.name, from: 'pending', to: had.capabilities, reason: null });
}

/** The capabilities an admission's payload grants (null when it is not one). */
export function admittedCapabilities(payload) {
  const m = /^tracegate\.pool-admit\/v1\ndevice (\S+)\ncapabilities (\S+)\njoined (\S+)\n$/.exec(String(payload ?? ''));
  return m ? { device: m[1], capabilities: m[2] === 'none' ? [] : m[2].split(','), joinedAt: m[3] } : null;
}
