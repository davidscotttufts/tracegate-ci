/** Remote job, detached (controller side only; not in the worker payload, so
 * changing it does not move the policy pin): read a submitted job's state by its request bytes, and
 * write its result once, when the worker has finished.
 *
 * The worker already journals every job durably (job.mjs), and that journal goes on
 * after the submitter has gone. So a detached request needs no new protocol: the
 * submitter returns after `start`, and a small local waiter (or any later reader)
 * asks the worker's journal with the same `status` / `fetch` controls a waiting
 * submitter uses. The first reader that sees a finished job writes the result file.
 *
 * States: `queued` (accepted, starting), `running` (running, cancelling), `passed`,
 * `failed`, `unknown`. `passed` only ever comes from a completed job whose artifacts
 * the LOCAL validator accepted. Anything this side cannot read, a worker it cannot
 * reach, a job cancelled or interrupted, the worker's own fault, evidence refused, is
 * `unknown`. Never success.
 *
 * A result is `final` when the worker's job has ended (whatever the verdict). An
 * `unknown` that comes from an unreachable worker is not final: a later read may
 * still find the job finished.
 */
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptRemoteGateResult } from './remote/accept.mjs';
import { remoteGateControl, WORKER_EXIT } from './remote/controller.mjs';

export const DETACHED_STATES = Object.freeze(['queued', 'running', 'passed', 'failed', 'unknown']);
const QUEUED = new Set(['accepted', 'starting']);
const RUNNING = new Set(['running', 'cancelling']);
// The worker's own faults (publication refused, its time limit), as in controller.mjs.
const WORKER_FAULT_EXITS = new Set([70, 124]);
const ID = /^[a-f0-9]{32}$/;

/** Exit codes for `remote state` / `remote job --detach`. */
export const stateExit = (state) => ({ passed: 0, failed: 1, queued: 4, running: 4 })[state] ?? 3;

function requestFacts(requestBytes) {
  const r = JSON.parse(requestBytes.toString('utf8'));
  return { id: r.id, head: r.commit, createdAt: r.createdAt, job: r.job?.name ?? null };
}
const minutesBetween = (from, to) => {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 6000) / 10 : null;
};

/** Ask the worker once, and map its journal state to a detached state. Never throws:
 * every failure is `unknown`, with the reason. */
export async function readDetached({ connect, requestBytes, spoolRoot, repo, home, trust, gate, job,
  requireNode = null, validateEvidence = null, logDir = null }) {
  let facts;
  try { facts = requestFacts(requestBytes); } catch (error) { return { state: 'unknown', final: false, reason: `request unreadable: ${error.message}` }; }
  const base = { id: facts.id, head: facts.head, job: facts.job ?? job?.name ?? null };
  const unknown = (reason, final = false, extra = {}) => ({ ...base, state: 'unknown', final, reason, ...extra });
  let status;
  try {
    const got = await remoteGateControl({ connect, requestBytes, operation: 'status', spoolRoot });
    if (got.code !== WORKER_EXIT.ok) return unknown(`worker unreachable: ${got.reason ?? `exit ${got.code}`}`);
    try { status = JSON.parse(readFileSync(got.frame.paths['status.json'], 'utf8')); }
    finally { rmSync(got.frame.work, { recursive: true, force: true }); }
    if (status?.id !== facts.id || typeof status.state !== 'string') return unknown('worker status unreadable');
  } catch (error) { return unknown(`worker status unreadable: ${error.message}`); }

  if (QUEUED.has(status.state)) return { ...base, state: 'queued', final: false };
  if (RUNNING.has(status.state)) return { ...base, state: 'running', final: false };
  const ended = { finishedAt: status.changedAt, minutes: minutesBetween(facts.createdAt, status.changedAt) };
  const keepLog = async () => {
    if (!logDir) return {};
    try {
      const got = await remoteGateControl({ connect, requestBytes, operation: 'log', spoolRoot });
      if (got.code !== WORKER_EXIT.ok) return { logError: got.reason };
      try {
        const dest = join(logDir, `${facts.id}.log.gz`);
        writeFileSync(dest, readFileSync(got.frame.paths['gate.log.gz']), { mode: 0o600 });
        return { log: dest };
      } finally { rmSync(got.frame.work, { recursive: true, force: true }); }
    } catch (error) { return { logError: String(error.message) }; }
  };
  if (status.state === 'failed') {
    if (!Number.isSafeInteger(status.exitCode)) return unknown('failed job without an exit code', true, ended);
    if (WORKER_FAULT_EXITS.has(status.exitCode)) return unknown(`remote worker fault (exit ${status.exitCode})`, true, { ...ended, exitCode: status.exitCode });
    return { ...base, state: 'failed', final: true, exitCode: status.exitCode, ...ended, ...(await keepLog()) };
  }
  if (status.state !== 'completed') return unknown(`remote job ${status.state}`, true, { ...ended, ...(await keepLog()) });

  // Completed: passed only if this machine's validator accepts the artifacts.
  let fetched;
  try {
    fetched = await remoteGateControl({ connect, requestBytes, operation: 'fetch', spoolRoot });
    if (fetched.code !== WORKER_EXIT.ok) return unknown(`fetch failed: ${fetched.reason ?? `exit ${fetched.code}`}`);
  } catch (error) { return unknown(`fetch failed: ${error.message}`); }
  try {
    const p = fetched.frame.paths;
    acceptRemoteGateResult({ repo, home, requestBytes, trust, gate, job, requireNode, validateEvidence,
      resultBytes: readFileSync(p['result.json']), gateLog: readFileSync(p['gate.log.gz']),
      evidenceBytes: readFileSync(p['evidence.json']), authenticatedHostKey: fetched.authenticatedHostKey });
    let kept = {};
    if (logDir) {
      try { const dest = join(logDir, `${facts.id}.log.gz`); writeFileSync(dest, readFileSync(p['gate.log.gz']), { mode: 0o600 }); kept = { log: dest }; }
      catch (error) { kept = { logError: String(error.message) }; }
    }
    return { ...base, state: 'passed', final: true, ...ended, ...kept };
  } catch (error) {
    return unknown(`remote evidence refused: ${error.message}`, true, ended);
  } finally { rmSync(fetched.frame.work, { recursive: true, force: true }); }
}

