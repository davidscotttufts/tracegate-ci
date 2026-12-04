// The broker process: owns the clock, the unix socket and the event log, and
// drives the pure scheduler in core.mjs.
//
// Liveness (I3): a lease lives exactly as long as the connection that asked for
// it. The kernel closes a socket when its process dies, SIGKILL included, so no
// stale-lock cleanup exists that could race (the classic mkdir-lock failure).
//
// Restart (I3, protocol 3): when the BROKER dies instead, every connection closes
// while its holders keep working. Each `enqueue` records its holder's identity (pid
// and start time, proc.mjs). A starting broker keeps every running lease whose holder
// is still that same process ("restore"), and ends the rest; a kept lease ends when
// its holder exits, checked every few seconds, or is taken back by its holder with
// `reattach`. So a restart never hands a live holder's tokens to someone else. Queued
// jobs are cancelled: their clients ask again.
//
// Nesting (I2): a request is inside a running lease when its process descends from
// that lease's holder. TRACEGATE_LEASE names the parent, and is believed when the
// ancestry confirms it or cannot be read; a request from a descendant that lost the
// variable is still nested, and one that inherited a stray variable is not.
//
// Scope (paths.mjs): by default one broker serves every repo on the host. The first
// one to start keeps ITS repo's config; `hello` tells each client who that was, and
// the client warns when its own config disagrees.
//
// Persistence (I8): every state change is an event appended to
// <broker dir>/events.jsonl BEFORE it is acted on. On start the log is
// replayed; jobs a previous broker left queued are closed with reason
// `broker-restart`, and running ones are restored or ended (above). Past
// `log.maxMB` the log is rotated to events.jsonl.1 (… up to `log.keep` files), and
// the new one starts with a `checkpoint` event holding the replayed state, so what
// was learned survives and the newest events are always in the current file.
//
// Adaptive capacity (I9): every `sampleSeconds` it reads the machine (sampler.mjs)
// and the memory of each lease's process tree, asks adapt.mjs for the budgets,
// and logs a `capacity` event when they change. Each release records the peak
// memory of the job's tree, which is what the next run of that job reserves.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ctx } from '../config.mjs';
import { adapt, changed, deriveDefaults } from './adapt.mjs';
import { apply, checkpointOf, explain, initialState, queueOf, runningOf, schedule, snapshot } from './core.mjs';
import { brokerConfig, brokerDir, legacySocketPath, ledgerIdentity, MIN_CLIENT_PROTOCOL, packageVersion, PROTOCOL, socketPath } from './paths.mjs';
import { ancestorsOfAsync, startOf, startOfAsync, stillRunning, stillRunningAsync } from './proc.mjs';
import { hardware, sample } from './sampler.mjs';

const ADVISOR_TIMEOUT_MS = 10_000;
const HOLDER_CHECK_MS = 3_000; // how often a lease with no connection checks on its holder

/** The last `n` events, newest last, from events.jsonl and then its rotated files. */
export function tailEvents(logFile, n, keep = 50) {
  let out = [];
  for (let k = 0; k <= keep && out.length < n; k++) {
    let text; try { text = fs.readFileSync(k ? `${logFile}.${k}` : logFile, 'utf8'); } catch { if (k) break; continue; }
    const evs = text.trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    out = [...evs, ...out];
  }
  return out.slice(-n);
}

