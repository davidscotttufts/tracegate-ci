/** Remote gate: validate evidence from an authenticated, explicitly trusted runner.
 * This is an evidence reader, not SSH authentication or a malicious-worker sandbox.
 * Keep it on the submitting host; never execute a verifier downloaded from a worker.
 * Nothing here imports a remote result into the local Tracegate ledger: a footprint
 * recorded on a Linux worker is not a footprint of this machine.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sha = (value, name, length = 64) => assert.match(value, new RegExp(`^[a-f0-9]{${length}}$`), name);
function object(value, name) {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value), name);
}
function instant(value, name) {
  assert.equal(typeof value, 'string', name);
  assert.match(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/, name);
  const n = Date.parse(value);
  assert(Number.isFinite(n), name);
  assert.equal(new Date(n).toISOString(), value.includes('.') ? value : value.replace('Z', '.000Z'), name);
  return n;
}
function json(bytes, name, max = 1024 * 1024) {
  assert(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= max, name);
  const value = JSON.parse(bytes.toString('utf8'));
  object(value, name);
  return value;
}

/** The ref the candidate's base must be, in the snapshot and on the worker. */
export const BASE_REF = /^refs\/[\x21-\x7e]{1,240}$/;

/** The gate a project asks for: install steps, then ONE command. Both sides hold
 * it as configuration (the worker runs its own; the controller compares the one
 * the worker reports with its own). A step is a shell string run at the checkout
 * root, or { run, cwd } with cwd relative to it. */
export function normalizeGateSpec(spec) {
  object(spec, 'gate spec');
  const step = (s, name) => {
    const v = typeof s === 'string' ? { run: s, cwd: '.' } : s;
    object(v, name);
    assert.equal(typeof v.run, 'string', `${name} run`);
    assert(v.run.length > 0 && v.run.length <= 4096 && !/[\x00\r\n]/.test(v.run), `${name} run`);
    const cwd = v.cwd ?? '.';
    assert(typeof cwd === 'string' && cwd.length <= 512 && !cwd.startsWith('/')
      && !cwd.split('/').some((p) => p === '..' || p === '') , `${name} cwd`);
    return { run: v.run, cwd };
  };
  const install = spec.install === undefined ? [] : Array.isArray(spec.install) ? spec.install : [spec.install];
  assert(install.length <= 32, 'gate install steps');
  const evidenceFile = spec.evidenceFile ?? null;
  assert(evidenceFile === null || (typeof evidenceFile === 'string' && evidenceFile.length <= 512
    && !evidenceFile.startsWith('/') && !evidenceFile.split('/').some((p) => p === '..' || p === '')), 'gate evidenceFile');
  const out = { install: install.map((s, i) => step(s, `gate install[${i}]`)), command: step(spec.command, 'gate command'), evidenceFile };
  if (spec.jobs === undefined || spec.jobs === null) return out;
  object(spec.jobs, 'gate jobs');
  const names = Object.keys(spec.jobs);
  assert(names.length <= 16, 'gate jobs');
  const jobs = {};
  for (const name of names) {
    assert.match(name, JOB_NAME, 'gate job name');
    const j = spec.jobs[name];
    object(j, `gate job ${name}`);
    for (const k of Object.keys(j)) assert(['install', 'command', 'evidenceFile', 'files', 'maxMin'].includes(k), `gate job ${name}: unknown key ${k}`);
    object(j.files, `gate job ${name} files`);
    assert(typeof j.files.pattern === 'string' && j.files.pattern.length > 0 && j.files.pattern.length <= 512, `gate job ${name} files.pattern`);
    new RegExp(`^(?:${j.files.pattern})$`);
    const max = j.files.max ?? 40; const maxMin = j.maxMin ?? 15;
    assert(Number.isSafeInteger(max) && max >= 1 && max <= 200, `gate job ${name} files.max`);
    assert(Number.isFinite(maxMin) && maxMin > 0 && maxMin <= 60, `gate job ${name} maxMin`);
    jobs[name] = { ...normalizeGateSpec({ install: j.install, command: j.command, evidenceFile: j.evidenceFile }),
      files: { pattern: j.files.pattern, max }, maxMin };
  }
  return { ...out, jobs };
}

