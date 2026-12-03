// Talking to the broker: a connection (starting the broker if none is running),
// request/response calls, and `tracegate lease`, which runs a command under a lease.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokerConfig, brokerDir, EX_PROTOCOL, legacySocketPath, ledgerIdentity, logLimits, packageVersion, PROTOCOL, REATTACH_PROTOCOL, socketPath } from './paths.mjs';

// The broker-only entry: autostart loads nothing but the broker (see main.mjs).
const MAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'main.mjs');
export const EX_TEMPFAIL = 75; // preempted: try again later
const REASK = Symbol('reask'); // lease(): the broker went away while the request was queued
export { EX_PROTOCOL }; // the broker on the socket cannot serve this client (76)

/** The broker on the socket cannot serve this client. Nothing is started beside it. */
export class BrokerProtocolError extends Error {
  constructor(message) { super(message); this.code = 'EBROKERPROTO'; this.exitCode = EX_PROTOCOL; }
}

const warned = new Set();
const warnOnce = (key, text) => { if (warned.has(key)) return; warned.add(key); process.stderr.write(`tracegate broker: ${text}\n`); };

/**
 * Connect, starting a broker in the background if none answers, then shake hands.
 * `need` is the lowest broker protocol this caller can use (2 for --on-demand): an
 * older broker on the socket is refused with BrokerProtocolError, never replaced and
 * never run beside. `hello` adds fields to the handshake (owner, pid).
 */
export async function connect({ autostart = true, timeoutMs = 8000, need = 1, hello = {} } = {}) {
  let sock = socketPath();
  // The socket sits in a temp dir: never talk to one another user put there.
  const mine = (p) => {
    if (typeof process.getuid !== 'function') return;
    let st = null; try { st = fs.lstatSync(p); } catch { /* none yet */ }
    if (st && st.uid !== process.getuid()) throw new Error(`refusing the broker socket ${p}: it belongs to uid ${st.uid}, not to you (${process.getuid()})`);
  };
  mine(sock);
  const tryAt = (p) => new Promise((resolve, reject) => {
    const s = net.connect(p);
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
  // After a host rename, an older broker (≤ 0.11.1) listens on the socket named by the
  // NEW host name (paths.mjs). Use it, and say so: never start a second queue beside it.
  const legacy = legacySocketPath();
  const tryLegacy = async () => {
    if (!legacy) return null;
    try { mine(legacy); return wrap(await tryAt(legacy)); } catch (e) { if (e.code === undefined) throw e; return null; }
  };
  const viaLegacy = (c) => {
    warnOnce(`legacy:${legacy}`, `a broker started by an older tracegate-ci answers on ${legacy}, the socket named by this machine's current host name; this client's socket is ${sock}. Using it, so the machine keeps one queue. Stop it once its jobs end (\`tracegate broker stop\`) so a current broker starts`);
    sock = legacy; return c;
  };
  let c = null;
  try { c = wrap(await tryAt(sock)); } catch (e) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(e.code)) throw e;
    const old = await tryLegacy();
    if (old) c = viaLegacy(old);
    else if (!autostart) throw e;
  }
  if (!c) {
    const r = await start(sock, timeoutMs, () => tryAt(sock), tryLegacy);
    c = r.legacy ? viaLegacy(r.c) : r.c;
  }
  try { await handshake(c, sock, need, hello); } catch (e) { c.close(); throw e; }
  return c;
}

