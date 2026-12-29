import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptRemoteGateResult } from '../src/remote/accept.mjs';
import { sha256 } from '../src/remote/result.mjs';

const bytes = value => Buffer.from(JSON.stringify(value));
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'remote-accept-test-'));
  const repo = join(home, 'repo'); mkdirSync(repo);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'user.name=Acceptance Test',
    '-c', 'user.email=accept@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'candidate.txt'), 'base\n');
  git('add', 'candidate.txt'); git('commit', '-qm', 'base');
  const main = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', main);
  writeFileSync(join(repo, 'candidate.txt'), 'candidate\n');
  git('add', 'candidate.txt'); git('commit', '-qm', 'candidate');
  const trust = { runnerId: 'accept-test', policySha256: 'a'.repeat(64), hostKey: `SHA256:${'A'.repeat(43)}` };
  const request = { version: 1, id: '1'.repeat(32), createdAt: '2026-10-28T00:00:00Z',
    expiresAt: '2026-10-28T06:00:00Z', commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'),
    base: main, baseRef: 'refs/remotes/origin/main', refsSha256: 'e'.repeat(64), bundleSha256: 'f'.repeat(64), runnerId: trust.runnerId,
    policySha256: trust.policySha256 };
  const gateLog = Buffer.from('synthetic gate artifact; this is not a real remote run\n');
  const gate = { install: ['npm ci'], command: 'npm test' };
  const evidence = {};
  const f = { home, repo, git, trust, request, gateLog, gate, evidence };
  f.input = () => {
    const requestBytes = bytes(request); const evidenceBytes = bytes(evidence);
    return { home: f.home, repo: f.repo, requestBytes, trust, gateLog, evidenceBytes, gate,
      authenticatedHostKey: trust.hostKey, now: Date.parse('2026-10-28T00:40:00Z'),
      resultBytes: bytes({ ...request, requestSha256: sha256(requestBytes), treeBefore: request.tree,
        treeAfter: request.tree, dirtyBefore: false, dirtyAfter: false, exitCode: 0,
        nodeVersion: '22.23.4', gateDurationMs: 1800000,
        gate: { install: [{ run: 'npm ci', cwd: '.' }], command: { run: 'npm test', cwd: '.' }, evidenceFile: null },
        startedAt: '2026-10-28T00:01:00Z', finishedAt: '2026-10-28T00:36:00Z',
        artifacts: { gateLog: sha256(gateLog), evidence: sha256(evidenceBytes) } }) };
  };
  return f;
}

test('reads an actual unchanged checkout and preserves the advisory result without merge authority', t => {
  const f = fixture(t); const before = f.git('status', '--porcelain');
  const result = acceptRemoteGateResult(f.input());
  assert.deepEqual(result.candidate, { commit: f.request.commit, tree: f.request.tree, base: f.request.base });
  assert.equal(result.mergeAuthorized, false);
  assert.equal(f.git('status', '--porcelain'), before);
});

for (const [name, change, pattern] of [
  ['same-tree different commit', f => { f.git('commit', '--amend', '-qm', 'changed commit'); }, /HEAD moved/],
  ['wrong local tree claim', f => { f.request.tree = '0'.repeat(40); }, /tree differs/],
  ['modified tracked source', f => { writeFileSync(join(f.repo, 'candidate.txt'), 'changed\n'); }, /is dirty/],
  ['staged source', f => { writeFileSync(join(f.repo, 'candidate.txt'), 'staged\n'); f.git('add', 'candidate.txt'); }, /is dirty/],
  ['untracked source', f => { writeFileSync(join(f.repo, 'unexpected.txt'), 'untracked\n'); }, /is dirty/],
  ['new base observation', f => { f.git('update-ref', 'refs/remotes/origin/main', f.request.commit); }, /base observation moved/],
  ['nested checkout directory', f => { mkdirSync(join(f.repo, 'nested')); f.repo = join(f.repo, 'nested'); }, /checkout root/],
]) test(`refuses ${name} even when the worker artifacts agree with the request`, t => {
  const f = fixture(t); change(f); assert.throws(() => acceptRemoteGateResult(f.input()), pattern);
});

test('ambient Git redirection cannot substitute another clean checkout for dirty local source', t => {
  const f = fixture(t); const other = fixture(t);
  writeFileSync(join(f.repo, 'candidate.txt'), 'dirty local source\n');
  const previous = process.env.GIT_DIR; process.env.GIT_DIR = join(other.repo, '.git');
  try { assert.throws(() => acceptRemoteGateResult(f.input()), /is dirty/); }
  finally { if (previous === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = previous; }
  assert.equal(readFileSync(join(f.repo, 'candidate.txt'), 'utf8'), 'dirty local source\n');
});