/** The full gate alone, without the small jobs configured beside it. */
export function gateOnly(spec) {
  const { jobs, ...gate } = normalizeGateSpec(spec);
  return gate;
}

const JOB_NAME = /^[a-z][a-z0-9-]{0,31}$/;
// A file name reaches the job's command as a separate argument ("$@"), never as shell
// text. It cannot start with a dash (an option), be absolute, or climb out.
const JOB_FILE = /^[A-Za-z0-9_@][A-Za-z0-9._@+/-]{0,255}$/;

/** A small job a request asks for: { name, files }. It picks one of the operator's
 * configured commands by name and lists files for it; it can never supply a command. */
function parseJob(job) {
  object(job, 'request job');
  assert.deepEqual(Object.keys(job).sort(), ['files', 'name'], 'request job fields');
  assert(typeof job.name === 'string' && JOB_NAME.test(job.name), 'request job name');
  assert(Array.isArray(job.files) && job.files.length >= 1 && job.files.length <= 200, 'request job files');
  for (const f of job.files) {
    assert(typeof f === 'string' && JOB_FILE.test(f) && !f.split('/').some((p) => p === '' || p === '.' || p === '..'), 'request job file name');
  }
  assert.equal(new Set(job.files).size, job.files.length, 'request job repeats a file');
  return job;
}

/** The configured spec for a request's job, or a refusal. Both sides call this. */
export function jobSpec(spec, job) {
  const { jobs = {} } = normalizeGateSpec(spec);
  parseJob(job);
  assert(Object.hasOwn(jobs, job.name), `no job named ${job.name} is configured (known: ${Object.keys(jobs).join(', ') || 'none'})`);
  const found = jobs[job.name];
  assert(job.files.length <= found.files.max, `job ${job.name} takes at most ${found.files.max} files`);
  const allowed = new RegExp(`^(?:${found.files.pattern})$`);
  for (const f of job.files) assert(allowed.test(f), `job ${job.name} does not take ${f}`);
  return found;
}

/** Shared pre-execution contract. The trust object is local runner policy, not
 * data submitted by the candidate. No field can select a command or directory.
 */
export function parseRemoteGateRequest(requestBytes, trust, now = Date.now()) {
  object(trust, 'local runner trust is required');
  assert.match(trust.runnerId, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'runner identity');
  sha(trust.policySha256, 'locally approved runner policy');
  const request = json(requestBytes, 'request');
  // `incremental` (the bundle builds on what the worker already has) and `job` (a small
  // job, not the gate) are present only when used.
  const optional = ['incremental', 'job'].filter((k) => Object.hasOwn(request, k));
  assert.deepEqual(Object.keys(request).sort(), ['version', 'id', 'createdAt', 'expiresAt',
    'commit', 'tree', 'base', 'baseRef', 'refsSha256', 'bundleSha256', 'runnerId', 'policySha256', ...optional].sort(), 'request fields');
  if (optional.includes('incremental')) assert.equal(request.incremental, true, 'request incremental');
  if (optional.includes('job')) parseJob(request.job);
  assert.equal(request.version, 1, 'request version');
  sha(request.id, 'fresh request ID', 32);
  for (const key of ['commit', 'tree', 'base']) sha(request[key], key, 40);
  for (const key of ['refsSha256', 'bundleSha256']) sha(request[key], key);
  assert(typeof request.baseRef === 'string' && BASE_REF.test(request.baseRef), 'base ref');
  assert.equal(request.runnerId, trust.runnerId, 'request runner differs from local trust');
  assert.equal(request.policySha256, trust.policySha256, 'request policy differs from local trust');
  const issued = instant(request.createdAt, 'request creation time');
  const expires = instant(request.expiresAt, 'request expiry');
  assert(Number.isFinite(now) && issued <= now && now <= expires, 'request is not currently valid');
  assert(expires > issued && expires - issued <= 6 * 60 * 60 * 1000, 'request lifetime exceeds six hours');
  return request;
}