export async function serve({ quiet = false } = {}) {
  const cfg = brokerConfig();
  const dir = brokerDir();
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, 'events.jsonl');
  const sock = socketPath();
  let outLogLine = null; // set once broker.log is known (below)
  const log = (...a) => { if (quiet) return; console.log(new Date().toISOString(), ...a); outLogLine?.(a); };
  const version = packageVersion();
  // Who started this broker: its config is the one in force for every repo it serves.
  const startedBy = { ...ledgerIdentity(), config: (() => { try { return ctx().configPath; } catch { return null; } })() };

  // Every memory default is a share of THIS machine (the config is shared by all).
  const hw = await hardware();
  const policy = deriveDefaults(cfg.adaptive, hw);

  // An older broker (≤ 0.11.1) on the socket named by the CURRENT host name serves
  // this machine already: starting beside it would make two queues (paths.mjs).
  // Checked before anything is written.
  const legacy = legacySocketPath();
  if (legacy && await answers(legacy)) {
    console.error(`tracegate broker: an older broker already serves this machine on ${legacy} (named by the current host name); not starting a second one. Stop it once its jobs end (\`tracegate broker stop\`)`);
    process.exit(0);
  }

  // ── the lock: one broker per directory, taken before any replay ───────────
  // A duplicate `serve` (two clients autostarting at once, a service beside an
  // autostarted broker) must not replay the live broker's log and append to it
  // before it notices the socket. It exits here having written nothing.
  const lockFile = path.join(dir, 'broker.lock');
  const lock = takeLock(lockFile);
  if (!lock.ok) {
    console.error(`tracegate broker: another broker is already serving ${dir} (pid ${lock.pid}, ${lockFile}); exiting without touching its files${lock.unknown ? '. Its start time could not be checked, so it is presumed alive: if no broker answers on its socket, stop that pid or remove the lock file' : ''}`);
    process.exit(0);
  }
  const releaseLock = () => { try { if (fs.readFileSync(lockFile, 'utf8') === lock.text) fs.rmSync(lockFile, { force: true }); } catch { /* gone */ } };

  // ── broker.log: bounded by size, here ─────────────────────────────────────
  // A client that starts the broker points its stdout and stderr at
  // <dir>/broker.log (client.mjs). When fd 1 IS that file, it is rotated by size
  // here, the way logrotate's copytruncate does: copied to broker.log.1, then
  // truncated in place, so the descriptors stay valid and crash output still lands.
  const outLog = path.join(dir, 'broker.log');
  let outBytes = -1; // -1: stdout is not broker.log, nothing to rotate
  try { const a = fs.fstatSync(1); const b = fs.statSync(outLog); if (a.isFile() && a.ino === b.ino && a.dev === b.dev) outBytes = a.size; } catch { /* a tty, a pipe, or no broker.log */ }
  const rotateOutLog = () => {
    try {
      fs.copyFileSync(outLog, `${outLog}.1`);
      fs.ftruncateSync(1, 0);
      outBytes = 0;
    } catch { outBytes = -1; /* best effort: never let logging stop the broker */ }
  };
  if (outBytes > cfg.log.maxBytes) rotateOutLog();
  outLogLine = (a) => {
    if (outBytes < 0) return;
    outBytes += 26 + Buffer.byteLength(a.join(' '));
    if (outBytes > cfg.log.maxBytes) { try { outBytes = fs.fstatSync(1).size; } catch { /* keep the estimate */ } if (outBytes > cfg.log.maxBytes) rotateOutLog(); }
  };

  // ── replay ────────────────────────────────────────────────────────────────
  const st = initialState({ capacity: cfg.capacity, classes: cfg.classes, defaultTokenMB: policy.defaultTokenMB, starvationS: policy.starvationS });
  // A rotation that died between its two renames left the new log beside the old one.
  if (!fs.existsSync(logFile) && fs.existsSync(`${logFile}.new`)) fs.renameSync(`${logFile}.new`, logFile);
  if (fs.existsSync(logFile)) {
    for (const line of fs.readFileSync(logFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { apply(st, JSON.parse(line)); } catch { /* a torn last line is skipped */ }
    }
  }
  // ── rotation ──────────────────────────────────────────────────────────────
  // events.jsonl → .1 → .2 …, at most `keep` kept. The new log is written beside the
  // old one first and renamed into place, so a crash leaves one whole log either way.
  let logBytes = 0; try { logBytes = fs.statSync(logFile).size; } catch { /* new */ }
  const rotate = () => {
    const { keep } = cfg.log;
    const cp = { seq: st.seq + 1, at: Date.now(), type: 'checkpoint', state: checkpointOf(st) };
    const line = JSON.stringify(cp) + '\n';
    fs.writeFileSync(`${logFile}.new`, line);
    for (let k = keep + 1; fs.existsSync(`${logFile}.${k}`); k++) fs.rmSync(`${logFile}.${k}`, { force: true });
    for (let k = keep; k >= 2; k--) if (fs.existsSync(`${logFile}.${k - 1}`)) fs.renameSync(`${logFile}.${k - 1}`, `${logFile}.${k}`);
    if (fs.existsSync(logFile)) fs.renameSync(logFile, `${logFile}.1`);
    fs.renameSync(`${logFile}.new`, logFile);
    apply(st, cp);
    logBytes = Buffer.byteLength(line);
  };
  const emit = (ev) => {
    const e = { seq: st.seq + 1, at: Date.now(), ...ev };
    const line = JSON.stringify(e) + '\n';
    fs.appendFileSync(logFile, line);
    apply(st, e);
    logBytes += Buffer.byteLength(line);
    if (logBytes > cfg.log.maxBytes) rotate();
    return e;
  };
  if (st.capacity !== cfg.capacity) st.capacity = cfg.capacity; // config wins over the log
  // A limit from a previous broker's last sample is stale: start from the full
  // capacity, logged, so a replay of this log sees the same reset (I8).
  emit({ type: 'capacity', cpu: st.capacity, memMB: null, pressure: null, why: ['broker start'], applied: true,
    host: cfg.host, scope: cfg.scope, version, protocol: PROTOCOL, startedBy, hw: { cores: hw.cores, perfCores: hw.perfCores, totalMB: hw.totalMB, arch: hw.arch, platform: hw.platform, cgroup: hw.cgroup } });

  // ── connections ───────────────────────────────────────────────────────────
  const conns = new Map(); // socket → { owner, jobs: Set<id> }
  const ownerOf = new Map(); // job id → socket
  const trees = new Map(); // job id → { pid, currentMB, peakMB }: its holder's process tree
  const send = (s, msg) => { try { s.write(JSON.stringify(msg) + '\n'); } catch { /* closed */ } };

  const endJob = (id, type, reason, extra = {}) => {
    const j = st.jobs.get(id);
    if (!j) return;
    // Children first: their authority came from this job.
    for (const c of [...st.jobs.values()]) if (c.parent === id) endJob(c.id, c.state === 'running' ? 'release' : 'cancel', 'parent-ended');
    const peak = trees.get(id)?.peakMB;
    emit({ type, id, reason, ...extra, ...(type === 'release' && Number.isFinite(peak) && peak > 0 ? { peakMB: peak } : {}) });
    trees.delete(id);
    const s = ownerOf.get(id);
    if (s && reason !== 'done' && reason !== 'holder-exited') send(s, { type: 'ended', id, reason });
    ownerOf.delete(id);
    if (s) conns.get(s)?.jobs.delete(id);
  };

  // ── restart: restore the leases whose holders still run ──────────────────
  // Parents before their nested children, so a child is kept only inside a kept parent.
  for (const j of [...st.jobs.values()].sort((a, b) => Number(!!a.parent) - Number(!!b.parent))) {
    if (!st.jobs.has(j.id)) continue; // ended with its parent
    if (j.state !== 'running') { endJob(j.id, 'cancel', 'broker-restart'); continue; }
    const parentKept = !j.parent || st.jobs.get(j.parent)?.state === 'running';
    // A holder with no recorded start time cannot be told from a later process given
    // the same pid, so its lease is ended: a reused pid must never inherit tokens.
    if (j.holder && !j.holder.start) { endJob(j.id, 'release', 'holder-unverified'); log(`end ${j.id}: its holder pid ${j.holder.pid} has no recorded start time, so a reused pid cannot be ruled out`); continue; }
    // true: the same process; null: alive, and its start time cannot be read now (ps
    // failed): kept, and checked again while it runs.
    const live = j.holder ? stillRunning(j.holder.pid, j.holder.start) : false;
    if (parentKept && live !== false) {
      emit({ type: 'restore', id: j.id, pid: j.holder.pid, verified: live === true });
      if (!j.nested) trees.set(j.id, { pid: j.holder.pid, currentMB: null, peakMB: 0 });
      log(`restore ${j.id} ${j.class} ${j.label}: its holder pid ${j.holder.pid} still runs${live === true ? '' : ' (its start time could not be read now; checked again while it runs)'}`);
    } else endJob(j.id, 'release', j.holder ? 'holder-exited' : 'broker-restart');
  }

  let ticking = false;
  const tick = () => {
    if (ticking) return; ticking = true;
    try {
      for (let guard = 0; guard < 50; guard++) {
        const d = schedule(st, Date.now());
        if (!d.expires.length && !d.grants.length && !d.preempts.length) break;
        // endJob tells the holder (`ended`, reason `deadline`).
        for (const id of d.expires) endJob(id, 'expire', 'deadline');
        for (const g of d.grants) {
          // An observed job that would have waited: say behind whom, before the grant changes the picture.
          const would = g.observed && g.wouldWait ? explain(st, g.id, Date.now()) : null;
          const e = emit({ type: 'grant', id: g.id, tokens: g.tokens, nested: g.nested, ...(g.memMB ? { memMB: g.memMB } : {}), ...(g.contended ? { contended: true } : {}),
            ...(g.observed ? { observed: true, wouldWait: !!g.wouldWait, ...(would ? { behind: would.blockers, wouldWhy: would.text } : {}) } : {}) });
          const j = st.jobs.get(g.id);
          log(`grant ${g.id} ${j.class} ${j.label} tokens=${g.tokens}${g.memMB ? ` mem=${g.memMB}MB` : ''} fence=${j.fence}${g.nested ? ' (nested)' : ''}${g.contended ? ' CONTENDED' : ''}${g.observed ? (g.wouldWait ? ' OBSERVED (would have waited)' : ' observed') : ''}`);
          const s = ownerOf.get(g.id);
          if (s) {
            const pid = conns.get(s)?.pid;
            if (!g.nested && pid) trees.set(g.id, { pid, currentMB: null, peakMB: 0 });
            send(s, { type: 'granted', id: g.id, tokens: g.tokens, fence: j.fence, nested: g.nested, memMB: g.memMB ?? 0, contended: !!g.contended, at: e.at });
          }
        }
        for (const p of d.preempts) {
          emit({ type: 'preempt', id: p.id, by: p.by });
          log(`preempt ${p.id} for ${p.by}`);
          const s = ownerOf.get(p.id); if (s) send(s, { type: 'preempt', id: p.id, by: p.by });
        }
      }
    } finally { ticking = false; }
  };

  // ── advisor (models): may only permute a priority tier; shadow by default ──
  const adviceCacheDir = path.join(dir, 'advice-cache');
  const advise = (priority) => {
    const a = cfg.advisor;
    if (!a?.command) return;
    const tier = queueOf(st).filter((j) => j.priority === priority && !j.parent);
    if (tier.length < 2) return;
    const input = { tier: priority, jobs: tier.map((j) => ({ id: j.id, class: j.class, label: j.label, est: j.est, meta: j.meta ?? null })) };
    const key = crypto.createHash('sha256').update(JSON.stringify([a.command, a.version ?? '', input])).digest('hex');
    const cached = path.join(adviceCacheDir, `${key}.json`);
    const finish = (result, source) => {
      const ids = new Set(input.jobs.map((j) => j.id));
      const order = Array.isArray(result?.order) ? result.order : null;
      const valid = order && order.length === ids.size && new Set(order).size === ids.size && order.every((id) => ids.has(id));
      if (!valid) { emit({ type: 'advice', tier: priority, key, source, applied: false, rejected: 'not a permutation of the tier' }); return; }
      const applied = a.mode === 'enforce';
      emit({ type: 'advice', tier: priority, key, source, order, reasons: result.reasons ?? null, applied });
      if (applied) {
        // Re-use the tier's own rank values, so other tiers are unaffected.
        const ranks = tier.map((j) => j.rank).sort((x, y) => x - y);
        order.forEach((id, i) => { if (st.jobs.get(id)?.state === 'queued') emit({ type: 'rank', id, rank: ranks[i] }); });
        tick();
      }
    };
    if (fs.existsSync(cached)) { try { finish(JSON.parse(fs.readFileSync(cached, 'utf8')), 'cache'); return; } catch { /* re-ask */ } }
    const child = spawn(a.command, { shell: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = ''; let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; child.kill('SIGKILL'); emit({ type: 'advice', tier: priority, key, source: 'advisor', applied: false, rejected: 'timeout' }); } }, ADVISOR_TIMEOUT_MS);
    child.stdout.on('data', (b) => { out += b; });
    child.on('close', () => {
      if (done) return; done = true; clearTimeout(timer);
      let r = null; try { r = JSON.parse(out); } catch { /* invalid */ }
      if (r) { fs.mkdirSync(adviceCacheDir, { recursive: true }); fs.writeFileSync(cached, JSON.stringify(r)); }
      finish(r, 'advisor');
    });
    child.on('error', () => { if (!done) { done = true; clearTimeout(timer); emit({ type: 'advice', tier: priority, key, source: 'advisor', applied: false, rejected: 'advisor failed to start' }); } });
    child.stdin.end(JSON.stringify(input));
  };

  // ── adaptive capacity (I9) ────────────────────────────────────────────────
  let lastSample = null; let decision = null; let logged = null; let sampling = false;
  const resample = async () => {
    if (sampling) return; sampling = true;
    try {
      const smp = await sample([...new Set([...trees.values()].map((t) => t.pid))]);
      lastSample = smp;
      let growthMB = 0;
      for (const [id, t] of trees) {
        const mb = smp.trees?.[t.pid];
        if (Number.isFinite(mb)) { t.currentMB = mb; t.peakMB = Math.max(t.peakMB, mb); }
        const j = st.jobs.get(id);
        if (j) growthMB += Math.max(0, j.reservedMB - (Number.isFinite(mb) ? mb : 0));
      }
      const run = runningOf(st).filter((j) => !j.nested);
      // A lease whose holder sent no pid cannot be measured: count all of its reservation as still to come.
      for (const j of run) if (!trees.has(j.id)) growthMB += j.reservedMB;
      const ours = { usedTokens: run.reduce((a, j) => a + j.granted, 0), reservedMB: run.reduce((a, j) => a + j.reservedMB, 0), growthMB };
      if (policy.mode === 'off') return;
      decision = adapt(policy, smp, decision, ours, st.capacity, Date.now());
      if (changed(logged, decision, policy.memQuantumMB)) {
        const applied = policy.mode === 'on';
        emit({ type: 'capacity', cpu: decision.cpu, memMB: Number.isFinite(decision.memMB) ? Math.round(decision.memMB) : null, pressure: decision.pressure, why: decision.why, applied });
        logged = { cpu: decision.cpu, memMB: decision.memMB, pressure: decision.pressure };
        log(`capacity ${applied ? '' : '(shadow) '}cpu=${decision.cpu}/${st.capacity} mem=${Number.isFinite(decision.memMB) ? Math.round(decision.memMB) + 'MB' : '∞'}${decision.pressure ? ` pressure=${decision.pressure}` : ''}${decision.why.length ? ` — ${decision.why.join('; ')}` : ''}`);
        tick();
      }
    } catch (e) { log(`sample failed: ${e.message}`); } finally { sampling = false; }
  };

  // Async: `hello` and `request` read the process table without blocking the loop.
  // Each connection's messages are handled in order (onConnection chains them), and
  // a connection that closed while one waited gets nothing enqueued for it.
  const handle = async (s, msg) => {
    const c = conns.get(s);
    if (!c) return;
    const now = Date.now();
    switch (msg.op) {
      case 'hello': {
        // A client that sends no protocol number is 1 (0.10.x and raw socket users).
        const proto = Number.isInteger(msg.protocol) ? msg.protocol : 1;
        if (proto < MIN_CLIENT_PROTOCOL) {
          send(s, { type: 'error', ref: msg.ref, code: 'protocol', protocol: PROTOCOL, minProtocol: MIN_CLIENT_PROTOCOL, version,
            error: `this broker (tracegate-ci ${version ?? '?'}, protocol ${PROTOCOL}, pid ${process.pid}) serves clients of protocol ${MIN_CLIENT_PROTOCOL} or later; this client speaks ${proto}` });
          break;
        }
        if (msg.owner !== undefined) c.owner = String(msg.owner);
        // Whose process tree to measure, and who holds what this connection asks for:
        // the start time tells that process from a later one given the same pid.
        if (Number.isInteger(msg.pid) && msg.pid > 1) { c.pid = msg.pid; c.start = await startOfAsync(msg.pid); }
        if (msg.repo) c.repo = String(msg.repo).slice(0, 200);
        if (Number.isInteger(msg.capacity) && msg.capacity !== st.capacity && msg.ledger !== startedBy.ledger) log(`config mismatch: ${msg.repo ?? 'a client'} asks for capacity ${msg.capacity}; this broker was started by ${startedBy.repo ?? '?'} with ${st.capacity} (the first broker's config wins)`);
        send(s, { type: 'hello', ref: msg.ref, capacity: st.capacity, classes: st.classes, pid: process.pid, protocol: PROTOCOL, minProtocol: MIN_CLIENT_PROTOCOL, version, scope: cfg.scope, startedBy });
        break;
      }
      case 'request': {
        const tokens = Number.isInteger(msg.tokens) && msg.tokens > 0 ? Math.min(msg.tokens, st.capacity) : 1;
        if (msg.class && !st.classes[msg.class]) { send(s, { type: 'error', ref: msg.ref, error: `unknown class ${msg.class}; known: ${Object.keys(st.classes).join(', ')}` }); break; }
        // I12: on-demand work is the work that must not be stopped; a preemptible job cannot be it.
        if (msg.onDemand === true && st.classes[msg.class ?? 'adhoc']?.preemptible) { send(s, { type: 'error', ref: msg.ref, error: `class ${msg.class} is preemptible, so it cannot be on demand` }); break; }
        // I2: nested when the requester descends from a running lease's holder. The
        // claimed parent (TRACEGATE_LEASE) is believed when the ancestry confirms it or
        // cannot be read; an observed job is never nested, nor nested under.
        let parent = null; let parentRefused = null;
        const wantsAnc = () => c.pid && msg.observe !== true && (st.jobs.get(msg.parent)?.state === 'running' || runningOf(st).some((r) => !r.observe && r.holder));
        const anc = wantsAnc() ? await ancestorsOfAsync(c.pid) : null;
        if (!conns.has(s)) return; // it closed while ps ran: enqueue nothing for it
        // Read after the await: the state may have moved meanwhile.
        const claim = typeof msg.parent === 'string' ? st.jobs.get(msg.parent) : null;
        const holders = runningOf(st).filter((r) => !r.observe && r.holder);
        if (claim?.state === 'running') {
          if (!anc || !claim.holder || anc.includes(claim.holder.pid)) parent = claim.id;
          else parentRefused = `${claim.id} (named by TRACEGATE_LEASE) is held by pid ${claim.holder.pid}, which is not an ancestor of pid ${c.pid}`;
        }
        if (!parent && anc) for (const p of anc) { const r = holders.find((h) => h.holder.pid === p); if (r) { parent = r.id; break; } }
        const id = `j${st.jobNo + 1}`;
        emit({ type: 'enqueue', id, owner: c.owner, class: msg.class ?? 'adhoc', label: String(msg.label ?? '').slice(0, 200), tokens,
          ...(typeof msg.ledger === 'string' && msg.ledger ? { ledger: msg.ledger.slice(0, 1024) } : {}),
          ...(typeof msg.repo === 'string' && msg.repo ? { repo: msg.repo.slice(0, 200) } : c.repo ? { repo: c.repo } : {}),
          ...(msg.onDemand === true ? { onDemand: true } : {}),
          ...(Number.isInteger(msg.minTokens) && msg.minTokens > 0 && msg.minTokens < tokens ? { minTokens: msg.minTokens } : {}),
          ...(Number.isFinite(msg.memPerToken) && msg.memPerToken > 0 ? { memPerToken: msg.memPerToken } : {}),
          ...(msg.observe === true ? { observe: true, ...(msg.yield === true ? { yieldOthers: true } : {}) } : {}),
          exclusive: !!msg.exclusive, est: Number.isFinite(msg.est) && msg.est > 0 ? msg.est : null, parent,
          ...(parent && parent !== msg.parent ? { nestedBy: 'ancestry' } : {}), ...(parentRefused ? { parentRefused } : {}),
          ...(c.pid ? { holder: { pid: c.pid, start: c.start ?? null } } : {}),
          deadline: Number.isFinite(msg.deadline) ? msg.deadline : null });
        ownerOf.set(id, s); c.jobs.add(id);
        const j = st.jobs.get(id);
        log(`enqueue ${id} ${j.class} ${j.label} tokens=${tokens}${j.exclusive ? ' exclusive' : ''}${j.onDemand ? ' ON-DEMAND' : ''}${j.repo ? ` repo=${j.repo}` : ''}${parent ? ` parent=${parent}${parent !== msg.parent ? ' (by ancestry)' : ''}` : ''}${parentRefused ? ` NOT NESTED: ${parentRefused}` : ''}`);
        tick();
        const why = parentRefused ? { parentRefused } : {};
        if (st.jobs.get(id)?.state === 'queued') send(s, { type: 'queued', id, ref: msg.ref, explain: explain(st, id, Date.now()), ...why });
        else if (st.jobs.get(id)) send(s, { type: 'accepted', id, ref: msg.ref, ...why });
        advise(j.priority);
        break;
      }
      case 'release': if (c.jobs.has(msg.id)) { endJob(msg.id, st.jobs.get(msg.id)?.state === 'running' ? 'release' : 'cancel', msg.reason === 'preempted' ? 'preempted' : 'done'); tick(); } send(s, { type: 'ok', ref: msg.ref }); break;
      case 'cancel': {
        const j = st.jobs.get(msg.id);
        if (!j) { send(s, { type: 'error', ref: msg.ref, error: `no live job ${msg.id}` }); break; }
        if (j.state !== 'queued' && !c.jobs.has(msg.id)) { send(s, { type: 'error', ref: msg.ref, error: `${msg.id} is running; only its holder can end it` }); break; }
        endJob(msg.id, j.state === 'queued' ? 'cancel' : 'release', `cancelled by ${c.owner}`);
        tick(); send(s, { type: 'ok', ref: msg.ref }); break;
      }
      case 'force-release': {
        // An operator ends a lease it does not hold: a holder that is alive but stuck
        // (deadlocked, or hung in a syscall) is never cleared by the holder-exit check,
        // and a restored lease has no connection to close. Logged with who asked.
        const j = st.jobs.get(String(msg.id));
        if (msg.force !== true) { send(s, { type: 'error', ref: msg.ref, error: 'force-release needs force: true (tracegate broker release <id> --force)' }); break; }
        if (!j) { send(s, { type: 'error', ref: msg.ref, error: `no live job ${msg.id}` }); break; }
        const b = msg.by && typeof msg.by === 'object' ? msg.by : {};
        const by = { user: String(b.user ?? '?').slice(0, 64), pid: Number.isInteger(b.pid) ? b.pid : c.pid ?? null, host: String(b.host ?? '').slice(0, 64) || null, conn: c.owner };
        const holderPid = j.holder?.pid ?? null;
        const who = `${by.user}${by.host ? `@${by.host}` : ''} (pid ${by.pid ?? '?'})`;
        log(`force-release ${j.id} ${j.class} ${j.label}: asked by ${who}; holder pid ${holderPid ?? '?'}; was ${j.state}${ownerOf.has(j.id) ? '' : ', no connection'}`);
        endJob(j.id, j.state === 'running' ? 'release' : 'cancel', `forced by ${who}`, { forced: true, by, holderPid });
        tick(); send(s, { type: 'ok', ref: msg.ref, id: j.id, holderPid }); break;
      }
      case 'reattach': {
        // Protocol 3: a holder whose broker restarted takes its restored lease back.
        const j = st.jobs.get(String(msg.id));
        const no = (why) => send(s, { type: 'error', ref: msg.ref, code: 'reattach', error: `cannot reattach ${msg.id}: ${why}` });
        if (!j || j.state !== 'running') { no('no running lease by that id (this broker did not keep it)'); break; }
        if (ownerOf.has(j.id)) { no('a live connection holds it'); break; }
        if (Number.isInteger(msg.fence) && msg.fence !== j.fence) { no(`fence ${msg.fence} is not its fence ${j.fence}`); break; }
        if (!j.holder || !c.pid || c.pid !== j.holder.pid || (j.holder.start && c.start !== j.holder.start)) { no(`this connection (pid ${c.pid ?? '?'}) is not its holder (pid ${j.holder?.pid ?? '?'})`); break; }
        ownerOf.set(j.id, s); c.jobs.add(j.id);
        emit({ type: 'reattach', id: j.id, pid: c.pid });
        log(`reattach ${j.id} by its holder pid ${c.pid}`);
        send(s, { type: 'reattached', ref: msg.ref, id: j.id, fence: j.fence, tokens: j.granted });
        if (j.preemptRequested) send(s, { type: 'preempt', id: j.id, by: 'pressure' }); // asked while it had no connection
        break;
      }
      case 'status': send(s, { type: 'status', ref: msg.ref, ...snapshot(st, now), detached: runningOf(st).filter((j) => !ownerOf.has(j.id)).map((j) => j.id),
        pid: process.pid, socket: sock, ...(aliasSock ? { legacySocket: aliasSock } : {}), log: logFile, scope: cfg.scope, version, protocol: PROTOCOL, startedBy }); break;
      case 'explain': send(s, { type: 'explain', ref: msg.ref, ...explain(st, String(msg.id), now) }); break;
      case 'machine': {
        const { trees: _t, ...reading } = lastSample ?? {};
        send(s, { type: 'machine', ref: msg.ref, host: cfg.host, hw, mode: policy.mode,
          policy: { ...policy }, sample: lastSample ? reading : null,
          limit: snapshot(st, now).limit, shadowLimit: snapshot(st, now).shadowLimit,
          leases: [...trees].map(([id, t]) => ({ id, pid: t.pid, currentMB: t.currentMB, peakMB: t.peakMB, reservedMB: st.jobs.get(id)?.reservedMB ?? 0 })) });
        break;
      }
      case 'history': {
        const n = Math.min(Math.max(1, msg.n | 0 || 50), 1000);
        send(s, { type: 'history', ref: msg.ref, events: tailEvents(logFile, n, cfg.log.keep) }); break;
      }
      default: send(s, { type: 'error', ref: msg.ref, error: `unknown op ${msg.op}` });
    }
  };

  // ── socket ────────────────────────────────────────────────────────────────
  let stopping = false;
  let aliasSock = null; // the legacy socket name this broker also answers on, if any
  const onConnection = (s) => {
    conns.set(s, { owner: `conn-${crypto.randomBytes(4).toString('hex')}`, jobs: new Set() });
    let chain = Promise.resolve(); // this connection's messages, handled in order
    let buf = '';
    s.setEncoding('utf8');
    s.on('data', (d) => {
      buf += d;
      if (buf.length > 1 << 20) { s.destroy(); return; }
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg; try { msg = JSON.parse(line); } catch { send(s, { type: 'error', error: 'invalid JSON' }); continue; }
        chain = chain.then(() => handle(s, msg)).catch((e) => send(s, { type: 'error', ref: msg.ref, error: String(e?.message ?? e) }));
      }
    });
    const gone = () => {
      const c = conns.get(s); if (!c || stopping) return; // stopping: the leases outlive this broker
      conns.delete(s);
      for (const id of [...c.jobs]) endJob(id, st.jobs.get(id)?.state === 'running' ? 'release' : 'cancel', 'holder-exited');
      tick();
    };
    s.on('close', gone); s.on('error', gone);
  };
  const server = net.createServer(onConnection);

  // The first budget is decided BEFORE the socket opens: a request that arrived
  // earlier would be granted against the full configured capacity.
  await resample();
  await listen(server, sock);
  // …and answer on that name too, so an older client after a host rename finds this broker.
  if (legacy) {
    const alias = net.createServer(onConnection);
    try { await listen(alias, legacy, { duplicate: 'return' }); aliasSock = legacy; } catch (e) { log(`could not also listen on ${legacy}: ${e.message}`); }
  }
  // Leases restored without a connection end when their holder does.
  // Only a definite "gone" ends one: unknown (ps failed or timed out) keeps it.
  let checking = false;
  const holderCheck = setInterval(async () => {
    if (checking) return; checking = true;
    try {
      let ended = false;
      for (const j of runningOf(st)) {
        if (ownerOf.has(j.id) || !st.jobs.has(j.id)) continue;
        const gone = !j.holder || await stillRunningAsync(j.holder.pid, j.holder.start) === false;
        // Re-read after the await: it may have been reattached or ended meanwhile.
        if (!gone || ownerOf.has(j.id) || st.jobs.get(j.id)?.state !== 'running') continue;
        log(`end ${j.id}: its holder pid ${j.holder?.pid ?? '?'} exited (no connection since the restart)`); endJob(j.id, 'release', 'holder-exited'); ended = true;
      }
      if (ended) tick();
    } catch (e) { log(`holder check failed: ${e.message}`); } finally { checking = false; }
  }, HOLDER_CHECK_MS);
  holderCheck.unref();
  fs.writeFileSync(path.join(dir, 'broker.pid'), String(process.pid));
  log(`tracegate broker${version ? ` ${version}` : ''}: ${cfg.scope} scope, started by ${startedBy.repo ?? '(no repo)'}, pid ${process.pid}, capacity ${st.capacity}, ${hw.cores} cores${hw.perfCores ? ` (${hw.perfCores} performance)` : ''}, ${hw.totalMB} MB${hw.cgroup ? ' (container limits)' : ''}, adaptive ${policy.mode}, socket ${sock}`);
  const timer = setInterval(tick, 1000); timer.unref();
  const sampler = setInterval(resample, Math.max(1, policy.sampleSeconds) * 1000); sampler.unref();

  // Idle exit: no connections and no jobs for idleMinutes (0 = never).
  let idleSince = Date.now();
  const idle = setInterval(() => {
    if (conns.size || st.jobs.size) { idleSince = Date.now(); return; }
    if (cfg.idleMinutes > 0 && Date.now() - idleSince > cfg.idleMinutes * 60_000) shutdown('idle');
  }, 5_000);
  idle.unref();
  const shutdown = (why) => {
    log(`tracegate broker: stopping (${why})`);
    stopping = true;
    clearInterval(timer); clearInterval(idle); clearInterval(sampler); clearInterval(holderCheck);
    server.close(); try { fs.unlinkSync(sock); } catch { /* gone */ }
    if (aliasSock) { try { fs.unlinkSync(aliasSock); } catch { /* gone */ } }
    for (const s of conns.keys()) s.destroy();
    releaseLock();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  return server;
}

