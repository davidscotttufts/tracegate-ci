import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeGateSpec, sha256, validateRemoteGateResult } from '../src/remote/result.mjs';

// The local result reader: every field binds this request, this tree, this gate
// and these bytes, or the remote result is refused (a fallback, never green).
const bytes = (v) => Buffer.from(JSON.stringify(v));
function fixture() {
  const trust = { hostKey: `SHA256:${'A'.repeat(43)}`, runnerId: 'test-mac', policySha256: 'a'.repeat(64) };
  const request = { version: 1, id: '1'.repeat(32), createdAt: '2026-10-28T00:00:00Z',
    expiresAt: '2026-10-28T06:00:00Z', commit: 'b'.repeat(40), tree: 'c'.repeat(40),
    base: 'd'.repeat(40), baseRef: 'refs/remotes/origin/main', refsSha256: 'e'.repeat(64), bundleSha256: 'f'.repeat(64),
    runnerId: trust.runnerId, policySha256: trust.policySha256 };
  const gate = { install: ['npm ci', { run: 'npm ci', cwd: 'web' }], command: 'npm test', evidenceFile: 'out/evidence.json' };
  const evidence = { tool: 'project-gate', head: request.commit, verdict: 'green' };
  const result = { ...request, requestSha256: sha256(bytes(request)), treeBefore: request.tree,
    treeAfter: request.tree, dirtyBefore: false, dirtyAfter: false, exitCode: 0,
    startedAt: '2026-10-28T00:01:00Z', finishedAt: '2026-10-28T00:36:00Z',
    nodeVersion: '22.23.4', gate: normalizeGateSpec(gate), gateDurationMs: 1800000 };
  return { trust, request, evidence, result, gate, gateLog: Buffer.from('fixture canonical full gate output\n') };
}
function input(f, extra = {}) {
  const evidenceBytes = bytes(f.evidence);
  const artifacts = { gateLog: sha256(f.gateLog), evidence: sha256(evidenceBytes) };
  return { requestBytes: bytes(f.request), resultBytes: bytes({ ...f.result, artifacts }),
    evidenceBytes, gateLog: f.gateLog, trust: f.trust, gate: f.gate,
    authenticatedHostKey: f.trust.hostKey, now: Date.parse('2026-10-28T00:40:00Z'), ...extra };
}
// The project's own evidence check, as a train would load it from its checkout.
const projectCheck = ({ evidence, request }) => {
  assert.equal(evidence.head, request.commit, 'evidence is for another commit');
  assert.equal(evidence.verdict, 'green', 'project evidence is not green');
};

test('accepts a bound full gate', () => {
  const verdict = validateRemoteGateResult(input(fixture(), { validateEvidence: projectCheck, requireNode: '^22\\.' }));
  assert.equal(verdict.commit, 'b'.repeat(40));
  assert.equal(verdict.gateDurationMs, 1800000);
});
for (const [name, mutate, pattern] of [
  ['another request', f => { f.result.id = '2'.repeat(32); }, /another request/],
  ['another runner', f => { f.result.runnerId = 'other-mac'; }, /runnerId differs/],
  ['unapproved policy', f => { f.result.policySha256 = '0'.repeat(64); }, /policySha256 differs/],
  ['another base', f => { f.result.base = '0'.repeat(40); }, /base differs/],
  ['another base ref', f => { f.result.baseRef = 'refs/heads/other'; }, /baseRef differs/],
  ['another ref snapshot', f => { f.result.refsSha256 = '0'.repeat(64); }, /refsSha256 differs/],
  ['another bundle', f => { f.result.bundleSha256 = '0'.repeat(64); }, /bundleSha256 differs/],
  ['tree changed', f => { f.result.treeAfter = '0'.repeat(40); }, /tree changed/],
  ['dirty worker', f => { f.result.dirtyAfter = true; }, /finished dirty/],
  ['interrupted gate', f => { f.result.exitCode = 143; }, /failed or was interrupted/],
  ['quick gate', f => { f.result.gate.command.run = 'npm run test:quick'; }, /wrong gate command/],
  ['skipped install step', f => { f.result.gate.install.pop(); }, /wrong gate command/],
  ['install step in another directory', f => { f.result.gate.install[1].cwd = '.'; }, /wrong gate command/],
  ['no evidence file required by the worker', f => { f.result.gate.evidenceFile = null; }, /wrong gate command/],
  ['stale worker times', f => { f.result.startedAt = '2026-10-27T00:01:00Z'; }, /do not belong to this request/],
  ['gate longer than the worker', f => { f.result.gateDurationMs = 36 * 60_000; }, /gate duration/],
  ['missing gate duration', f => { delete f.result.gateDurationMs; }, /gate duration/],
  ['evidence for another head', f => { f.evidence.head = '0'.repeat(40); }, /another commit/],
  ['red project evidence', f => { f.evidence.verdict = 'red'; }, /not green/],
  ['missing log', f => { f.gateLog = Buffer.alloc(0); }, /missing or empty/],
]) test(`rejects ${name}`, () => {
  const f = fixture(); mutate(f);
  assert.throws(() => validateRemoteGateResult(input(f, { validateEvidence: projectCheck })), pattern);
});
for (const [name, mutate, pattern] of [
  ['wrong authenticated SSH key', i => { i.authenticatedHostKey = `SHA256:${'B'.repeat(43)}`; }, /SSH host identity differs/],
  ['an unauthenticated connection', i => { i.authenticatedHostKey = null; }, /SSH host identity differs/],
  ['expired request', i => { i.now = Date.parse('2026-10-28T06:00:01Z'); }, /not currently valid/],
  ['missing log bytes', i => { i.gateLog = undefined; }, /missing or empty/],
  ['changed log bytes', i => { i.gateLog = Buffer.from('truncated'); }, /gateLog bytes differ/],
  ['changed evidence bytes', i => { i.evidenceBytes = Buffer.from('{}'); }, /evidence bytes differ/],
  ['changed request bytes', i => { i.requestBytes = Buffer.concat([i.requestBytes, Buffer.from(' ')]); }, /request bytes changed/],
  ['an old Node on the worker', i => { i.requireNode = '^24\\.'; }, /Node version/],
  ['a local gate spec the worker did not run', i => { i.gate = { ...i.gate, command: 'npm run lint' }; }, /wrong gate command/],
  ['an empty evidence file when one is required', i => {
    i.evidenceBytes = Buffer.from('{}'); const r = JSON.parse(i.resultBytes); r.artifacts.evidence = sha256(i.evidenceBytes); i.resultBytes = bytes(r);
  }, /evidence file missing/],
]) test(`rejects ${name}`, () => {
  const i = input(fixture()); mutate(i);
  assert.throws(() => validateRemoteGateResult(i), pattern);
});

test('a gate spec is closed: a path that leaves the checkout is refused', () => {
  for (const bad of [{ command: 'x', install: [{ run: 'y', cwd: '../up' }] }, { command: { run: 'x', cwd: '/abs' } },
    { command: 'x', evidenceFile: '../outside.json' }, { command: 'line\nbreak' }, {}]) {
    assert.throws(() => normalizeGateSpec(bad), /gate/);
  }
});
