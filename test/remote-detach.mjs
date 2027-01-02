#!/usr/bin/env node
// `remote job --detach`: the submitter returns as soon as the worker has the job, a
// waiter in its own session writes the result when the worker finishes, and any read
// that cannot be trusted is `unknown`, never success.
//
// The real worker entry, supervisor and job command run on this machine, as in
// test/remote-e2e.mjs; the SSH hop is a local pipe. Synthetic repository and job.
// Every check is a ✓/✗ line (test/sabotage.mjs reads them).
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const REMOTE = join(SRC, 'remote');
const { runRemoteGate } = await import(pathToFileURL(join(REMOTE, 'controller.mjs')).href);
const { admitRemoteGateJob, readRemoteGateJob } = await import(pathToFileURL(join(REMOTE, 'job.mjs')).href);
const { detachedState, readDetached, readDetachedResult, stateExit, waitDetached, writeDetachedResult } =
  await import(pathToFileURL(join(SRC, 'remote-detach.mjs')).href);

if (!['darwin', 'linux'].includes(process.platform)) { console.log('  (remote-detach: darwin and linux only)'); process.exit(0); }

const HOST_KEY = 'SHA256:' + 'A'.repeat(43);
const GATE = { install: ['fixture-install'], command: 'fixture-gate', evidenceFile: 'out/evidence.json',
  jobs: { tests: { install: ['fixture-install'], command: 'fixture-job "$@"', files: { pattern: 'test/.*\\.test\\.js', max: 3 }, maxMin: 5 } } };
const JOB = { name: 'tests', files: ['test/slow.test.js'] };
const cleanup = [];

function privateDir(parent, name) { const d = join(parent, name); mkdirSync(d, { mode: 0o700 }); return d; }
function git(cwd, ...args) {
  return execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim();
}

