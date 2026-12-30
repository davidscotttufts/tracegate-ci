import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseStaticHost, reachBoundMs, runRemoteGateOnHost, STATIC_REACH_MS, staticProvider } from '../src/remote/static.mjs';

// The static host: a fixed worker reached over plain SSH with no cloud call, an
// unreachable host is a bounded FALLBACK, a host key that is not the pinned one is
// refused at once, and a provider plugin's disabled/start/reach hooks are honoured.
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.mjs');
// Host literals are built, not written as user@host, so the leak check does not read them as emails.
const LOOP = '127.0.0.1';
const TEST_NET = '192.0.2.1'; // RFC 5737: never routed
const onStatic = ({ hostSpec, ...rest }) => runRemoteGateOnHost({ ...rest, provider: staticProvider(hostSpec) });

function edKey(fill) {
  const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill)]);
  return `ssh-ed25519 ${blob.toString('base64')}`;
}
function privateTmp(prefix) { const d = mkdtempSync(join(tmpdir(), prefix)); chmodSync(d, 0o700); return d; }
const baseConfig = dir => ({ runnerId: 'tracegate-remote-test', policySha256: 'a'.repeat(64), publicHostKey: edKey(7),
  identityFile: join(dir, 'id_missing') });
async function freePort() {
  const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const { port } = s.address(); await new Promise(r => s.close(r)); return port;
}

test('host spec: user@host[:port]; the reach bound can only go down', () => {
  assert.deepEqual(parseStaticHost('ci@gatepc.example.test'), { user: 'ci', host: 'gatepc.example.test', port: 22 });
  assert.deepEqual(parseStaticHost(`ci@${'100.101.102.103'}:2222`), { user: 'ci', host: '100.101.102.103', port: 2222 });
  for (const bad of ['gatepc', 'ci@', 'ci@host:0', 'ci@host:70000', 'ci@-oProxyCommand=x', 'ci@host;id', 'Root@host']) {
    assert.throws(() => parseStaticHost(bad), /static host/, bad);
  }
  assert.equal(reachBoundMs({}), STATIC_REACH_MS);
  assert.equal(reachBoundMs({ TRACEGATE_REMOTE_REACH_MS: '1500' }), 1500);
  assert.equal(reachBoundMs({ TRACEGATE_REMOTE_REACH_MS: '600000' }), STATIC_REACH_MS, 'the bound can never be raised past 30 s');
});