async function handshake(c, sock, need, extra) {
  const me = ledgerIdentity();
  let mine = null; try { mine = brokerConfig(); } catch { /* not in a repo, or a bad scope: no comparison */ }
  const ref = `hello-${process.pid}-${Date.now()}`;
  const reply = await new Promise((resolve) => {
    const t = setTimeout(() => { off(); resolve(null); }, 30_000); // generous: a broker on a swapping machine answers slowly
    // A 0.10.x broker answers hello without a ref; anything newer echoes it.
    const off = c.on((m) => {
      if ((m.type === 'hello' && (m.ref === ref || m.ref === undefined)) || (m.type === 'error' && m.ref === ref)) { clearTimeout(t); off(); resolve(m); }
    });
    c.send({ op: 'hello', ref, protocol: PROTOCOL, version: packageVersion(), ...me, ...(mine ? { capacity: mine.capacity } : {}), ...extra });
  });
  if (!reply) throw new BrokerProtocolError(`the broker on ${sock} did not answer the handshake within 30 s; nothing was started beside it (stop it with \`tracegate broker stop\`, or kill the pid in ${path.join(brokerDir(), 'broker.pid')})`);
  if (reply.type === 'error') throw new BrokerProtocolError(`${reply.error}. Upgrade this repo's tracegate-ci, or run a broker of its own with TRACEGATE_BROKER_SCOPE=ledger`);
  const theirs = Number.isInteger(reply.protocol) ? reply.protocol : 1;
  const who = `the broker on ${sock} (pid ${reply.pid ?? '?'}, tracegate-ci ${reply.version ?? (theirs === 1 ? '0.10.x or older' : '?')}, protocol ${theirs}${reply.startedBy?.repo ? `, started by ${reply.startedBy.repo}` : ''})`;
  if (theirs < need) throw new BrokerProtocolError(`${who} cannot honour this request: it needs protocol ${need} or later, and an older broker would silently ignore what it adds. Nothing was started beside it. Stop it once its jobs end (\`tracegate broker stop\`) so the next lease starts a current one`);
  if (theirs < PROTOCOL) {
    const lacks = [...(theirs < 2 ? ['record which repo a job came from', 'serve --on-demand'] : []), ...(theirs < REATTACH_PROTOCOL ? ['keep a running lease across its own restart', 'check nesting against process ancestry'] : [])];
    warnOnce(`old:${sock}`, `${who} is older than this client (protocol ${PROTOCOL}); it does not ${lacks.join(', or ')}. Stop it once its jobs end to start a current one`);
  }
  if (mine && Number.isInteger(reply.capacity) && reply.capacity !== mine.capacity && reply.startedBy?.ledger !== me.ledger) {
    warnOnce(`cap:${sock}`, `${who} hands out ${reply.capacity} token(s); this repo's config gives ${mine.capacity}. One broker serves the whole machine, and the config of the repo that started it wins until it exits${reply.startedBy?.config ? ` (${reply.startedBy.config})` : ''}`);
  }
  c.broker = reply;
}

async function start(sock, timeoutMs, tryOnce, tryLegacy = async () => null) {
  const dir = brokerDir();
  fs.mkdirSync(dir, { recursive: true });
  // The broker's stdout log is bounded like its event log: one rotated copy.
  const logPath = path.join(dir, 'broker.log');
  let lim; try { lim = brokerConfig().log; } catch { lim = logLimits(); }
  try { if (fs.statSync(logPath).size > lim.maxBytes) fs.renameSync(logPath, `${logPath}.1`); } catch { /* none yet */ }
  const out = fs.openSync(logPath, 'a');
  // Another client may have started one meanwhile: the duplicate exits (server.mjs listen).
  const child = spawn(process.execPath, [MAIN, 'serve'], { detached: true, stdio: ['ignore', out, out], env: process.env });
  child.unref();
  const until = Date.now() + timeoutMs;
  for (;;) {
    await new Promise((r) => setTimeout(r, 100));
    try { return { c: wrap(await tryOnce()), legacy: false }; } catch (e) {
      // The one we started saw an older broker on the legacy socket and stepped aside.
      const old = await tryLegacy();
      if (old) return { c: old, legacy: true };
      if (Date.now() > until) throw new Error(`no broker on ${sock} after starting one (see ${path.join(dir, 'broker.log')}): ${e.code ?? e.message}`);
    }
  }
}

function wrap(s) {
  s.setEncoding('utf8');
  let buf = '';
  let ref = 0;
  const waiting = new Map();
  const listeners = new Set();
  s.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.ref !== undefined && waiting.has(m.ref)) { waiting.get(m.ref)(m); waiting.delete(m.ref); }
      for (const l of listeners) l(m);
    }
  });
  let dead = false;
  const closed = new Promise((r) => s.once('close', () => {
    dead = true;
    // A call still waiting will never be answered: fail it rather than hang the caller.
    for (const [, fn] of waiting) fn({ type: 'error', error: 'the broker connection closed' });
    waiting.clear(); r();
  }));
  s.on('error', () => { /* 'close' follows */ });
  return {
    socket: s,
    closed,
    get dead() { return dead; },
    on: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    send: (msg) => { if (!dead) s.write(JSON.stringify(msg) + '\n'); },
    call(msg) {
      const r = ++ref;
      return new Promise((resolve, reject) => {
        if (dead) { reject(new Error('the broker connection closed')); return; }
        waiting.set(r, (m) => (m.type === 'error' ? reject(Object.assign(new Error(m.error), { code: m.code })) : resolve(m)));
        s.write(JSON.stringify({ ...msg, ref: r }) + '\n');
      });
    },
    close: () => s.end(),
  };
}