/**
 * `trust`, `gate` and `authenticatedHostKey` come from local configuration and the
 * SSH controller, not fields read from resultBytes. Hashes bind exact bytes.
 * `requireNode` (a RegExp or source string) pins the worker's Node version when set.
 * `validateEvidence({ evidence, request, result })` is the project's own LOCAL check
 * of its evidence file (it throws to refuse); without it evidence is only bound by hash.
 * `job` is the small job this side asked for. Without it the request must be for the full
 * gate, so a small job's result can never be accepted as one.
 */
export function validateRemoteGateResult({ requestBytes, resultBytes, gateLog,
  evidenceBytes, trust, gate, job = null, authenticatedHostKey, requireNode = null, validateEvidence = null, now = Date.now() }) {
  object(trust, 'local runner trust is required');
  assert.match(trust.hostKey, /^SHA256:[A-Za-z0-9+/]{43}$/, 'pinned SSH host key');
  assert.equal(authenticatedHostKey, trust.hostKey, 'SSH host identity differs');
  assert.match(trust.runnerId, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'runner identity');
  sha(trust.policySha256, 'locally approved runner policy');
  const request = parseRemoteGateRequest(requestBytes, trust, now);
  assert.deepEqual(request.job ?? null, job, 'the request was for other work than this side asked for');
  const expectedGate = job ? jobSpec(gate, job) : gateOnly(gate);
  const result = json(resultBytes, 'result');
  assert.equal(result.version, 1, 'result version');
  const issued = instant(request.createdAt, 'request creation time');
  assert.equal(result.id, request.id, 'result belongs to another request');
  assert.equal(result.requestSha256, sha256(requestBytes), 'request bytes changed');
  assert.deepEqual(result.job ?? null, job, 'worker did other work than this side asked for');
  for (const key of ['runnerId', 'policySha256', 'commit', 'base', 'baseRef', 'refsSha256', 'bundleSha256']) {
    assert.equal(result[key], request[key], `result ${key} differs`);
  }
  assert.equal(result.treeBefore, request.tree, 'worker started with another tree');
  assert.equal(result.treeAfter, request.tree, 'worker tree changed');
  assert.equal(result.dirtyBefore, false, 'worker started dirty');
  assert.equal(result.dirtyAfter, false, 'worker finished dirty');
  assert.equal(result.exitCode, 0, 'remote gate failed or was interrupted');
  assert.equal(typeof result.nodeVersion, 'string', 'worker Node version');
  if (requireNode) assert.match(result.nodeVersion, requireNode instanceof RegExp ? requireNode : new RegExp(requireNode), 'worker Node version');
  // The worker runs ITS configured gate; it must be the one this side asked for.
  assert.deepEqual(result.gate, expectedGate, 'wrong gate command');
  const started = instant(result.startedAt, 'worker start');
  const finished = instant(result.finishedAt, 'worker finish');
  assert(issued <= started && started < finished && finished <= now, 'worker times do not belong to this request');
  assert(Number.isFinite(result.gateDurationMs) && result.gateDurationMs > 0
    && result.gateDurationMs <= finished - started, 'gate duration missing or exceeds the worker interval');
  object(result.artifacts, 'artifact digests missing');
  assert.deepEqual(Object.keys(result.artifacts).sort(), ['evidence', 'gateLog'], 'artifact digest fields');
  for (const [name, bytes] of Object.entries({ gateLog, evidence: evidenceBytes })) {
    assert(Buffer.isBuffer(bytes) && bytes.length > 0, `${name} missing or empty`);
    sha(result.artifacts[name], `${name} digest`);
    assert.equal(sha256(bytes), result.artifacts[name], `${name} bytes differ`);
  }
  const evidence = json(evidenceBytes, 'evidence', 8 * 1024 * 1024);
  if (!job && expectedGate.evidenceFile && validateEvidence) validateEvidence({ evidence, request, result });
  else if (expectedGate.evidenceFile) assert(Object.keys(evidence).length > 0, 'evidence file missing');
  return { commit: request.commit, tree: request.tree, base: request.base, requestId: request.id,
    runnerId: trust.runnerId, gateDurationMs: result.gateDurationMs, nodeVersion: result.nodeVersion,
    provenance: 'trusted SSH runner; not a signature against a compromised worker' };
}
