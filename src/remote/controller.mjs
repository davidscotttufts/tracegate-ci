/** Remote gate: the submitting machine's controller. It snapshots a clean
 * candidate, sends it to the worker, polls status by the same request bytes,
 * fetches a completed job's artifacts and accepts them with the LOCAL validator.
 *
 * Outcomes are closed: `green` (accepted evidence), `red` (the remote gate ran
 * and failed with an exit code), or `fallback` with a reason (busy, refused,
 * transport failure, interrupted, cancelled, timed out, evidence refused). A
 * fallback means "gate locally", never "red": a remote failure nobody earned must
 * not reject a PR.
 * Nothing here merges, deploys, or imports a remote GREEN into the local ledger.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptRemoteGateResult } from './accept.mjs';
import { receiveRemoteGateFrame, remoteGateFrame } from './frame.mjs';
import { prepareRemoteGateSource, privateRoot } from './source.mjs';
import { CONNECT_TIMEOUT_S, remoteGateSshPlan } from './ssh.mjs';

export const WORKER_EXIT = Object.freeze({ ok: 0, refused: 65, busy: 75, ssh: 255 });
const TERMINAL = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
const WORKER_FAULT_EXITS = new Set([70, 124]);

/** A connector opens ONE worker connection: { stdin, stdout, exit: Promise<code>,
 * authenticatedHostKey }. The SSH connector derives the host identity from strict
 * checking against the single pinned key: any exit other than ssh's own 255 means
 * that pin authenticated the server. */