/** A worker (config on disk, so another process can reach it too) and a candidate. */
function fixture({ slowMs = 1500 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-detach-')); chmodSync(dir, 0o700);
  cleanup.push(dir);
  const bin = privateDir(dir, 'bin');
  writeFileSync(join(bin, 'fixture-install'), '#!/bin/sh\nexit 0\n');
  writeFileSync(join(bin, 'fixture-gate'), '#!/bin/sh\nexit 0\n');
  // A file that says "slow" takes a while; one that says "fail" fails the job.
  writeFileSync(join(bin, 'fixture-job'), `#!/bin/sh\nfor f in "$@"; do echo "arg:$f"; if grep -q slow "$f"; then sleep ${slowMs / 1000}; fi; if grep -q fail "$f"; then exit 4; fi; done\nexit 0\n`);
  for (const f of readdirSync(bin)) chmodSync(join(bin, f), 0o755);
  const repo = privateDir(dir, 'candidate');
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), 'out/\n'); writeFileSync(join(repo, 'README.md'), 'candidate\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/origin/main', base);
  mkdirSync(join(repo, 'test'));
  writeFileSync(join(repo, 'test', 'slow.test.js'), 'slow\n'); writeFileSync(join(repo, 'test', 'fail.test.js'), 'fail\n');
  writeFileSync(join(repo, 'test', 'quick.test.js'), 'quick\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'candidate');
  const commit = git(repo, 'rev-parse', 'HEAD');
  const policySha256 = 'a'.repeat(64);
  const config = {
    root: privateDir(dir, 'jobs'), spoolRoot: privateDir(dir, 'spool'), runnerRoot: privateDir(dir, 'runner'),
    logRoot: privateDir(dir, 'logs'), cacheRoot: join(dir, 'cache'), trust: { runnerId: 'fixture-runner', policySha256 },
    node: process.execPath, installDir: REMOTE, launcher: 'detach', timing: { sampleMs: 25, quietMs: 60, graceMs: 400 }, gate: GATE,
    env: { PATH: `${bin}:/usr/bin:/bin`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  };
  const configPath = join(dir, 'worker.json'); writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const trust = { runnerId: 'fixture-runner', policySha256, hostKey: HOST_KEY };
  const jobs = () => readdirSync(config.root).filter((n) => /^[a-f0-9]{32}$/.test(n)).map((id) =>
    readRemoteGateJob({ root: config.root, trust: config.trust, requestBytes: readFileSync(join(config.root, id, 'request.json')) }));
  return { dir, repo, commit, base, configPath, config, trust, jobs, results: privateDir(dir, 'results') };
}

// The pipe connector, as a module a second process can import: the submitter and the
// waiter below run in processes of their own, exactly as the CLI's do.
const HELPER = `
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [mode, raw] = process.argv.slice(2);
const a = JSON.parse(raw);
const { runRemoteGate } = await import(a.controller);
const { readDetached, waitDetached, spawnDetachedWaiter } = await import(a.detach);
const connect = () => {
  const child = spawn(process.execPath, [a.main, 'worker'], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', TRACEGATE_REMOTE_WORKER_CONFIG: a.configPath } });
  let stderr = ''; child.stderr.setEncoding('utf8'); child.stderr.on('data', (d) => { stderr += d; });
  const exit = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  return { stdin: child.stdin, stdout: child.stdout, exit, authenticatedHostKey: exit.then(() => a.hostKey), stderr: () => stderr };
};
const work = mkdtempSync(join(a.dir, 'work-'));
if (mode === 'submit') {
  let requestBytes;
  const out = await runRemoteGate({ repo: a.repo, home: mkdtempSync(join(a.dir, 'home-')), commit: a.commit, base: a.base,
    baseRef: 'refs/remotes/origin/main', trust: a.trust, workRoot: work, connect, gate: a.gate, job: a.job, detach: true,
    onRequest: (b) => { requestBytes = b; } });
  if (out.verdict === 'detached') {
    writeFileSync(join(a.dir, 'request-' + out.id), requestBytes, { mode: 0o600 });
    out.waiter = spawnDetachedWaiter({ argv: [process.argv[1], 'wait', JSON.stringify({ ...a, id: out.id })], cwd: a.dir, logFile: join(a.dir, 'waiter.log') });
  }
  process.stdout.write(JSON.stringify(out));
} else {
  const { readFileSync } = await import('node:fs');
  const requestBytes = readFileSync(join(a.dir, 'request-' + a.id));
  const read = () => readDetached({ connect, requestBytes, spoolRoot: work, repo: a.repo, home: mkdtempSync(join(a.dir, 'home-')),
    trust: a.trust, gate: a.gate, job: a.job });
  const last = await waitDetached({ dir: a.results, id: a.id, read, pollMs: 100, maxMs: 60000 });
  console.error('waiter done: ' + last.state);
}
`;

function connector(f) {
  return () => {
    const child = spawn(process.execPath, [join(REMOTE, 'main.mjs'), 'worker'], {
      stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', TRACEGATE_REMOTE_WORKER_CONFIG: f.configPath } });
    let stderr = ''; child.stderr.setEncoding('utf8'); child.stderr.on('data', (d) => { stderr += d; });
    const exit = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    return { stdin: child.stdin, stdout: child.stdout, exit, authenticatedHostKey: exit.then(() => HOST_KEY), stderr: () => stderr };
  };
}
function local(f, extra = {}) {
  return { repo: f.repo, home: mkdtempSync(join(f.dir, 'home-')), commit: f.commit, base: f.base, baseRef: 'refs/remotes/origin/main',
    trust: f.trust, workRoot: mkdtempSync(join(f.dir, 'work-')), connect: connector(f), gate: GATE, pollMs: 100, ...extra };
}
function reader(f, requestBytes, extra = {}) {
  return () => readDetached({ connect: connector(f), requestBytes, spoolRoot: mkdtempSync(join(f.dir, 'work-')), repo: f.repo,
    home: mkdtempSync(join(f.dir, 'home-')), trust: f.trust, gate: GATE, job: JOB, ...extra });
}
const until = async (fn, ms = 20_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await delay(50); } };

try {
  // ── detach returns before the job finishes ─────────────────────────────────
  {
    const f = fixture();
    let requestBytes;
    const began = Date.now();
    const out = await runRemoteGate({ ...local(f), job: JOB, detach: true, onRequest: (b) => { requestBytes = b; } });
    const took = Date.now() - began;
    check('detach: the submission returns "detached" with a request id', out.verdict === 'detached' && /^[a-f0-9]{32}$/.test(out.id ?? ''), JSON.stringify(out));
    const [job] = f.jobs();
    check('detach: it returned while the job had not ended on the worker', job && ['accepted', 'starting', 'running'].includes(job.state), job?.state);
    check('detach: it names the head it submitted', out.commit === f.commit);
    const first = await reader(f, requestBytes)();
    check('detach: a read right after is queued or running, not final', ['queued', 'running'].includes(first.state) && first.final === false, JSON.stringify(first));
    check('detach: queued and running exit 4 (not passed, not failed)', stateExit('queued') === 4 && stateExit('running') === 4);
    const done = await until(async () => { const r = await reader(f, requestBytes)(); return r.final ? r : null; });
    check('detach: the job then passes on its own, validated here', done?.state === 'passed', JSON.stringify(done));
    check('detach: the result carries the head it ran on and its minutes', done?.head === f.commit && typeof done?.minutes === 'number' && done.minutes >= 0, JSON.stringify(done));
    check(`detach: the submitter did not wait for the job (${took} ms)`, done && Date.parse(done.finishedAt) > began + took - 50);
  }

  // ── the result appears after the submitting process has exited ─────────────
  {
    const f = fixture({ slowMs: 2000 });
    const helper = join(f.dir, 'helper.mjs'); writeFileSync(helper, HELPER);
    const args = { dir: f.dir, results: f.results, repo: f.repo, commit: f.commit, base: f.base, trust: f.trust, gate: GATE, job: JOB,
      configPath: f.configPath, hostKey: HOST_KEY, main: join(REMOTE, 'main.mjs'),
      controller: pathToFileURL(join(REMOTE, 'controller.mjs')).href, detach: pathToFileURL(join(SRC, 'remote-detach.mjs')).href };
    const stdout = execFileSync(process.execPath, [helper, 'submit', JSON.stringify(args)], { encoding: 'utf8', timeout: 30_000 });
    const out = JSON.parse(stdout);
    const [job] = f.jobs();
    check('after exit: the submitting process exited with the job still unfinished', out.verdict === 'detached' && ['accepted', 'starting', 'running'].includes(job?.state), `${stdout} ${job?.state}`);
    check('after exit: no result was written yet', readDetachedResult(f.results, out.id) === null);
    check('after exit: a waiter was started in its own session', Number.isSafeInteger(out.waiter));
    const written = await until(() => readDetachedResult(f.results, out.id), 30_000);
    check('after exit: the waiter wrote the result when the worker finished', written?.state === 'passed' && written.final === true,
      `${JSON.stringify(written)} ${existsSync(join(f.dir, 'waiter.log')) ? readFileSync(join(f.dir, 'waiter.log'), 'utf8').slice(-400) : ''}`);
    check('after exit: the written result names the head, the minutes and the job', written?.head === f.commit && typeof written?.minutes === 'number' && written?.job === 'tests', JSON.stringify(written));
    const again = await detachedState({ dir: f.results, id: out.id, read: () => { throw new Error('must not ask the worker again'); } });
    check('after exit: a later read returns the written result without asking the worker', again.state === 'passed');
  }

  // ── a failed job is failed, with its exit code ─────────────────────────────
  {
    const f = fixture();
    let requestBytes;
    const out = await runRemoteGate({ ...local(f), job: { name: 'tests', files: ['test/fail.test.js'] }, detach: true, onRequest: (b) => { requestBytes = b; } });
    const done = await until(async () => { const r = await reader(f, requestBytes)(); return r.final ? r : null; });
    check('failed: a job that failed reads failed, final, with its exit code', out.verdict === 'detached' && done?.state === 'failed' && done.exitCode === 4, JSON.stringify(done));
    check('failed: exit 1', stateExit('failed') === 1);
  }

  // ── a busy worker is a clean refusal, one round trip, no retry ─────────────
  {
    const f = fixture();
    const now = Date.now();
    admitRemoteGateJob({ root: f.config.root, trust: f.config.trust, now, requestBytes: Buffer.from(JSON.stringify({ version: 1, id: '7'.repeat(32),
      createdAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 3600_000).toISOString(), commit: 'b'.repeat(40), tree: 'c'.repeat(40),
      base: 'd'.repeat(40), baseRef: 'refs/remotes/origin/main', refsSha256: 'e'.repeat(64), bundleSha256: 'f'.repeat(64), ...f.config.trust })) });
    let connections = 0; const base = connector(f);
    const sent = [];
    const out = await runRemoteGate({ ...local(f), connect: () => { connections++; return base(); }, job: JOB, detach: true,
      log: (m) => sent.push(m), onRequest: () => sent.push('request') });
    check('busy: a busy worker is a fallback "worker busy", not detached', out.verdict === 'fallback' && out.reason === 'worker busy', JSON.stringify(out));
    check('busy: one connection, nothing uploaded, no retry loop', connections === 1 && sent.length === 0, `${connections} connections, ${JSON.stringify(sent)}`);
    check('busy: nothing new was admitted', f.jobs().length === 1);
    check('busy: a fallback exits 3 like unknown (the caller skips this tick)', stateExit('fallback') === 3);
  }

  // ── a lost connection or an unreadable result is unknown, never success ────
  {
    const f = fixture();
    const requestBytes = Buffer.from(JSON.stringify({ version: 1, id: '5'.repeat(32), createdAt: new Date().toISOString(), commit: f.commit }));
    // What ssh does when the connection drops: exit 255 with a message, and no reply.
    const lost = () => {
      const child = spawn(process.execPath, ['-e', "process.stderr.write('Connection closed by remote host'); process.exit(255)"], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = ''; child.stderr.setEncoding('utf8'); child.stderr.on('data', (d) => { stderr += d; });
      const exit = new Promise((resolve) => child.once('close', (code) => resolve(code)));
      return { stdin: child.stdin, stdout: child.stdout, exit, authenticatedHostKey: exit.then(() => null), stderr: () => stderr };
    };
    const r = await readDetached({ connect: lost, requestBytes, spoolRoot: mkdtempSync(join(f.dir, 'work-')), repo: f.repo, home: f.dir, trust: f.trust, gate: GATE, job: JOB });
    check('lost connection: unknown, never passed', r.state === 'unknown' && r.state !== 'passed', JSON.stringify(r));
    check('lost connection: not final (a later read may still settle it)', r.final === false);
    check('lost connection: the reason says why', /unreachable/.test(r.reason ?? ''), r.reason);
    check('lost connection: unknown exits 3, never 0', stateExit(r.state) === 3);
    const id = '5'.repeat(32);
    const s = await detachedState({ dir: f.results, id, read: () => readDetached({ connect: lost, requestBytes, spoolRoot: mkdtempSync(join(f.dir, 'work-')), repo: f.repo, home: f.dir, trust: f.trust, gate: GATE, job: JOB }) });
    check('lost connection: nothing is written as a result', s.state === 'unknown' && readDetachedResult(f.results, id) === null);
    const gaveUp = await waitDetached({ dir: f.results, id, read: () => ({ id, state: 'unknown', final: false, reason: 'worker unreachable' }), pollMs: 5, maxUnreachable: 3 });
    check('lost connection: the waiter gives up after a bounded number of reads, writing nothing', gaveUp.state === 'unknown' && readDetachedResult(f.results, id) === null);
    const thrown = await detachedState({ dir: f.results, id, read: () => { throw new Error('socket hang up'); } });
    check('lost connection: a read that throws is unknown', thrown.state === 'unknown');
    // Unreadable results on disk.
    writeFileSync(join(f.results, `${id}.result.json`), '{"version":1,"id":"' + id + '","state":"pas');
    check('unreadable result: a torn result file is unknown', readDetachedResult(f.results, id)?.state === 'unknown');
    writeFileSync(join(f.results, `${id}.result.json`), JSON.stringify({ version: 1, id, state: 'green', final: true }));
    check('unreadable result: a state outside the five is unknown', readDetachedResult(f.results, id)?.state === 'unknown');
    writeFileSync(join(f.results, `${id}.result.json`), JSON.stringify({ version: 1, id: '6'.repeat(32), state: 'passed', final: true }));
    check('unreadable result: a result for another id is unknown', readDetachedResult(f.results, id)?.state === 'unknown');
    check('unreadable result: a non-final state is never written', writeDetachedResult(f.results, { id, state: 'unknown', final: false }) === false);
  }

  // ── a completed job whose evidence this machine refuses is unknown ─────────
  {
    const f = fixture({ slowMs: 0 });
    let requestBytes;
    await runRemoteGate({ ...local(f), job: { name: 'tests', files: ['test/quick.test.js'] }, detach: true, onRequest: (b) => { requestBytes = b; } });
    const done = await until(async () => { const r = await reader(f, requestBytes, { job: { name: 'tests', files: ['test/quick.test.js'] }, trust: { ...f.trust, hostKey: 'SHA256:' + 'B'.repeat(43) } })(); return r.final ? r : null; });
    check('refused evidence: a completed job whose result fails the local check is unknown, final', done?.state === 'unknown' && done.final === true && /refused/.test(done.reason ?? ''), JSON.stringify(done));
  }
} finally {
  for (const d of cleanup) { try { rmSync(d, { recursive: true, force: true }); } catch { /* a waiter may still be writing */ } }
}

console.log(`\n== remote-detach tests: ${pass} passed${fail ? `, ${fail} FAILED` : ''} ==`);
process.exit(fail ? 1 : 0);
