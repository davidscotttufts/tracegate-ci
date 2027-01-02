// The release bus (optional): what OTHER machines are gating, deploying or releasing.
//
// The broker sees one machine. Two machines that share a repository (two laptops, a
// laptop and a build box) can each start a train or a deploy while the other's is
// running, and neither knows. The bus is one small shared record both can read:
//   state     the live leases, one per running gate, deploy or release, each with the
//             host, session, kind, lane, PRs, tree and a time it expires
//   events/   one create-only JSON object per start, result, end or note
//
// RULES (each has a test in test/bus.mjs and a sabotage witness):
//   - ADVISORY. A lease never holds anything. A reader WARNS that another machine is
//     busy; nothing here ever waits for, refuses or freezes another machine's work.
//   - An expired lease is STALE: a crashed train or a closed laptop lid reads as
//     stale, never as busy. Writes drop leases a day past their expiry.
//   - No lock. The state is written by compare-and-swap on its generation; a writer
//     that lost the race re-reads and re-applies its change.
//   - Never fail the caller. One deadline for the whole call; no CLI, no login,
//     offline, a hung call or a malformed record all return { ok: false, why }, and
//     the command that asked carries on with its own exit code.
//
// Stores:
//   "bus": "gs://bucket[/prefix]"   Google Cloud Storage through the gcloud CLI
//                                   (TRACEGATE_GCLOUD names another binary)
//   "bus": "/shared/dir"            a directory: a shared disk, and every test
//   "bus": "git+<remote>[#<prefix>]" a git remote (src/bus-git.mjs): one ref per event under
//                                   refs/tracegate/bus, no cloud account. About 1-2 s a call.
//                                   {"url": …, "keepDays": 30} (TRACEGATE_BUS_KEEP_DAYS) prunes
//                                   events older than that, at most once a day
//   TRACEGATE_BUS=<url>|off         overrides the config
// Each bucket runs as the account ~/.config/tracegate/accounts.json names for it (src/accounts.mjs);
// `tracegate bus doctor` tests each one.
//
// NOTHING IS LOST WHEN THE BUS IS AWAY (field note 2, 2027-01-01). A claim, release or note the
// store could not take (a transport failure, never a refusal such as the credential scan) goes to
// a local outbox with its original time and event name, and the next bus call on this machine
// sends it first, oldest first, before its own work: a lease end queued in an outage lands before
// the same host's next lease. Event names are create-only, so a resend never posts twice.
//   outbox   TRACEGATE_BUS_OUTBOX, else <ledger>/bus-outbox, else ~/.local/state/tracegate/bus-outbox
//
// A DEVICE THAT WENT QUIET IS LOUD. `bus status --hosts` lists each host's newest sign of life
// (an event, a lease, a listener's presence file, or an outside presence location such as
// "bus": {"url": …, "presence": "gs://bucket/presence"}) and marks "quiet" a host that holds a live
// lease or runs a listener but has written nothing for 15 minutes (TRACEGATE_BUS_QUIET_MIN).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ctx, resolveHost } from './config.mjs';
import { checkIdentity, gcloudSync } from './gcloud.mjs';
import { bucketOf, loadAccounts } from './accounts.mjs';
import { defaultCacheDir, gitBusStore, parseGitBusUrl } from './bus-git.mjs';