test('a root account or a malformed host key is a fallback, never an attempt', async () => {
  const dir = privateTmp('tg-static-');
  try {
    let out = await onStatic({ config: baseConfig(dir), hostSpec: `root@${LOOP}:1`, reachMs: 500, workRoot: dir });
    assert.equal(out.verdict, 'fallback'); assert.match(out.reason, /remote config invalid/);
    out = await onStatic({ config: { ...baseConfig(dir), publicHostKey: 'ssh-rsa AAAA' }, hostSpec: `ci@${LOOP}:1`, reachMs: 500, workRoot: dir });
    assert.match(out.reason, /remote config invalid/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unreachable (refused port): fallback within the bound, naming the host', async () => {
  const dir = privateTmp('tg-static-'); const port = await freePort();
  try {
    const t0 = performance.now();
    const out = await onStatic({ config: baseConfig(dir), hostSpec: `ci@${LOOP}:${port}`, reachMs: 1500, workRoot: dir });
    const ms = performance.now() - t0;
    assert.equal(out.verdict, 'fallback');
    assert.match(out.reason, new RegExp(`host unreachable \\(127\\.0\\.0\\.1:${port}: ECONNREFUSED\\)`));
    assert.equal(out.runner, 'tracegate-remote-test');
    assert(ms >= 1400 && ms < 3500, `bounded by reachMs, took ${Math.round(ms)} ms`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a host that accepts TCP and never speaks SSH: fallback at the bound, ssh killed, no stall', async () => {
  const dir = privateTmp('tg-static-');
  const sockets = new Set();
  const silent = createServer(s => { sockets.add(s); s.resume(); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); });
  await new Promise(r => silent.listen(0, '127.0.0.1', r));
  try {
    const t0 = performance.now();
    // ssh's own ConnectTimeout is 60 s and its keepalive 45 s: only our deadline keeps this at 2 s.
    const out = await onStatic({ config: baseConfig(dir), hostSpec: `ci@${LOOP}:${silent.address().port}`, reachMs: 2000, workRoot: dir });
    const ms = performance.now() - t0;
    assert.equal(out.verdict, 'fallback');
    assert.match(out.reason, /did not answer SSH in time/);
    assert(ms < 3500, `bounded by reachMs, took ${Math.round(ms)} ms`);
    // The killed ssh closes its socket promptly: nothing lingers past the outcome.
    for (let i = 0; i < 40 && sockets.size; i++) await delay(50);
    assert.equal(sockets.size, 0, 'the probe ssh was killed, not left connected');
  } finally { for (const s of sockets) s.destroy(); silent.close(); rmSync(dir, { recursive: true, force: true }); }
});

// A real (unprivileged) sshd with host key A. Pinning key B must be refused at once;
// pinning A with an identity it does not accept must NOT read as a mismatch.
const SSHD = '/usr/sbin/sshd';
test('known_hosts pin: a different host key is refused at once; the right key is not', { skip: !existsSync(SSHD) && 'no /usr/sbin/sshd' }, async t => {
  const dir = privateTmp('tg-static-sshd-');
  const port = await freePort();
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'hostkey')]);
  const realKey = readFileSync(join(dir, 'hostkey.pub'), 'utf8').trim().split(' ').slice(0, 2).join(' ');
  writeFileSync(join(dir, 'sshd_config'), [`HostKey ${join(dir, 'hostkey')}`, `PidFile ${join(dir, 'sshd.pid')}`, 'ListenAddress 127.0.0.1',
    'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'AuthorizedKeysFile /dev/null', 'StrictModes no', ''].join('\n'));
  const sshd = spawn(SSHD, ['-D', '-e', '-f', join(dir, 'sshd_config'), '-p', String(port)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let sshdErr = ''; sshd.stderr.on('data', d => { sshdErr += d; });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up && sshd.exitCode === null; i++) {
      up = await new Promise(r => { const c = connect({ host: '127.0.0.1', port }); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });
      if (!up) await delay(100);
    }
    if (!up) { t.skip(`an unprivileged sshd would not start here: ${sshdErr.trim().split('\n').pop()}`); return; }
    assert.notEqual(realKey, edKey(7));

    let t0 = performance.now();
    const wrong = await onStatic({ config: baseConfig(dir), hostSpec: `ci@${LOOP}:${port}`, reachMs: 10_000, workRoot: dir });
    assert.equal(wrong.verdict, 'fallback');
    assert.equal(wrong.reason, 'remote gate host key mismatch');
    assert(performance.now() - t0 < 8000, 'refused at once, not after the reach bound');

    t0 = performance.now();
    const right = await onStatic({ config: { ...baseConfig(dir), publicHostKey: realKey }, hostSpec: `ci@${LOOP}:${port}`, reachMs: 2500, workRoot: dir });
    assert.equal(right.verdict, 'fallback');
    assert.match(right.reason, /did not answer SSH in time/, 'the pinned key authenticated the host; only our identity was refused');
    assert(performance.now() - t0 < 5000);
  } finally { sshd.kill('SIGTERM'); rmSync(dir, { recursive: true, force: true }); }
});

test('a provider plugin: disabled falls back without start or reach; reach hands over a literal host', async () => {
  const dir = privateTmp('tg-static-'); const port = await freePort();
  try {
    const calls = [];
    const off = { name: 'fake', disabled: () => { calls.push('disabled'); return 'budget stop'; },
      start: () => calls.push('start'), reach: () => { calls.push('reach'); return { host: '127.0.0.1', port, user: 'ci' }; } };
    let out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: off, reachMs: 1000, workRoot: dir });
    assert.deepEqual([out.verdict, out.reason, out.provider], ['fallback', 'remote gate disabled (budget stop)', 'fake']);
    assert.deepEqual(calls, ['disabled'], 'nothing is started or reached when the provider says disabled');

    const closed = [];
    const on = { name: 'fake', boundMs: 1200, start: () => calls.push('start2'),
      reach: () => ({ host: '127.0.0.1', port, user: 'ci', close: () => closed.push(true) }) };
    out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: on, workRoot: dir });
    assert.equal(out.verdict, 'fallback');
    assert.match(out.reason, /did not answer SSH in time \(127\.0\.0\.1:/, 'nothing listens: the SSH probe runs out its bound');
    assert.deepEqual(closed, [true], 'the relay the provider opened is closed');

    out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: { reach: () => ({ host: 'evil;id', port: 22, user: 'ci' }) }, workRoot: dir });
    assert.match(out.reason, /remote host invalid/, 'a provider cannot hand over a non-literal host');
    out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: { reach: () => ({ host: '127.0.0.1', port: 22, user: 'root' }) }, workRoot: dir });
    assert.match(out.reason, /remote host invalid/, 'nor the root account');
    out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: { start: () => { throw new Error('zone stockout'); }, reach: () => null }, workRoot: dir });
    assert.equal(out.reason, 'remote gate host would not start: zone stockout');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// `tracegate remote run` end to end, with a recording fake gcloud on PATH.