/** One-shot calls for status, explain, history and cancel. */
export async function call(msg, opts) {
  const c = await connect(opts);
  try { return await c.call(msg); } finally { c.close(); }
}

/**
 * Phase 0.5c: a make-compatible jobserver for one lease. GNU make 4.4+, Ninja
 * 1.13+, cargo and rustc read `--jobserver-auth=fifo:PATH` from MAKEFLAGS: each
 * job beyond the first takes one byte from the FIFO and puts it back when done,
 * so a whole build tree stays within the lease's grant. The lease itself is the
 * implicit first token, so the FIFO holds tokens − 1. Returns null for one token.
 */
export function makeJobserver(tokens) {
  if (!(tokens > 1)) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-js-'));
  const fifo = path.join(dir, 'jobserver');
  const r = spawnSync('mkfifo', ['-m', '600', fifo]);
  if (r.status !== 0) { fs.rmSync(dir, { recursive: true, force: true }); return null; }
  // Held open read-write by the lease for its whole life: a FIFO with no writer
  // left reads EOF, which make treats as a broken jobserver.
  const fd = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
  fs.writeSync(fd, Buffer.alloc(tokens - 1, '+'));
  const flags = `-j${tokens} --jobserver-auth=fifo:${fifo}`;
  return {
    fifo, flags,
    env: { MAKEFLAGS: flags, CARGO_MAKEFLAGS: flags },
    /** Tokens back in the FIFO now (a child that died holding one leaks it until the lease ends). */
    available() { const b = Buffer.alloc(tokens); let n = 0; try { n = fs.readSync(fd, b, 0, tokens, null); } catch { n = 0; } if (n > 0) fs.writeSync(fd, b.subarray(0, n)); return n; },
    close() { try { fs.closeSync(fd); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

/**
 * `tracegate lease [--class c] [--tokens n] [--min-tokens m] [--mem-per-token MB]
 *                  [--exclusive] [--est s] [--label l] [--deadline-min m] [--requeue]
 *                  [--on-demand] -- <command…>`
 * `--on-demand` (I12) is for work a person asked for now, such as a deploy: it goes
 * ahead of every queued job and preemptible work yields to it at once; it still
 * never stops a running gate. It needs a protocol-2 broker: against an older one it
 * exits 76 (EX_PROTOCOL) without running the command, rather than be quietly queued.
 * Waits for a grant, runs the command with TRACEGATE_LEASE / TRACEGATE_FENCE /
 * TRACEGATE_TOKENS / VITEST_MAX_WORKERS (the granted width, which under adaptive
 * capacity may be less than --tokens and no less than --min-tokens), and
 * TRACEGATE_CONTENDED=1 when the broker started it on a busy machine past its
 * starvation limit. Releases on exit, forwards the exit code. Preempted: SIGTERM
 * to the command's process group, exit 75 (or requeue). `--jobserver` also
 * exports a make jobserver sized to the grant (makeJobserver, Phase 0.5c).
 */
export async function lease(o, argv) {
  if (!argv.length) throw new Error('lease: nothing to run (put the command after --)');
  const req = {
    op: 'request',
    class: o.class && o.class !== true ? o.class : 'adhoc',
    tokens: o.tokens !== undefined ? Number(o.tokens) : 1,
    minTokens: o['min-tokens'] !== undefined ? Number(o['min-tokens']) : undefined,
    memPerToken: o['mem-per-token'] !== undefined ? Number(o['mem-per-token']) : undefined,
    exclusive: !!o.exclusive,
    est: o.est !== undefined ? Number(o.est) : undefined,
    label: o.label && o.label !== true ? o.label : argv.join(' ').slice(0, 120),
    parent: process.env.TRACEGATE_LEASE || undefined,
    deadline: o['deadline-min'] !== undefined ? Date.now() + Number(o['deadline-min']) * 60_000 : undefined,
    ...ledgerIdentity(),
    ...(o['on-demand'] ? { onDemand: true } : {}),
  };
  const quiet = !!o.quiet;
  const say = (m) => { if (!quiet) process.stderr.write(`tracegate lease: ${m}\n`); };
  // --role (src/role/): the command runs only while THIS host holds the role, at the
  // epoch it held when the lease was asked for. Loaded only when used, so the broker
  // files can still be vendored on their own.
  let role = null;
  if (o.role && o.role !== true) {
    const R = await import('../role/index.mjs');
    const fence = () => {
      const s = R.status(String(o.role));
      if (!s.mine) throw new R.RoleError(R.EX.FENCED, `${s.role} is not held by ${s.host} (holder: ${s.record?.holder?.host ?? 'nobody'}${s.record?.holder && !s.live ? ', expired' : ''}, epoch ${s.record?.epoch ?? 0}). Claim it first: tracegate role claim ${s.role}`);
      return s;
    };
    try {
      const s = fence();
      role = { R, name: s.role, epoch: s.record.epoch, ttlMs: Math.max(60_000, Date.parse(s.record.until) - Date.parse(s.record.renewedAt ?? s.record.since)) };
    } catch (e) {
      if (!(e instanceof R.RoleError)) throw e;
      process.stderr.write(`tracegate lease: refused: ${e.message}\n`); return e.exitCode;
    }
    role.recheck = () => { try { R.check(role.name, { epoch: role.epoch }); return null; } catch (e) { if (e instanceof R.RoleError) return e; throw e; } };
  }
  const hello = { owner: `${process.pid}`, pid: process.pid };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Loud whatever --quiet says: from here on the command runs without a lease.
  const lost = (id, why) => process.stderr.write(`\n!!! tracegate lease: ${id}: the lease is LOST (${why}). The command keeps running WITHOUT a lease, so its tokens may be granted to another job.\n\n`);
  let reasks = 0;
  for (;;) {
    let c;
    try { c = await connect({ need: req.onDemand ? 2 : 1, hello }); } catch (e) {
      if (e.code !== 'EBROKERPROTO') throw e;
      process.stderr.write(`tracegate lease: ${e.message}\n`); return EX_PROTOCOL;
    }
    const rc = await new Promise((resolve) => {
      let id = null; let child = null; let preempted = false; let lastSay = 0; let fence = null; let exited = false;
      const running = () => !!child && child !== true && !exited;
      const onMsg = (conn) => (m) => {
        if (conn !== c) return; // a connection a reattach replaced
        if (m.type === 'queued' && !id) {
          id = m.id;
          say(`${id} queued — ${m.explain?.text ?? ''}`); lastSay = Date.now();
          if (m.parentRefused) say(`${id} is not nested: ${m.parentRefused}`);
        } else if (m.type === 'accepted' && !id) {
          id = m.id;
          if (m.parentRefused) say(`${id} is not nested: ${m.parentRefused}`);
        } else if (m.type === 'granted' && m.id === (id ?? m.id) && !child) {
          id = m.id; fence = m.fence;
          say(`${id} granted ${m.tokens} token(s)${m.memMB ? ` and ${m.memMB} MB` : ''}, fence ${m.fence}${m.nested ? ' (inside the parent lease)' : ''}`);
          if (m.contended) say(`${id} starts CONTENDED: the machine stayed busy past the starvation limit, so a red here is not evidence on its own`);
          // The role may have moved while this lease waited in the queue.
          const gone = role?.recheck();
          if (gone) { process.stderr.write(`tracegate lease: refused at grant: ${gone.message}\n`); child = true; c.call({ op: 'release', id }).catch(() => {}).finally(() => { c.close(); resolve(gone.exitCode); }); return; }
          const contended = m.contended || process.env.TRACEGATE_CONTENDED === '1';
          // A nested lease runs inside its parent's grant: it inherits the parent's jobserver.
          const js = o.jobserver && !m.nested ? makeJobserver(m.tokens) : null;
          if (js) say(`${id} jobserver ${js.fifo} with ${m.tokens - 1} token(s) (MAKEFLAGS=${js.flags})`);
          child = spawn(argv[0], argv.slice(1), {
            stdio: 'inherit', detached: true,
            env: { ...process.env, TRACEGATE_LEASE: id, TRACEGATE_FENCE: String(m.fence), TRACEGATE_TOKENS: String(m.tokens), VITEST_MAX_WORKERS: String(m.tokens),
              ...(contended ? { TRACEGATE_CONTENDED: '1' } : {}), ...(js ? js.env : {}),
              ...(role ? { TRACEGATE_ROLE: role.name, TRACEGATE_ROLE_EPOCH: String(role.epoch) } : {}) },
          });
          // Keep the role alive while the command runs. Losing it stops nothing: the
          // command's own `role check --epoch` before its irreversible step fails.
          if (role) {
            const beat = setInterval(() => {
              try { role.R.renew(role.name, { epoch: role.epoch, ttl: `${Math.round(role.ttlMs / 1000)}s` }); } catch (e) {
                clearInterval(beat);
                process.stderr.write(`\n!!! tracegate lease: ${role.name} epoch ${role.epoch} is LOST (${e.message}). The command keeps running; its next \`tracegate role check ${role.name} --epoch ${role.epoch}\` fails.\n\n`);
              }
            }, Math.min(5 * 60_000, Math.max(1000, Math.floor(role.ttlMs / 3))));
            beat.unref();
            child.on('exit', () => clearInterval(beat));
          }
          if (js) child.on('exit', () => { const back = js.available(); if (back < m.tokens - 1) say(`${id} jobserver: ${m.tokens - 1 - back} token(s) were never returned (a child died holding them)`); js.close(); });
          const fwd = (sig) => { try { process.kill(-child.pid, sig); } catch { /* gone */ } };
          process.on('SIGINT', () => fwd('SIGINT'));
          process.on('SIGTERM', () => fwd('SIGTERM'));
          child.on('exit', (code, sig) => {
            exited = true;
            const r = preempted ? EX_TEMPFAIL : code ?? (sig ? 128 + (os.constants.signals[sig] ?? 1) : 1);
            finish(preempted ? 'preempted' : 'done').finally(() => resolve(r));
          });
          child.on('error', (e) => { exited = true; say(`could not start ${argv[0]}: ${e.message}`); finish('done').finally(() => resolve(127)); });
        } else if (m.type === 'preempt' && m.id === id && running()) {
          preempted = true;
          say(`${id} preempted for ${m.by} — stopping the command`);
          try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
          setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 10_000).unref();
        } else if (m.type === 'ended' && m.id === id) {
          if (child) { say(`${id} ended by the broker (${m.reason}) — stopping the command`); preempted = true; try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } }
          else { say(`${id} ${m.reason === 'deadline' ? 'expired before it could start' : `ended (${m.reason})`}`); c.close(); resolve(m.reason === 'deadline' ? EX_TEMPFAIL : 1); }
        } else if (m.type === 'error' && m.ref === undefined) {
          // Only a refusal of the request itself (calls carry a ref and are answered to their caller).
          say(`broker refused: ${m.error}`); c.close(); resolve(2);
        }
      };
      // Release, on the connection that holds the lease. If the broker restarted and no
      // reattach happened yet, take the lease back first so it ends now, not when this
      // process exits (which, under --requeue, it does not).
      const finish = async (reason) => {
        if (!c.dead) { await c.call({ op: 'release', id, reason }).catch(() => {}); c.close(); return; }
        let c2 = null;
        try {
          c2 = await connect({ autostart: false, hello });
          await c2.call({ op: 'reattach', id, fence });
          await c2.call({ op: 'release', id, reason });
        } catch { /* the broker ends it when this process exits */ } finally { c2?.close(); }
      };
      // The broker restarted (or died) under a running command: a protocol-3 broker kept
      // the lease for this live holder; take it back. Anything else is said loudly.
      const reattach = async () => {
        say(`${id} lost the broker connection; reattaching (the command keeps running)`);
        for (let i = 0; i < 20 && running(); i++) {
          await sleep(Math.min(250 * (i + 1), 2000));
          if (!running()) return;
          let c2;
          try { c2 = await connect({ hello }); } catch (e) { if (e.code === 'EBROKERPROTO') { lost(id, e.message); return; } continue; }
          const theirs = Number.isInteger(c2.broker?.protocol) ? c2.broker.protocol : 1;
          if (theirs < REATTACH_PROTOCOL) { c2.close(); lost(id, `the broker now on the socket (pid ${c2.broker?.pid ?? '?'}, protocol ${theirs}) does not keep leases across a restart; upgrade it`); return; }
          try { await c2.call({ op: 'reattach', id, fence }); } catch (e) { c2.close(); lost(id, e.message); return; }
          if (!running()) { await c2.call({ op: 'release', id, reason: preempted ? 'preempted' : 'done' }).catch(() => {}); c2.close(); return; }
          bind(c2);
          say(`${id} reattached to the broker (pid ${c2.broker?.pid ?? '?'}), fence ${fence}`);
          return;
        }
        if (running()) lost(id, 'no broker answered for ~30 s');
      };
      const bind = (conn) => {
        c = conn;
        conn.on(onMsg(conn));
        conn.closed.then(() => {
          if (conn !== c) return;
          if (!child) { resolve(id ? REASK : 2); return; }
          if (running()) reattach();
        });
      };
      const heartbeat = setInterval(() => {
        if (child || !id || quiet || c.dead || Date.now() - lastSay < 60_000) return;
        c.call({ op: 'explain', id }).then((e) => { say(`${id} still waiting — ${e.text}`); lastSay = Date.now(); }).catch(() => {});
      }, 5_000);
      heartbeat.unref();
      bind(c);
      c.send(req);
    });
    // The broker went away while this lease was queued: ask the next one, a few times.
    if (rc === REASK) {
      if (++reasks > 5) { say('lost the broker while queued, 5 times; giving up'); return 1; }
      say('lost the broker while queued; asking again'); await sleep(500 * reasks); continue;
    }
    if (rc === EX_TEMPFAIL && o.requeue) { say('requeueing'); continue; }
    return rc;
  }
}

/**
 * `tracegate observe --class c [--tokens n] [--label l] [--yield] --watch-pid P [--quiet]`
 * Phase 0.5b (I10): register work that is coordinated by something else, without
 * waiting. The broker grants it at once and records whether it WOULD have waited,
 * and behind whom; its tokens count, and P's process tree is measured. The holder
 * stays connected until P exits, then exits itself. Meant to be started in the
 * background by an existing script: `tracegate observe … --watch-pid $$ &`.
 * It never blocks, never fails its caller, and ignores preemption (it logs it).
 * `--yield` (I11): preemptible leases yield to it and wait while it lives.
 */
export async function observe(o) {
  const pid = Number(o['watch-pid']);
  if (!(Number.isInteger(pid) && pid > 1)) throw new Error('observe: --watch-pid <pid> is required');
  const alive = () => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const quiet = !!o.quiet;
  const say = (m) => { if (!quiet) process.stderr.write(`tracegate observe: ${m}\n`); };
  let c;
  try { c = await connect({ hello: { owner: `observe:${pid}`, pid } }); } catch (e) { say(`no broker (${e.message}); nothing recorded`); return 0; }
  c.on((m) => {
    if (m.type === 'granted') say(`${m.id} registered with ${m.tokens} token(s)${m.memMB ? `, ${m.memMB} MB` : ''}`);
    else if (m.type === 'preempt') say(`${m.id}: the broker would have preempted this for ${m.by} (observe: not acted on)`);
    else if (m.type === 'error') say(`broker refused: ${m.error}`);
  });
  c.send({ op: 'request', observe: true, ...(o.yield ? { yield: true } : {}), class: o.class && o.class !== true ? o.class : 'adhoc', tokens: o.tokens !== undefined ? Number(o.tokens) : 1,
    exclusive: !!o.exclusive, label: o.label && o.label !== true ? o.label : `pid ${pid}`, ...ledgerIdentity() });
  await new Promise((resolve) => {
    const t = setInterval(() => { if (!alive()) { clearInterval(t); resolve(); } }, 2000);
    c.closed.then(() => { clearInterval(t); resolve(); });
  });
  c.close();
  return 0;
}