/**
 * Take <dir>/broker.lock for this process: { ok, text } or { ok: false, pid, unknown }.
 * The lock names its holder by pid and start time (proc.mjs), so a lock left by a
 * broker that was SIGKILLed, or whose pid was since reused, is taken over. A holder
 * whose start time cannot be checked is presumed alive: a duplicate that guessed
 * wrong would write into a live broker's log.
 */
export function takeLock(file) {
  // A live holder is found by reading alone, so a duplicate writes nothing at all.
  const first = lockHolder(file);
  if (first?.live) return first.result;
  const text = JSON.stringify({ pid: process.pid, start: startOf(process.pid), host: os.hostname(), at: new Date().toISOString() });
  // Written whole to a temp file, then hard-linked into place: link fails if the lock
  // exists, and a reader never sees a lock half written.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { fs.linkSync(tmp, file); return { ok: true, text }; } catch (e) { if (e.code !== 'EEXIST') throw e; }
      const h = lockHolder(file);
      if (h?.live) return h.result;
      // Stale (its holder is gone) or unreadable: remove it, but only if it is still
      // the same lock we judged, so a broker that just took it over keeps it.
      // (No raw: it vanished between the two reads; just try again.)
      if (h?.raw !== undefined) { try { if (fs.readFileSync(file, 'utf8') === h.raw) fs.rmSync(file, { force: true }); } catch { /* gone already */ } }
    }
    return { ok: false, pid: '?', unknown: true };
  } finally { fs.rmSync(tmp, { force: true }); }
}
/** Who holds the lock: null (none), { live: true, result } or { live: false, raw }. */
function lockHolder(file) {
  let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let held = null; try { held = JSON.parse(raw); } catch { /* unreadable: stale */ }
  if (held && Number.isInteger(held.pid) && held.pid !== process.pid) {
    const live = held.start ? stillRunning(held.pid, held.start) : (() => { try { process.kill(held.pid, 0); return null; } catch (e) { return e.code === 'EPERM' ? null : false; } })();
    if (live !== false) return { live: true, result: { ok: false, pid: held.pid, unknown: live === null } };
  }
  return { live: false, raw };
}

/** Does a live process answer on this unix socket? */
function answers(sock) {
  return new Promise((resolve) => {
    const probe = net.connect(sock);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => resolve(false));
  });
}

// Bind the socket. A leftover socket file from a dead broker is removed; a LIVE
// broker on it means we are a duplicate, and we exit quietly (or, for an alias,
// give up on it with an error).
function listen(server, sock, { duplicate = 'exit' } = {}) {
  return new Promise((resolve, reject) => {
    const tryListen = (retry) => {
      server.once('error', (e) => {
        if (e.code !== 'EADDRINUSE' || !retry) { reject(e); return; }
        const probe = net.connect(sock);
        probe.once('connect', () => {
          probe.destroy();
          if (duplicate === 'return') { reject(new Error(`another broker is already serving ${sock}`)); return; }
          console.error(`tracegate broker: another broker is already serving ${sock}`); process.exit(0);
        });
        probe.once('error', () => { try { fs.unlinkSync(sock); } catch { /* gone */ } tryListen(false); });
      });
      server.listen(sock, () => { try { fs.chmodSync(sock, 0o600); } catch { /* best effort */ } resolve(); });
    };
    tryListen(true);
  });
}