const resultPath = (dir, id) => join(dir, `${id}.result.json`);

/** Write a FINAL result once, atomically (a reader never sees half a file). */
export function writeDetachedResult(dir, result) {
  if (!result?.final || !ID.test(result.id ?? '')) return false;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${result.id}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, JSON.stringify({ version: 1, ...result, writtenAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
  renameSync(tmp, resultPath(dir, result.id));
  return true;
}

/** A written result, or null when none has been written. A file that is there but
 * does not read as a result is `unknown`, never a verdict. */
export function readDetachedResult(dir, id) {
  let text;
  try { text = readFileSync(resultPath(dir, id), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; return { id, state: 'unknown', final: false, reason: `result unreadable: ${error.code ?? error.message}` }; }
  try {
    const r = JSON.parse(text);
    if (r?.version !== 1 || r.id !== id || !DETACHED_STATES.includes(r.state) || r.final !== true) throw new Error('not a detached result');
    if (r.state === 'passed' && r.reason) throw new Error('a passed result with a reason');
    return r;
  } catch (error) { return { id, state: 'unknown', final: false, reason: `result unreadable: ${error.message}` }; }
}

/** The state of a detached request: the written result if there is one, else one read
 * of the worker (and, if that read finds the job finished, the result is written). */
export async function detachedState({ dir, id, read }) {
  const written = readDetachedResult(dir, id);
  if (written && written.final) return written;
  let live;
  try { live = await read(); } catch (error) { live = { id, state: 'unknown', final: false, reason: `read failed: ${error.message}` }; }
  if (!live || !DETACHED_STATES.includes(live.state)) live = { id, state: 'unknown', final: false, reason: 'no state' };
  if (live.final) writeDetachedResult(dir, live);
  return live;
}

/** The waiter's loop: read until the job ends, then write its result. It stops after
 * `maxMs`, or after `maxUnreachable` unknown reads in a row, writing nothing: a later
 * `remote state` read can still settle the request. Never retries a submission. */
export async function waitDetached({ dir, id, read, pollMs = 30_000, maxMs = 3 * 3600_000, maxUnreachable = 10, log = () => {} }) {
  const began = performance.now();
  let misses = 0; let last = null;
  for (;;) {
    last = await detachedState({ dir, id, read });
    if (last.final) { log(`${id}: ${last.state}`); return last; }
    if (last.state === 'unknown') { if (++misses >= maxUnreachable) { log(`${id}: gave up after ${misses} unreadable reads (${last.reason})`); return last; } }
    else misses = 0;
    if (performance.now() - began > maxMs) { log(`${id}: still ${last.state} at the time limit`); return last; }
    await delay(pollMs);
  }
}

/** Start the waiter as its own session, so it outlives the submitting process. */
export function spawnDetachedWaiter({ argv, cwd, logFile, env = process.env }) {
  const fd = openSync(logFile, 'a', 0o600);
  try {
    const child = spawn(process.execPath, argv, { cwd, env, detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
    return child.pid;
  } finally { closeSync(fd); }
}