export const KINDS = ['gate', 'train', 'deploy', 'release', 'note'];
// About twice each kind's typical length, so a slow run is not read as stale.
export const LEASE_MIN = { gate: 90, train: 180, deploy: 40, release: 40, note: 0 };
const DROP_AFTER_MS = 24 * 3600_000;
const TEXT_MAX = 500;
// A note is read by other sessions and kept for months: refuse anything shaped like a key.
const SECRET = /\b(gh[pousr]_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

/** The configured store, or null when there is none or it is turned off. */
export function busUrl() {
  const env = process.env.TRACEGATE_BUS;
  if (env === 'off') return null;
  if (env) return env;
  let c; try { c = ctx(); } catch { return null; }
  const v = c.bus;
  if (!v) return null;
  return typeof v === 'string' ? v : v.url ?? null;
}

/** An outside presence location (another tool's per-host files in the same bucket), or null. */
export function presenceUrl() {
  if (process.env.TRACEGATE_BUS_PRESENCE) return process.env.TRACEGATE_BUS_PRESENCE === 'off' ? null : process.env.TRACEGATE_BUS_PRESENCE;
  let c; try { c = ctx(); } catch { return null; }
  return c.bus && typeof c.bus === 'object' && typeof c.bus.presence === 'string' ? c.bus.presence : null;
}

const timeoutMs = () => Number(process.env.TRACEGATE_BUS_TIMEOUT_MS) || 10_000;
export const QUIET_MIN = () => Number(process.env.TRACEGATE_BUS_QUIET_MIN) || 15;
const OUTBOX_MAX = 1000;
// Outside a repository (a deploy device's listener), the host is still this machine's name.
const hostName = () => { try { return ctx().host; } catch { return resolveHost(process.env).host; } };
const session = () => process.env.TRACEGATE_SESSION || process.env.CLAUDE_CODE_SESSION_ID || '';
const stamp = (t = new Date()) => t.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const eventName = () => `${stamp()}-${hostName()}-${crypto.randomBytes(3).toString('hex')}.json`;

// ── stores ───────────────────────────────────────────────────────────────────
// Both offer: read() → { gen, data }, write(gen, data) → true | false (lost the race),
// event(name, data), events(n) → [data].

/** A directory. The state is a series of generations, `state/<gen>.json`, and the
 *  highest is current. A write creates the next generation with link(2), which fails
 *  if that name exists, so of two writers exactly one wins, with no lock file. */
function dirStore(root) {
  const st = path.join(root, 'state');
  const ev = path.join(root, 'events');
  const gens = () => { try { return fs.readdirSync(st).map((f) => /^(\d+)\.json$/.exec(f)).filter(Boolean).map((m) => Number(m[1])); } catch { return []; } };
  return {
    read() {
      const g = gens();
      if (!g.length) return { gen: 0, data: null };
      const gen = Math.max(...g);
      return { gen, data: JSON.parse(fs.readFileSync(path.join(st, `${gen}.json`), 'utf8')) };
    },
    write(gen, data) {
      fs.mkdirSync(st, { recursive: true });
      const tmp = path.join(st, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      fs.writeFileSync(tmp, JSON.stringify(data));
      try { fs.linkSync(tmp, path.join(st, `${gen + 1}.json`)); }
      catch (e) { if (e.code === 'EEXIST') return false; throw e; }
      finally { fs.rmSync(tmp, { force: true }); }
      for (const g of gens()) if (g < gen - 20) fs.rmSync(path.join(st, `${g}.json`), { force: true });
      return true;
    },
    event(name, data) {
      fs.mkdirSync(ev, { recursive: true });
      fs.writeFileSync(path.join(ev, name), JSON.stringify(data), { flag: 'wx' });
    },
    events(n) {
      let names = []; try { names = fs.readdirSync(ev).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
      return names.slice(-n).map((f) => { try { return JSON.parse(fs.readFileSync(path.join(ev, f), 'utf8')); } catch { return null; } }).filter(Boolean);
    },
    eventNames() { try { return fs.readdirSync(ev).filter((f) => f.endsWith('.json')).sort(); } catch { return []; } },
    putPresence(host, data) { const d = path.join(root, 'presence'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `${host}.json`), JSON.stringify(data)); },
    presence() { return listTimes(path.join(root, 'presence')); },
    // { data } read; { bad } read but not JSON (skip it); { failed } not read (try again).
    readEvent(name) {
      let text; try { text = fs.readFileSync(path.join(ev, path.basename(name)), 'utf8'); } catch (e) { return { failed: e.code || e.message }; }
      try { return { data: JSON.parse(text) }; } catch { return { bad: 'not JSON' }; }
    },
  };
}

/** Google Cloud Storage through the gcloud CLI. The state object is read pinned to its
 *  generation and written with `--if-generation-match`, so a concurrent write is a 412
 *  and the loser retries. Events are written with `--if-generation-match=0`: create-only. */
function gcsRunner(deadline) {
  const bin = process.env.TRACEGATE_GCLOUD || 'gcloud';
  return (args, input) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('timed out');
    const r = gcloudSync(args, { input, encoding: 'utf8', timeout: left, stdio: ['pipe', 'pipe', 'pipe'] });
    if (r.error) throw new Error(r.error.code === 'ENOENT' ? `${bin} not found` : r.error.code === 'ETIMEDOUT' ? 'timed out' : r.error.message);
    return r;
  };
}
function gcsStore(url, deadline) {
  const base = url.replace(/\/+$/, '');
  const g = gcsRunner(deadline);
  // gcloud's ERROR line says what failed; the lines after it are often only a suggested command.
  const why = (r) => { const l = (r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n'); return (l.find((x) => /^ERROR/.test(x)) ?? l.pop()).slice(0, 200); };
  const notFound = (r) => GCS_MISSING.test(r.stderr || '');
  const obj = `${base}/state.json`;
  return {
    read() {
      const d = g(['storage', 'objects', 'describe', obj, '--format=value(generation)']);
      if (d.status !== 0) { if (notFound(d)) return { gen: 0, data: null }; throw new Error(why(d)); }
      const gen = Number(d.stdout.trim());
      if (!Number.isFinite(gen)) throw new Error(`bad generation ${JSON.stringify(d.stdout.trim())}`);
      const c = g(['storage', 'cat', `${obj}#${gen}`]);
      if (c.status !== 0) { if (notFound(c)) return this.read(); throw new Error(why(c)); } // replaced between the two calls
      return { gen, data: JSON.parse(c.stdout) };
    },
    write(gen, data) {
      const r = g(['storage', 'cp', '-', obj, `--if-generation-match=${gen}`], JSON.stringify(data));
      if (r.status === 0) return true;
      if (/412|precondition/i.test(r.stderr || '')) return false;
      throw new Error(why(r));
    },
    event(name, data) {
      const r = g(['storage', 'cp', '-', `${base}/events/${name}`, '--if-generation-match=0'], JSON.stringify(data));
      if (r.status !== 0) throw new Error(why(r));
    },
    events(n) {
      const l = g(['storage', 'ls', `${base}/events/`]);
      if (l.status !== 0) { if (notFound(l)) return []; throw new Error(why(l)); }
      return l.stdout.split('\n').map((s) => s.trim()).filter((s) => s.endsWith('.json')).sort().slice(-n)
        .map((u) => { const c = g(['storage', 'cat', u]); try { return c.status === 0 ? JSON.parse(c.stdout) : null; } catch { return null; } }).filter(Boolean);
    },
    putPresence(host, data) {
      const r = g(['storage', 'cp', '-', `${base}/presence/${host}.json`], JSON.stringify(data));
      if (r.status !== 0) throw new Error(why(r));
    },
    presence() { return gcsTimes(g, `${base}/presence/`, notFound, why); },
    // One listing, names only: a reader that remembers what it has read fetches just the new ones.
    eventNames() {
      const l = g(['storage', 'ls', `${base}/events/`]);
      if (l.status !== 0) { if (notFound(l)) return []; throw new Error(why(l)); }
      return l.stdout.split('\n').map((s) => s.trim()).filter((s) => s.endsWith('.json')).map((u) => u.slice(u.lastIndexOf('/') + 1)).sort();
    },
    readEvent(name) {
      const c = g(['storage', 'cat', `${base}/events/${path.basename(name)}`]);
      if (c.status !== 0) return { failed: why(c) };
      try { return { data: JSON.parse(c.stdout) }; } catch { return { bad: 'not JSON' }; }
    },
  };
}

function gitStoreFor(url, deadline) {
  const { remote, prefix } = parseGitBusUrl(url);
  let c = null; try { c = ctx(); } catch { /* a deploy device outside a repository */ }
  const keepDays = Number(process.env.TRACEGATE_BUS_KEEP_DAYS) || (c?.bus && typeof c.bus === 'object' && Number(c.bus.keepDays)) || 30;
  return gitBusStore(remote, prefix, { deadline, keepDays, cacheDir: process.env.TRACEGATE_BUS_GIT_CACHE || defaultCacheDir(remote, prefix, process.env, c?.ledger ?? null) });
}

function open({ ms = timeoutMs() } = {}) {
  const url = busUrl();
  if (!url) return null;
  const deadline = Date.now() + ms;
  let store;
  if (url.startsWith('gs://')) store = gcsStore(url, deadline);
  else if (url.startsWith('git+')) store = gitStoreFor(url, deadline);
  else {
    let root = url.replace(/^file:\/\//, '');
    try { root = path.resolve(ctx().root, root); } catch { root = path.resolve(root); }
    store = dirStore(root);
  }
  return { url, store, deadline };
}

// A missing object, or a listing of nothing (a new bus has no events/ yet): empty, not an error.
const GCS_MISSING = /not ?found|404|No URLs matched|matched no objects|does not exist/i;

// ── presence listings: { host, at } from file names and modification times ─────────
const hostOfFile = (f) => path.basename(f).replace(/\.json$/, '');
function listTimes(dir) {
  let names = []; try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
  return names.map((f) => { try { return { host: hostOfFile(f), at: fs.statSync(path.join(dir, f)).mtime.toISOString() }; } catch { return null; } }).filter(Boolean);
}
function gcsTimes(g, prefix, notFound, why) {
  const l = g(['storage', 'ls', '-l', prefix]);
  if (l.status !== 0) { if (notFound(l)) return []; throw new Error(why(l)); }
  return l.stdout.split('\n').map((x) => /^\s*\d+\s+(\S+)\s+(gs:\/\/\S+\.json)\s*$/.exec(x)).filter(Boolean)
    .map((m) => ({ host: hostOfFile(m[2]), at: new Date(Date.parse(m[1])).toISOString() })).filter((x) => x.at !== 'Invalid Date');
}
/** An outside presence location's { host, at } list, through the same kind of store. */
function outsidePresence(url, deadline) {
  if (!url) return [];
  if (url.startsWith('gs://')) {
    const g = gcsRunner(deadline);
    const why = (r) => { const l = (r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n'); return (l.find((x) => /^ERROR/.test(x)) ?? l.pop()).slice(0, 200); };
    return gcsTimes(g, `${url.replace(/\/+$/, '')}/`, (r) => GCS_MISSING.test(r.stderr || ''), why);
  }
  return listTimes(url.replace(/^file:\/\//, ''));
}

// ── the outbox ────────────────────────────────────────────────────────────────
export function outboxDir(env = process.env) {
  if (env.TRACEGATE_BUS_OUTBOX) return env.TRACEGATE_BUS_OUTBOX;
  try { return path.join(ctx().ledger, 'bus-outbox'); } catch { /* outside a repository */ }
  return path.join(env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state'), 'tracegate', 'bus-outbox');
}
/** Queued operations for this bus, oldest first: [{ file, op }]. */
export function outbox(url = busUrl()) {
  const d = outboxDir();
  let names = []; try { names = fs.readdirSync(d).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
  return names.map((f) => { try { return { file: path.join(d, f), op: JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')) }; } catch { return null; } })
    .filter((x) => x && x.op.url === url);
}
let seq = 0;
function enqueue(url, op) {
  const d = outboxDir();
  fs.mkdirSync(d, { recursive: true });
  if (fs.readdirSync(d).filter((f) => f.endsWith('.json')).length >= OUTBOX_MAX) return false;
  // Milliseconds and a per-process sequence: a claim and its release queued in one second drain in order.
  const f = path.join(d, `${String(Date.now()).padStart(14, '0')}-${String(seq++).padStart(6, '0')}-${crypto.randomBytes(3).toString('hex')}.json`);
  fs.writeFileSync(f, JSON.stringify({ ...op, url, queuedAt: new Date().toISOString() }), { flag: 'wx' });
  return true;
}
const exists = (e) => /EEXIST|412|precondition/i.test(e?.code ?? '') || /EEXIST|412|precondition/i.test(e?.message ?? '');

/** Apply one operation to the store. A resend of an event that already landed counts as done. */
function apply(b, op, { late = false } = {}) {
  const post = (kind, fields) => {
    const e = { at: op.at, host: op.host, session: op.session, kind, ...fields, ...(late ? { sentAt: new Date().toISOString() } : {}) };
    try { b.store.event(op.name, e); } catch (x) { if (!(late && exists(x))) throw x; }
    return e;
  };
  if (op.op === 'claim') {
    const l = op.lease;
    // A lease that expired while it waited is history, not a live lease: post its start only.
    if (Date.parse(l.leaseUntil) > Date.now()) update(b, (s) => (s.leases.some((x) => x.id === l.id) ? s : { ...s, leases: [...s.leases, l] }));
    return { event: post('start', { lease: l.id, work: l.kind, lane: l.lane, target: l.target, prs: l.prs }) };
  }
  if (op.op === 'release') {
    let found = null;
    update(b, (s) => ({ ...s, leases: s.leases.filter((l) => (l.id === op.id ? ((found = l), false) : true)) }));
    return { released: !!found, event: post('end', { lease: op.id, work: found?.kind ?? op.work, ...op.fields }) };
  }
  if (op.op === 'note') return { event: post('note', op.fields) };
  throw new Error(`unknown queued operation ${op.op}`);
}

/** Send what is queued for this bus, oldest first, within half the call's time. Stops at the first
 *  failure, keeping the order. Returns how many were sent. */
function drain(b) {
  const q = outbox(b.url);
  if (!q.length) return 0;
  const stop = Date.now() + (b.deadline - Date.now()) / 2;
  let sent = 0;
  for (const { file, op } of q) {
    if (Date.now() > stop) break;
    apply(b, op, { late: true });
    fs.rmSync(file, { force: true });
    sent++;
  }
  return sent;
}

/** One write: drain what is queued, then this operation; on a transport failure, queue it. */
function send(op) {
  const url = busUrl();
  const r = guarded((b) => { drain(b); return apply(b, op); });
  if (r.ok || r.why === 'off' || !url) return r;
  let queued = false; try { queued = enqueue(url, op); } catch { /* an unwritable outbox: report the bus failure */ }
  return { ...r, queued, ...(queued ? {} : { why: `${r.why}; the outbox is full or unwritable, so this was not kept` }) };
}

/** Run `fn` against the store. Never throws: every failure is { ok: false, why }. */
function guarded(fn, opts) {
  let b;
  try { b = open(opts); } catch (e) { return { ok: false, why: e.message }; }
  if (!b) return { ok: false, why: 'off' };
  try { return { ok: true, ...fn(b) }; } catch (e) { return { ok: false, why: e.message || String(e) }; }
}

const clean = (data, now = Date.now()) => ({
  version: 1,
  leases: (Array.isArray(data?.leases) ? data.leases : []).filter((l) => l && typeof l === 'object' && !(Date.parse(l.leaseUntil) + DROP_AFTER_MS < now)),
});

/** Compare-and-swap loop: re-read and re-apply until the write lands or time runs out.
 *  Exported for the tests, which drive it with a store that loses a race on purpose. */
export function update(b, change) {
  for (;;) {
    if (Date.now() > b.deadline) throw new Error('timed out (the state kept changing)');
    const { gen, data } = b.store.read();
    const next = change(clean(data));
    next.updatedAt = new Date().toISOString();
    if (b.store.write(gen, next)) return next;
  }
}

const text = (v) => {
  if (v === undefined || v === null || v === true) return undefined;
  const s = String(v).slice(0, TEXT_MAX);
  if (SECRET.test(s)) throw new Error('refused: the text looks like it contains a credential');
  return s;
};

/** What every operation carries: its original time, host, session and create-only event name. */
const opBase = (op) => ({ op, at: new Date().toISOString(), host: hostName(), session: session() || undefined, name: eventName() });
/** A refusal (bad input) is { ok: false } and never queued; only the store's failures are. */
const refuse = (fn) => { try { return { op: fn() }; } catch (e) { return { ok: false, why: e.message || String(e) }; } };

/** Take a lease for work this machine is starting. Advisory: it never waits. When the bus is away
 *  the lease is queued ({ ok: false, queued: true, id }): the caller releases it by that id as usual. */
export function claim(o = {}) {
  const p = refuse(() => {
    const kind = o.kind && o.kind !== true ? String(o.kind) : 'gate';
    if (!KINDS.includes(kind) || kind === 'note') throw new Error(`claim: kind must be one of ${KINDS.filter((k) => k !== 'note').join(', ')}`);
    const minutes = Number(o.leaseMin) > 0 ? Number(o.leaseMin) : LEASE_MIN[kind];
    const base = opBase('claim');
    const now = new Date(base.at);
    const lease = {
      id: `${base.host}-${stamp(now)}-${crypto.randomBytes(3).toString('hex')}`,
      host: base.host, session: base.session, kind,
      lane: o.lane && o.lane !== true ? String(o.lane) : undefined,
      target: o.target && o.target !== true ? String(o.target) : undefined,
      prs: Array.isArray(o.prs) ? o.prs.map(String).slice(0, 50) : undefined,
      tree: o.tree && o.tree !== true ? String(o.tree) : undefined,
      note: text(o.note),
      startedAt: base.at,
      leaseUntil: new Date(now.getTime() + minutes * 60_000).toISOString(),
    };
    return { ...base, lease };
  });
  if (!p.op) return p;
  const r = send(p.op);
  return { ...r, id: p.op.lease.id, lease: p.op.lease };
}

/** End a lease, with what happened. Releasing a lease that is already gone is fine. */
export function release(id, o = {}) {
  const p = refuse(() => {
    if (!id || id === true) throw new Error('release: a lease id is required');
    return { ...opBase('release'), id: String(id), fields: { result: text(o.result), tree: o.tree && o.tree !== true ? String(o.tree) : undefined, landed: o.landed, rejected: o.rejected } };
  });
  return p.op ? send(p.op) : p;
}

/** A note for the other sessions and machines: `to` is a session, a host, or `*`. */
export function note(o = {}) {
  const p = refuse(() => {
    const t = text(o.text);
    if (!t) throw new Error('note: --text is required');
    return { ...opBase('note'), fields: { to: o.to && o.to !== true ? String(o.to) : '*', text: t } };
  });
  return p.op ? send(p.op) : p;
}

/** A listener's sign of life: `<bus>/presence/<host>.json`, at most every `everyMs`. Never throws. */
let lastPresence = 0;
export function heartbeat(role = 'listener', { everyMs = 5 * 60_000, now = Date.now() } = {}) {
  if (now - lastPresence < everyMs) return { ok: true, skipped: true };
  const r = guarded((b) => { drain(b); b.store.putPresence(hostName(), { host: hostName(), role, at: new Date(now).toISOString() }); return {}; });
  if (r.ok) lastPresence = now;
  return r;
}

const EVENT_NAME = /^(\d{8}T\d{6}Z)-(.+)-[0-9a-f]{6}\.json$/;
const fromStamp = (t) => new Date(`${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)}Z`).toISOString();

/** Each host's newest sign of life, and whether it went quiet. Pure, so it is tested.
 *  signals: { event, lease, listener, presence } → ISO time or undefined. A host is quiet when it
 *  holds a live lease or runs a listener and its newest signal is older than `quietMin`. */
export function hostsOf({ eventNames = [], leases = [], listeners = [], presence = [], now = Date.now(), quietMin = QUIET_MIN() }) {
  const h = new Map();
  const see = (host, kind, at) => {
    if (!host || !at) return;
    const x = h.get(host) ?? { host, signals: {} };
    if (!x.signals[kind] || at > x.signals[kind]) x.signals[kind] = at;
    h.set(host, x);
  };
  for (const n of eventNames) { const m = EVENT_NAME.exec(n); if (m) see(m[2], 'event', fromStamp(m[1])); }
  for (const l of leases) see(l.host, 'lease', l.startedAt);
  for (const p of listeners) see(p.host, 'listener', p.at);
  for (const p of presence) see(p.host, 'presence', p.at);
  return [...h.values()].map((x) => {
    const [kind, at] = Object.entries(x.signals).sort((a, b) => (a[1] < b[1] ? 1 : -1))[0];
    const live = leases.some((l) => l.host === x.host && Date.parse(l.leaseUntil) > now);
    const watched = live || !!x.signals.listener;
    const quiet = watched && now - Date.parse(at) > quietMin * 60_000;
    return { host: x.host, last: { kind, at }, signals: x.signals, liveLease: live, listener: !!x.signals.listener, quiet };
  }).sort((a, b) => a.host.localeCompare(b.host));
}

/** Every lease (live and stale) and the latest events. */
export function busStatus(o = {}) {
  const queued = outbox();
  const r = guarded((b) => {
    if (queued.length && o.drain !== false) drain(b);
    const now = Date.now();
    const host = hostName();
    const { data } = b.store.read();
    const leases = clean(data, now).leases.map((l) => ({ ...l, stale: !(Date.parse(l.leaseUntil) > now), mine: l.host === host }));
    const n = Number(o.n) > 0 ? Number(o.n) : 10;
    const out = { url: b.url, host, leases, events: b.store.events(n) };
    if (o.hosts) {
      let presence = []; let presenceWhy;
      try { presence = outsidePresence(presenceUrl(), b.deadline); } catch (e) { presenceWhy = e.message; }
      out.hosts = hostsOf({ eventNames: b.store.eventNames(), leases, listeners: b.store.presence(), presence, now });
      if (presenceWhy) out.presenceWhy = presenceWhy;
    }
    return out;
  });
  const left = outbox();
  return left.length ? { ...r, outbox: { queued: left.length, since: left[0].op.queuedAt } } : r;
}

/** Events not in `seen` (a Set of event names), oldest first, at most `max` read per call.
 *  One listing of names, then one read per NEW name, so a reader that remembers what it
 *  has seen stays fast on a bus with thousands of events (a deploy listener). `all` is
 *  every name listed, so a caller can mark them seen without reading them. Each event is
 *  { name, data } when read, { name, bad } when read but not JSON, or { name, failed } when
 *  the read itself failed: the caller must leave that one unseen and try it again. */
export function eventsSince(seen, { max = 25, ms = Math.max(timeoutMs(), 60_000) } = {}) {
  return guarded((b) => {
    const all = b.store.eventNames();
    const fresh = all.filter((n) => !seen.has(n)).slice(0, max);
    const events = [];
    for (const name of fresh) {
      if (Date.now() > b.deadline - 2000) break; // the rest next time
      events.push({ name, ...b.store.readEvent(name) });
    }
    return { all, events };
  }, { ms });
}

/** Live leases held by OTHER machines: what a train or deploy should warn about. */
export function othersLive(o = {}) {
  const s = busStatus({ n: 1 });
  if (!s.ok) return s;
  const kinds = o.kinds ?? null;
  return { ok: true, leases: s.leases.filter((l) => !l.mine && !l.stale && (!kinds || kinds.includes(l.kind))) };
}

/** One line per live lease from another machine, for a caller to print. Never throws. */
export function warnings(o = {}) {
  const r = othersLive(o);
  if (!r.ok) return r.why === 'off' ? [] : [`bus: unavailable (${r.why})`];
  return r.leases.map((l) => `WARN bus: ${l.host} is running a ${l.kind}${l.lane ? ` (${l.lane})` : ''}${l.prs?.length ? ` of ${l.prs.join(', ')}` : ''} since ${l.startedAt.slice(11, 16)}Z, lease until ${l.leaseUntil.slice(11, 16)}Z${l.session ? ` [${l.session}]` : ''}`);
}

// ── CLI ──────────────────────────────────────────────────────────────────────
export function bus(sub, o) {
  const fail = (r) => { console.log(`tracegate bus: ${r.why === 'off' ? 'no bus configured ("bus" in tracegate.config.json, or TRACEGATE_BUS)' : `unavailable (${r.why})`}`); return 0; };
  if (sub === 'status' || sub === undefined) {
    const r = busStatus({ ...o, hosts: !o.json || !!o.hosts });
    if (!r.ok) { const q = outbox(); if (q.length) console.log(`tracegate bus: ${q.length} queued here since ${q[0].op.queuedAt} (the bus is away; sent on the next call that reaches it)`); return fail(r); }
    if (o.json) { console.log(JSON.stringify(r, null, 2)); return 0; }
    console.log(`bus ${r.url} (this machine: ${r.host})`);
    if (r.outbox) console.log(`  ${r.outbox.queued} queued here since ${r.outbox.since}: not yet sent`);
    for (const h of r.hosts ?? []) console.log(`  ${h.quiet ? 'QUIET' : 'host '} ${h.host.padEnd(24)} last ${h.last.kind} ${h.last.at}${h.quiet ? `: holds ${h.liveLease ? 'a live lease' : 'a listener'} but wrote nothing for ${QUIET_MIN()} min` : ''}${h.last.kind === 'presence' && h.liveLease ? ' (only presence: its work may be failing)' : ''}`);
    if (!r.leases.length) console.log('  no leases');
    for (const l of r.leases) console.log(`  ${l.stale ? 'STALE' : 'live '} ${l.kind.padEnd(7)} ${l.host}${l.mine ? ' (here)' : ''}${l.lane ? ` ${l.lane}` : ''}${l.prs?.length ? ` [${l.prs.join(', ')}]` : ''}  since ${l.startedAt}  until ${l.leaseUntil}  ${l.id}`);
    for (const e of r.events) console.log(`  ${e.at}  ${e.host}  ${e.kind}${e.work ? ` ${e.work}` : ''}${e.result ? `: ${e.result}` : ''}${e.text ? `: ${e.text}` : ''}${e.to && e.to !== '*' ? ` → ${e.to}` : ''}`);
    return 0;
  }
  if (sub === 'claim') {
    const r = claim({ ...o, leaseMin: o['lease-min'], prs: o.pr && o.pr !== true ? String(o.pr).split(',').filter(Boolean) : undefined });
    if (r.queued) { console.error(`tracegate bus: unavailable (${r.why}); queued, sent when the bus is back`); console.log(r.id); return 0; }
    if (!r.ok) { if (/kind must|refused/.test(r.why)) { console.error(`tracegate bus: ${r.why}`); return 2; } return fail(r); }
    console.log(r.id); return 0;
  }
  if (sub === 'release') { const r = release(o._id, o); if (r.queued) { console.log(`tracegate bus: unavailable (${r.why}); the release of ${o._id} is queued`); return 0; } if (!r.ok) return fail(r); console.log(`tracegate bus: ${r.released ? 'released' : 'no such live lease;'} ${o._id}`); return 0; }
  if (sub === 'note') { const r = note(o); if (r.queued) { console.log(`tracegate bus: unavailable (${r.why}); the note is queued`); return 0; } if (!r.ok) { if (/refused|required/.test(r.why)) { console.error(`tracegate bus: ${r.why}`); return 2; } return fail(r); } console.log('tracegate bus: note sent'); return 0; }
  if (sub === 'warn') { for (const w of warnings()) console.log(w); return 0; }
  if (sub === 'doctor') return busDoctor(o);
  throw new Error('bus: status [--json] [--hosts] [--n 10] | claim --kind gate|train|deploy|release [--lane l] [--pr a,b] [--lease-min m] [--note t] | release <id> [--result r] | note --text t [--to session|host|*] | warn | doctor [--json]');
}

/** `tracegate bus doctor`: each bucket this machine uses (the bus, the role store, and every bucket
 *  accounts.json names), the account it runs as, whether that account can get a token, and a read of
 *  the bus. Unlike every other bus verb it exits 1 on a problem: it is asked for, never in a gate. */
export function busDoctor(o = {}) {
  const rows = []; const say = (level, check, detail) => rows.push({ level, check, detail });
  const url = busUrl();
  let store = null; try { store = process.env.TRACEGATE_ROLES_STORE || ctx().roles?.store || null; } catch { /* outside a repo */ }
  let named = [];
  try { named = Object.keys(loadAccounts({ fresh: true })).filter((b) => b !== '*'); say('ok', 'accounts', Object.keys(loadAccounts()).length ? `${Object.keys(loadAccounts()).length} entr${Object.keys(loadAccounts()).length === 1 ? 'y' : 'ies'}` : 'no accounts.json: every bucket runs as gcloud\'s active account'); }
  catch (e) { say('fail', 'accounts', e.message); }
  const buckets = [...new Set([bucketOf(url), bucketOf(store), ...named].filter(Boolean))];
  for (const b of buckets) {
    const r = checkIdentity(`gs://${b}`);
    const uses = [b === bucketOf(url) && 'bus', b === bucketOf(store) && 'role store', named.includes(b) && !(b === bucketOf(url) || b === bucketOf(store)) && 'accounts.json'].filter(Boolean).join(', ');
    say(r.ok ? 'ok' : 'fail', `identity:${b}`, `${r.line} [${uses}]`);
  }
  if (!url) say('warn', 'bus', 'no bus configured ("bus" in tracegate.config.json, or TRACEGATE_BUS)');
  else { const st = busStatus({ n: 1 }); say(st.ok ? 'ok' : 'fail', 'bus', st.ok ? `${url}: ${st.leases.length} lease(s) read` : `${url}: unavailable (${st.why})`); }
  const failed = rows.filter((r) => r.level === 'fail').length;
  if (o.json) console.log(JSON.stringify({ ok: !failed, checks: rows }, null, 2));
  else { for (const r of rows) console.log(`  ${r.level === 'ok' ? '✓' : r.level === 'warn' ? '!' : '✗'} ${r.check.padEnd(28)} ${r.detail}`); console.log(failed ? `bus doctor: ${failed} problem(s)` : 'bus doctor: ready'); }
  return failed ? 1 : 0;
}