function cliFixture() {
  const dir = privateTmp('tg-static-cli-');
  const repo = join(dir, 'repo');
  const git = (...a) => execFileSync('/usr/bin/git', a, { cwd: repo, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: dir,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' } }).trim();
  execFileSync('/usr/bin/git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'f'), 'x\n'); git('add', 'f'); git('commit', '-qm', 'c');
  const bin = join(dir, 'bin'); execFileSync('/bin/mkdir', ['-m', '700', bin]);
  const calls = join(dir, 'cloud-calls');
  for (const name of ['gcloud', 'aws', 'az']) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(calls)}\n`); chmodSync(join(bin, name), 0o755);
  }
  return { dir, repo, head: git('rev-parse', 'HEAD'), bin, calls };
}
function runCli(f, remote, env = {}) {
  writeFileSync(join(f.repo, 'tracegate.config.json'), JSON.stringify({ remote }));
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [CLI, 'remote', 'run', '--repo', f.repo, '--base', f.head], {
    cwd: f.repo, encoding: 'utf8', timeout: 60_000,
    env: { PATH: `${f.bin}:/usr/bin:/bin`, HOME: f.dir, TRACEGATE_REMOTE_CACHE: join(f.dir, 'cache'), ...env } });
  return { status: r.status, out: JSON.parse(r.stdout || 'null'), ms: performance.now() - t0, stderr: r.stderr };
}
const pinnedPolicy = () => JSON.parse(execFileSync(process.execPath, [CLI, 'remote', 'payload', '--json'], { encoding: 'utf8' })).policySha256;

test('CLI, static host: no cloud command runs at all; unreachable is fallback (exit 3) within the bound', async () => {
  const f = cliFixture(); const port = await freePort();
  try {
    const remote = { ...baseConfig(f.dir), policySha256: pinnedPolicy(), host: `ci@${LOOP}:${port}`, gate: 'npm test' };
    const r = runCli(f, remote, { TRACEGATE_REMOTE_REACH_MS: '1500' });
    assert.equal(r.status, 3, r.stderr);
    assert.equal(r.out.verdict, 'fallback');
    assert.match(r.out.reason, /host unreachable/);
    assert.equal(existsSync(f.calls), false, `a cloud CLI was called: ${existsSync(f.calls) ? readFileSync(f.calls, 'utf8') : ''}`);
    assert(r.ms < 10_000, `took ${Math.round(r.ms)} ms`);
    // The host from the environment wins over the config file.
    const r2 = runCli(f, { ...remote, host: `ci@${TEST_NET}` }, { TRACEGATE_REMOTE_HOST: `ci@${LOOP}:${port}`, TRACEGATE_REMOTE_REACH_MS: '1000' });
    assert.equal(r2.status, 3, r2.stderr); assert.match(r2.out.reason, new RegExp(`127\\.0\\.0\\.1:${port}`));
    assert.equal(existsSync(f.calls), false);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('CLI: a controller whose payload is not the pinned policy never submits; no config is a fallback', () => {
  const f = cliFixture();
  try {
    const r = runCli(f, { ...baseConfig(f.dir), host: `ci@${LOOP}:1`, gate: 'npm test' });
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.out.reason, /is not the pinned policy aaaaaaaaaaaa/);
    const none = runCli(f, undefined);
    assert.equal(none.status, 3); assert.match(none.out.reason, /no remote config/);
    const off = runCli(f, { ...baseConfig(f.dir), host: `ci@${LOOP}:1`, gate: 'npm test' }, { TRACEGATE_REMOTE: 'off' });
    assert.equal(off.status, 3); assert.match(off.out.reason, /off/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