export function sshConnector({ trust, privateDir }) {
  return () => {
    const knownHosts = join(privateRoot(privateDir), `known_hosts-${trust.runnerId}`);
    const plan = remoteGateSshPlan(trust, knownHosts);
    writeFileSync(knownHosts, plan.knownHostsBytes, { mode: 0o600 });
    const child = spawn(plan.executable, plan.args, { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
    let stderr = '';
    child.stderr.setEncoding('utf8'); child.stderr.on('data', d => { if (stderr.length < 4096) stderr += d; });
    const exit = new Promise(resolve => child.once('close', code => resolve(code ?? WORKER_EXIT.ssh)));
    return { stdin: child.stdin, stdout: child.stdout, exit,
      authenticatedHostKey: exit.then(code => (code === WORKER_EXIT.ssh ? null : plan.pinnedHostKey)), stderr: () => stderr,
      // For a caller's own deadline (the reach bound of the SSH probe).
      kill: () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } };
  };
}

// The wait for a reply starts when ssh is spawned, so it covers the connection too.
export const REPLY_IDLE_MS = CONNECT_TIMEOUT_S * 1000 + 30_000;
async function exchange(connect, chunks, kind, spoolRoot, { idleTimeoutMs = REPLY_IDLE_MS } = {}) {
  const conn = connect();
  conn.stdin.on('error', () => {}); // a worker that exits early closes the pipe
  // A worker or ssh that exits mid-upload closes the pipe, and 'drain' then never
  // fires: wait for drain OR close OR error, so an early exit's code and stderr are
  // reported (the time limit only starts once a job is accepted, so it cannot end this wait).
  const writable = () => !conn.stdin.destroyed && !conn.stdin.writableEnded;
  const pump = (async () => {
    for (const chunk of chunks) {
      if (!writable()) return;
      if (!conn.stdin.write(chunk)) {
        await new Promise(r => {
          const done = () => { for (const e of ['drain', 'close', 'error']) conn.stdin.off(e, done); r(); };
          for (const e of ['drain', 'close', 'error']) conn.stdin.once(e, done);
        });
      }
    }
    if (writable()) conn.stdin.end();
  })().catch(() => {});
  let frame = null; let receiveError = null;
  const receive = receiveRemoteGateFrame(conn.stdout, { kind, root: spoolRoot, idleTimeoutMs, totalTimeoutMs: 600_000 })
    .then(f => { frame = f; }, e => { receiveError = e; });
  // The exit settles the pump too: nothing more can be written once the worker is gone.
  const [code] = await Promise.all([conn.exit, Promise.race([pump, conn.exit]), receive]);
  const hostKey = await conn.authenticatedHostKey;
  if (code !== WORKER_EXIT.ok || receiveError) {
    if (frame) rmSync(frame.work, { recursive: true, force: true });
    // A relay's own chatter (e.g. a tunnel helper's warnings) is not the reason.
    const said = (conn.stderr?.() ?? '').trim().split('\n').filter(l => !/numpy|tcp_upload_bandwidth|^WARNING:?\s*$/i.test(l)).slice(-3).join(' | ');
    return { code: code === WORKER_EXIT.ok ? WORKER_EXIT.refused : code,
      reason: [`exit ${code}`, said, receiveError ? `receive: ${receiveError.message}` : ''].filter(Boolean).join('; ') };
  }
  return { code, frame, authenticatedHostKey: hostKey };
}

function readStatus(frame) {
  try { return JSON.parse(readFileSync(frame.paths['status.json'], 'utf8')); }
  finally { rmSync(frame.work, { recursive: true, force: true }); }
}

/** Send one control operation for an existing request. */
export async function remoteGateControl({ connect, requestBytes, operation, spoolRoot }) {
  const dir = mkdtempSync(join(privateRoot(spoolRoot), 'control-'));
  try {
    writeFileSync(join(dir, 'request.json'), requestBytes, { mode: 0o600 });
    writeFileSync(join(dir, 'operation.json'), JSON.stringify({ version: 1, operation }), { mode: 0o600 });
    const chunks = remoteGateFrame('control', { 'request.json': join(dir, 'request.json'), 'operation.json': join(dir, 'operation.json') });
    return await exchange(connect, chunks, { fetch: 'result', log: 'log' }[operation] ?? 'status', spoolRoot);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const fallback = (reason, extra = {}) => ({ verdict: 'fallback', reason, ...extra });

/** Gate `commit` on the worker. `base` is the refreshed commit it builds on, and
 * `baseRef` the ref that points at it. `gate` is the locally configured gate spec
 * the worker's reported gate must equal; `requireNode` and `validateEvidence` are
 * optional local checks (result.mjs). `home` is the local git HOME used by the
 * acceptance re-inspection. `onRequest(requestBytes)` lets a caller keep the
 * request bytes, the only thing that can later ask for status or cancel. */
export async function runRemoteGate({ repo, home, commit, base, baseRef, trust, workRoot, connect, gate,
  requireNode = null, validateEvidence = null, onRequest = () => {},
  pollMs = 30_000, maxMs = 3 * 3600_000, maxUnreachablePolls = 10, logDir = null, log = () => {} }) {
  const spoolRoot = privateRoot(workRoot);
  let prepared;
  try { prepared = prepareRemoteGateSource({ repo, outputRoot: spoolRoot, commit, base, baseRef, trust }); }
  catch (error) { return fallback(error.code === 'PARTIAL_CLONE' ? `candidate not snapshot-able: ${error.message}` : 'candidate not snapshot-able', { detail: String(error.message) }); }
  const { requestBytes } = prepared;
  const id = JSON.parse(requestBytes.toString('utf8')).id;
  try { onRequest(requestBytes); } catch { /* bookkeeping only */ }
  // Best effort: never leave a job of ours running on the worker after we fall back.
  // A job the worker has not admitted yet cannot be cancelled (the journal only
  // knows admitted jobs); it runs to its own time limit and reads as busy.
  const abandon = () => remoteGateControl({ connect, requestBytes, operation: 'cancel', spoolRoot }).catch(() => {});
  // Bring a finished job's gate log home (into logDir, when the caller gives one).
  let logError = null;
  const keepLog = async () => {
    if (!logDir) return null;
    try {
      const got = await remoteGateControl({ connect, requestBytes, operation: 'log', spoolRoot });
      if (got.code !== WORKER_EXIT.ok) { logError = got.reason; return null; }
      const dest = join(logDir, `${id}.log.gz`);
      try { copyFileSync(got.frame.paths['gate.log.gz'], dest); } finally { rmSync(got.frame.work, { recursive: true, force: true }); }
      return dest;
    } catch (error) { logError = String(error.message); return null; }
  };
  // A fetched job already carries its gate log, so a green one keeps it from the
  // fetch rather than a second transfer (measured: a green gate once came home
  // with no log, so its lanes could not be compared with a local gate's).
  const keepFetchedLog = src => {
    if (!logDir) return null;
    try { const dest = join(logDir, `${id}.log.gz`); copyFileSync(src, dest); return dest; } catch (error) { logError = String(error.message); return null; }
  };
  try {
    // The worker replies only after rebuilding and verifying the candidate, which
    // takes minutes for a full-history bundle: wait up to the receiver's maximum.
    const sent = await exchange(connect, remoteGateFrame('source', {
      'request.json': join(prepared.work, 'request.json'), 'refs.manifest': join(prepared.work, 'refs.manifest'),
      'source.bundle': prepared.bundlePath }), 'status', spoolRoot, { idleTimeoutMs: 600_000 });
    if (sent.code === WORKER_EXIT.busy) return fallback('worker busy', { id });
    let status;
    if (sent.frame) status = readStatus(sent.frame);
    else {
      // The reply was lost but the job may exist (measured in an early dry run: the
      // worker admitted and launched a gate after this side stopped waiting). Ask.
      const asked = await remoteGateControl({ connect, requestBytes, operation: 'status', spoolRoot });
      if (asked.code !== WORKER_EXIT.ok) {
        await abandon();
        return fallback(sent.code === WORKER_EXIT.ssh ? 'ssh failed' : 'worker refused', { id, detail: sent.reason });
      }
      status = readStatus(asked.frame);
    }
    // Nothing runs until we ask, and we ask only after seeing the job: from here
    // on we hold the request bytes that can cancel it.
    if (status.state === 'accepted') {
      const started = await remoteGateControl({ connect, requestBytes, operation: 'start', spoolRoot });
      if (started.code !== WORKER_EXIT.ok) { await abandon(); return fallback('remote gate would not start', { id, detail: started.reason }); }
      status = readStatus(started.frame);
    }
    log(`remote gate ${id}: ${status.state}`);
    const began = performance.now();
    let unreachable = 0;
    while (!TERMINAL.has(status.state)) {
      if (performance.now() - began > maxMs) {
        await abandon();
        return fallback('remote gate timed out', { id });
      }
      await delay(pollMs);
      const polled = await remoteGateControl({ connect, requestBytes, operation: 'status', spoolRoot });
      if (polled.code !== WORKER_EXIT.ok) {
        // A host stopped mid-gate (a budget stop, preemption, a reset) must not hold
        // the train for the whole time limit: give up after this many in a row.
        if (++unreachable >= maxUnreachablePolls) { await abandon(); return fallback('remote worker unreachable', { id }); }
        log(`status poll failed (${polled.code}: ${polled.reason}); retrying`); continue;
      }
      unreachable = 0;
      const next = readStatus(polled.frame);
      if (next.state !== status.state) log(`remote gate ${id}: ${next.state}`);
      status = next;
    }
    // 70 and 124 are the worker's own faults (publication refused, its time limit),
    // not the candidate's: gate locally rather than report a red nobody earned.
    if (status.state === 'failed' && WORKER_FAULT_EXITS.has(status.exitCode)) return fallback(`remote worker fault (exit ${status.exitCode})`, { id, status });
    if (status.state === 'failed') { const log = await keepLog(); return { verdict: 'red', id, reason: 'remote gate failed', status, log, ...(logError ? { logError } : {}) }; }
    if (status.state !== 'completed') { const log = await keepLog(); return fallback(`remote gate ${status.state}`, { id, status, log, ...(logError ? { logError } : {}) }); }
    // A completed job's artifacts are immutable, so a failed fetch is retried
    // before it becomes a fallback: one dropped transfer through a relay once
    // threw away a green gate.
    let fetched;
    for (let attempt = 1; attempt <= 3; attempt++) {
      fetched = await remoteGateControl({ connect, requestBytes, operation: 'fetch', spoolRoot });
      if (fetched.code === WORKER_EXIT.ok) break;
      log(`fetch attempt ${attempt} failed (${fetched.reason}); ${attempt < 3 ? 'retrying' : 'giving up'}`);
      if (attempt < 3) await delay(Math.min(pollMs, 10_000));
    }
    if (fetched.code !== WORKER_EXIT.ok) return fallback('fetch failed', { id, detail: fetched.reason });
    try {
      const p = fetched.frame.paths;
      const accepted = acceptRemoteGateResult({ repo, home, requestBytes, trust, gate, requireNode, validateEvidence,
        resultBytes: readFileSync(p['result.json']), gateLog: readFileSync(p['gate.log.gz']),
        evidenceBytes: readFileSync(p['evidence.json']),
        authenticatedHostKey: fetched.authenticatedHostKey });
      const log = keepFetchedLog(p['gate.log.gz']);
      return { verdict: 'green', id, accepted, log, ...(logError ? { logError } : {}) };
    } catch (error) {
      const log = keepFetchedLog(fetched.frame.paths['gate.log.gz']);
      return fallback('remote evidence refused', { id, detail: String(error.message), log, ...(logError ? { logError } : {}) });
    } finally { rmSync(fetched.frame.work, { recursive: true, force: true }); }
  } catch (error) {
    await abandon();
    return fallback('controller error', { id, detail: String(error.message) });
  } finally { rmSync(prepared.work, { recursive: true, force: true }); }
}
