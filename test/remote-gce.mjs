import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadProvider } from '../src/remote-config.mjs';
import { payloadSha256 } from '../src/remote/payload.mjs';
import { normalizeGateSpec } from '../src/remote/result.mjs';
import { createProvider, DEFAULT_DISABLED_KEY, gceOptions, instanceDecision } from '../src/remote/providers/gce.mjs';
import { runRemoteGateOnHost } from '../src/remote/static.mjs';

// The gce provider against a FAKE gcloud (a recording node script on PATH or named
// in providerOptions.gcloud). No call reaches Google. What must hold:
//   - the disabled flag is a fallback in every state, and nothing is started or reached;
//   - a TERMINATED instance is started, a transient one waited for, within the bound;
//   - reach hands back ONLY 127.0.0.1 and a relay whose connections go through
//     `gcloud compute start-iap-tunnel <instance> 22 --listen-on-stdin`, never an
//     address from the instance description;
//   - provision-gce changes nothing without --yes, and never starts a flagged VM.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'src', 'cli.mjs');

function edKey(fill) {
  const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill)]);
  return `ssh-ed25519 ${blob.toString('base64')}`;
}
function privateTmp(prefix) { const d = mkdtempSync(join(tmpdir(), prefix)); chmodSync(d, 0o700); return d; }

const FAKE_GCLOUD = `#!${process.execPath}
// A fake gcloud: instance state in $STATE (JSON), every call appended to $CALLS.
const fs = require('node:fs'); const net = require('node:net');
const dir = __dirname; const stateFile = dir + '/state.json'; const callsFile = dir + '/calls';
const argv = process.argv.slice(2);
fs.appendFileSync(callsFile, JSON.stringify(argv) + '\\n');
const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(st));
const out = (v) => { fs.writeFileSync(1, JSON.stringify(v)); process.exit(0); }; // sync: metadata is over a pipe's 64 KiB
const [g, r, verb] = argv;
if (g !== 'compute') { process.stderr.write('ERROR: unexpected'); process.exit(2); }
if (r === 'start-iap-tunnel') {
  if (st.tunnelPort) { const s = net.connect(st.tunnelPort, '127.0.0.1'); process.stdin.pipe(s); s.pipe(process.stdout); s.on('error', () => process.exit(1)); s.on('close', () => process.exit(0)); }
  else process.stdin.on('data', (d) => process.stdout.write('iap:' + d)).on('end', () => process.exit(0));
  return;
}
if (r !== 'instances') { process.stderr.write('ERROR: unexpected'); process.exit(2); }
if (verb === 'describe') {
  if (st.failDescribe) { process.stderr.write('ERROR: (gcloud.compute.instances.describe) permission denied'); process.exit(1); }
  out({ name: argv[3], status: st.status, metadata: { fingerprint: 'fp', items: st.items ?? [] },
    networkInterfaces: [{ networkIP: '10.88.0.2', accessConfigs: [{ natIP: '203.0.113.5' }] }] });
}
if (verb === 'start') {
  if (st.failStart) { process.stderr.write('ERROR: ZONE_RESOURCE_POOL_EXHAUSTED'); process.exit(1); }
  st.status = st.afterStart ?? 'RUNNING';
  if (st.flagOnStart) st.items = [...(st.items ?? []), { key: st.flagOnStart, value: 'budget' }];
  save(); out([]);
}
if (verb === 'stop') { st.status = 'TERMINATED'; save(); out([]); }
if (verb === 'add-metadata') {
  const spec = argv.find((a) => a.startsWith('--metadata-from-file=')).slice('--metadata-from-file='.length);
  const items = new Map((st.items ?? []).map((i) => [i.key, i.value]));
  for (const pair of spec.split(',')) { const k = pair.slice(0, pair.indexOf('=')); items.set(k, fs.readFileSync(pair.slice(k.length + 1), 'utf8')); }
  st.items = [...items].map(([key, value]) => ({ key, value })); save(); out([]);
}
if (verb === 'get-guest-attributes') out(st.guest ?? []);
process.stderr.write('ERROR: unexpected verb ' + verb); process.exit(2);
`;

function fakeGcloud(state) {
  const dir = privateTmp('tg-gce-');
  const bin = join(dir, 'gcloud');
  writeFileSync(bin, FAKE_GCLOUD); chmodSync(bin, 0o755);
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  return {
    dir, bin,
    calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    verbs: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((a) => a[1] === 'instances' ? a[2] : a[1]) : []),
    state: () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')),
    set: (s) => writeFileSync(join(dir, 'state.json'), JSON.stringify(s)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
const OPTS = { project: 'example-proj', zone: 'us-central1-b', instance: 'gate-vm' };
const baseConfig = (dir) => ({ runnerId: 'tracegate-remote-test', policySha256: 'a'.repeat(64), publicHostKey: edKey(7), identityFile: join(dir, 'id_missing') });
const ctxFor = (ms) => { const t0 = performance.now(); return { config: {}, log: () => {}, left: () => ms - (performance.now() - t0) }; };

test('options: project, zone and instance are checked; only IAP reach exists', () => {
  const o = gceOptions(OPTS);
  assert.deepEqual([o.iap, o.disabledKey, o.startBoundMs, o.gcloud], [true, DEFAULT_DISABLED_KEY, 180_000, 'gcloud']);
  assert.throws(() => gceOptions({ ...OPTS, iap: false }), /only IAP reach/);
  for (const bad of [{ instance: '--format=x' }, { instance: 'Gate' }, { project: '-x' }, { zone: 'us-central1' }, { disabledKey: 'a b' },
    { startBoundMs: 3_600_000 }, { gcloud: '--x' }, { other: 1 }]) {
    assert.throws(() => gceOptions({ ...OPTS, ...bad }), /gce provider/, JSON.stringify(bad));
  }
});

test('decision: the disabled flag wins in every state; running is ready; stopped starts; transitions wait', () => {
  const vm = (status, items = []) => ({ status, metadata: { items } });
  for (const status of ['RUNNING', 'TERMINATED', 'STAGING']) {
    const d = instanceDecision(vm(status, [{ key: DEFAULT_DISABLED_KEY, value: 'budget' }]));
    assert.match(d.fallback, /disabled \(tracegate-remote-disabled=budget\)/);
    assert.equal(d.action, undefined, `${status}: never started or used`);
  }
  assert.match(instanceDecision(vm('RUNNING', [{ key: 'my-flag', value: '' }]), 'my-flag').fallback, /disabled/, 'presence counts, even empty');
  assert.deepEqual(instanceDecision(vm('RUNNING')), { action: 'ready' });
  assert.deepEqual(instanceDecision(vm('TERMINATED')), { action: 'start' });
  for (const s of ['PROVISIONING', 'STAGING', 'STOPPING', 'SUSPENDING']) assert.deepEqual(instanceDecision(vm(s)), { action: 'wait' });
  assert.match(instanceDecision(vm('SUSPENDED')).fallback, /suspended/);
  assert.match(instanceDecision(null).fallback, /unreadable/);
});

test('disabled flag: fallback without start or tunnel, whether RUNNING or TERMINATED', async () => {
  const dir = privateTmp('tg-gce-run-');
  try {
    for (const status of ['RUNNING', 'TERMINATED']) {
      const g = fakeGcloud({ status, items: [{ key: DEFAULT_DISABLED_KEY, value: 'budget 200/200' }] });
      try {
        const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: createProvider({ ...OPTS, gcloud: g.bin }), workRoot: dir });
        assert.equal(out.verdict, 'fallback');
        assert.equal(out.reason, 'remote gate disabled (tracegate-remote-disabled=budget 200/200)');
        assert.equal(out.provider, 'gce');
        assert.deepEqual(g.verbs(), ['describe'], `${status}: only the description was read`);
        assert.deepEqual(g.calls()[0], ['compute', 'instances', 'describe', 'gate-vm', '--project=example-proj', '--zone=us-central1-b', '--format=json']);
      } finally { g.cleanup(); }
    }
    const g = fakeGcloud({ status: 'RUNNING', items: [{ key: 'ops-hold', value: 'maintenance' }] });
    try {
      const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: createProvider({ ...OPTS, gcloud: g.bin, disabledKey: 'ops-hold' }), workRoot: dir });
      assert.equal(out.reason, 'remote gate disabled (ops-hold=maintenance)');
    } finally { g.cleanup(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a stopped instance is started; reach is 127.0.0.1 through an IAP relay, never the instance address', async () => {
  const g = fakeGcloud({ status: 'TERMINATED', afterStart: 'STAGING' });
  try {
    const p = createProvider({ ...OPTS, gcloud: g.bin, pollMs: 50 }, { user: 'ci' });
    const ctx = ctxFor(5000);
    assert.equal(await p.disabled(ctx), null);
    // STAGING → the provider waits; the fake moves it on when we say so.
    const starting = p.start(ctx);
    await delay(200);
    writeFileSync(join(g.dir, 'state.json'), JSON.stringify({ ...g.state(), status: 'RUNNING' }));
    await starting;
    const starts = g.calls().filter((a) => a[2] === 'start');
    assert.deepEqual(starts, [['compute', 'instances', 'start', 'gate-vm', '--project=example-proj', '--zone=us-central1-b', '--async', '--format=json']], 'started once');

    const at = await p.reach(ctx);
    try {
      assert.equal(at.host, '127.0.0.1');
      assert.equal(at.user, 'ci');
      assert.notEqual(at.port, 22);
      // A connection to the relay goes through gcloud's IAP tunnel (the fake prefixes "iap:").
      const echoed = await new Promise((resolve, reject) => {
        const s = connect(at.port, '127.0.0.1'); let got = '';
        s.on('data', (d) => { got += d; if (got.includes('hello')) { s.end(); resolve(got); } }).on('error', reject);
        s.write('hello');
      });
      assert.equal(echoed, 'iap:hello');
      const tunnel = g.calls().find((a) => a[1] === 'start-iap-tunnel');
      assert.deepEqual(tunnel, ['compute', 'start-iap-tunnel', 'gate-vm', '22', '--listen-on-stdin', '--verbosity=error', '--project=example-proj', '--zone=us-central1-b']);
    } finally { at.close(); }
    for (const a of ['10.88.0.2', '203.0.113.5']) assert.notEqual(at.host, a);
  } finally { g.cleanup(); }
});

test('start is bounded: an instance that never comes up, a stockout, or a flag set mid-start is a fallback', async () => {
  const dir = privateTmp('tg-gce-run-');
  try {
    let g = fakeGcloud({ status: 'TERMINATED', afterStart: 'TERMINATED' });
    try {
      const t0 = performance.now();
      const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: createProvider({ ...OPTS, gcloud: g.bin, startBoundMs: 1500, pollMs: 100 }), workRoot: dir });
      assert.equal(out.verdict, 'fallback');
      assert.equal(out.reason, 'remote gate host would not start: gate-vm did not start in time');
      assert(performance.now() - t0 < 4000);
      assert.equal(g.verbs().filter((v) => v === 'start').length, 1, 'one start request, not one per poll');
      assert(!g.verbs().includes('start-iap-tunnel'));
    } finally { g.cleanup(); }

    g = fakeGcloud({ status: 'TERMINATED', failStart: true });
    try {
      const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: createProvider({ ...OPTS, gcloud: g.bin }), workRoot: dir });
      assert.match(out.reason, /^remote gate host would not start: gcloud compute instances start failed: ERROR: ZONE_RESOURCE_POOL_EXHAUSTED/);
    } finally { g.cleanup(); }

    g = fakeGcloud({ status: 'TERMINATED', afterStart: 'STAGING', flagOnStart: DEFAULT_DISABLED_KEY });
    try {
      const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: createProvider({ ...OPTS, gcloud: g.bin, pollMs: 50 }), workRoot: dir });
      assert.match(out.reason, /would not start: remote gate disabled \(tracegate-remote-disabled=budget\)/);
      assert(!g.verbs().includes('start-iap-tunnel'));
    } finally { g.cleanup(); }

    g = fakeGcloud({ status: 'SUSPENDED' });
    try {
      const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: createProvider({ ...OPTS, gcloud: g.bin }), workRoot: dir });
      assert.equal(out.reason, 'remote gate host would not start: remote gate VM suspended');
    } finally { g.cleanup(); }

    g = fakeGcloud({ status: 'RUNNING', failDescribe: true });
    try {
      const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: createProvider({ ...OPTS, gcloud: g.bin }), workRoot: dir });
      assert.match(out.reason, /^remote gate host unreadable: gcloud compute instances describe failed: ERROR: .*permission denied/);
    } finally { g.cleanup(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The bound covers a describe and the tunnel, both Node processes here. At 2.5 s a busy
// machine reached it before the tunnel process had started, and no tunnel was recorded.
test('through the relay, a host that never speaks SSH is a bounded fallback, and the tunnels are closed', async () => {
  const dir = privateTmp('tg-gce-run-');
  const sockets = new Set();
  const silent = createServer((s) => { sockets.add(s); s.resume(); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  const g = fakeGcloud({ status: 'RUNNING', tunnelPort: silent.address().port });
  try {
    const t0 = performance.now();
    const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: createProvider({ ...OPTS, gcloud: g.bin, startBoundMs: 8000 }), workRoot: dir });
    assert.equal(out.verdict, 'fallback');
    assert.match(out.reason, /did not answer SSH in time \(127\.0\.0\.1:\d+\)/);
    assert(performance.now() - t0 < 11_500, 'the bound holds');
    assert(g.verbs().includes('start-iap-tunnel'), 'ssh reached the relay, and the relay opened a tunnel');
    for (let i = 0; i < 60 && sockets.size; i++) await delay(50);
    assert.equal(sockets.size, 0, 'the tunnel processes were ended with the relay');
  } finally { for (const s of sockets) s.destroy(); silent.close(); g.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test('loadProvider: "gce" is built in; a bad option fails the load', async () => {
  const p = await loadProvider({ provider: 'gce', providerOptions: OPTS, root: ROOT, user: null });
  assert.equal(p.name, 'gce');
  assert.equal(p.boundMs, 180_000);
  assert.deepEqual(p.planned(), { host: '127.0.0.1', port: 22, user: 'ci' });
  await assert.rejects(loadProvider({ provider: 'gce', providerOptions: { ...OPTS, iap: false }, root: ROOT }), /only IAP reach/);
});

// ---- the CLI ------------------------------------------------------------------
function cliRepo() {
  const dir = privateTmp('tg-gce-cli-');
  const repo = join(dir, 'repo');
  const env = { PATH: '/usr/bin:/bin', HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' };
  execFileSync('/usr/bin/git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'f'), 'x\n');
  execFileSync('/usr/bin/git', ['add', 'f'], { cwd: repo, env });
  execFileSync('/usr/bin/git', ['commit', '-qm', 'c'], { cwd: repo, env });
  const head = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'id.pub'), `${edKey(9)} tracegate-remote\n`);
  return { dir, repo, head };
}
const cli = (f, args, remote) => {
  writeFileSync(join(f.repo, 'tracegate.config.json'), JSON.stringify({ remote }));
  const r = spawnSync(process.execPath, [CLI, 'remote', ...args], { cwd: f.repo, encoding: 'utf8', timeout: 60_000,
    env: { PATH: '/usr/bin:/bin', HOME: f.dir, TRACEGATE_REMOTE_CACHE: join(f.dir, 'cache') } });
  return r;
};

test('CLI run with provider gce: a flagged VM is exit 3 (fallback), with one describe and nothing else', () => {
  const f = cliRepo(); const g = fakeGcloud({ status: 'TERMINATED', items: [{ key: DEFAULT_DISABLED_KEY, value: 'budget' }] });
  try {
    const remote = { ...baseConfig(f.dir), policySha256: payloadSha256(), provider: 'gce', providerOptions: { ...OPTS, gcloud: g.bin }, gate: 'npm test' };
    const r = cli(f, ['run', '--repo', f.repo, '--base', f.head], remote);
    assert.equal(r.status, 3, r.stderr);
    assert.equal(JSON.parse(r.stdout).reason, 'remote gate disabled (tracegate-remote-disabled=budget)');
    assert.deepEqual(g.verbs(), ['describe']);
  } finally { g.cleanup(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('provision-gce: prints the change and writes nothing without --yes; --yes writes, restarts and reads the host key', () => {
  const f = cliRepo(); const g = fakeGcloud({ status: 'RUNNING', items: [{ key: 'keep-me', value: 'v' }],
    guest: [{ namespace: 'tracegate-remote', key: 'host-key', value: edKey(5) }] });
  try {
    const remote = { runnerId: 'gce-gate', identityFile: join(f.dir, 'id'), provider: 'gce', install: ['npm ci'], gate: 'npm test',
      providerOptions: { ...OPTS, gcloud: g.bin, provision: { nodeVersion: '22.13.1', nodeSha256: 'b'.repeat(64), retire: ['old-idle.timer'], idleMin: 20 } } };
    let r = cli(f, ['provision-gce'], remote);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /instance gate-vm \(project example-proj, zone us-central1-b\): RUNNING/);
    assert.match(r.stdout, /add {5}tracegate-remote-payload-b64 = sha256:/);
    assert.match(r.stdout, /add {5}tracegate-remote-retire = "old-idle.timer"/);
    assert.match(r.stdout, /then: stop the instance and start it/);
    assert.match(r.stdout, /nothing changed: \d+ metadata key\(s\) to write, then stop\+start\. Run again with --yes/);
    assert.deepEqual(g.verbs(), ['describe'], 'a dry run only reads');

    r = cli(f, ['provision-gce', '--wait-min', '1', '--poll-ms', '10', '--yes'], remote);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(g.verbs(), ['describe', 'describe', 'add-metadata', 'stop', 'start', 'get-guest-attributes']);
    const md = Object.fromEntries(g.state().items.map((i) => [i.key, i.value]));
    assert.equal(md['keep-me'], 'v', 'other metadata is kept');
    assert.equal(md['startup-script'], readFileSync(join(ROOT, 'src/remote/providers/gce-startup.sh'), 'utf8'));
    assert.equal(md['enable-guest-attributes'], 'TRUE');
    const tgz = Buffer.from(md['tracegate-remote-payload-b64'], 'base64');
    assert.equal(md['tracegate-remote-payload-sha'], createHash('sha256').update(tgz).digest('hex'));
    assert.equal(md['tracegate-remote-policy-sha'], payloadSha256());
    const lib = Buffer.from(md['tracegate-remote-provision-b64'], 'base64');
    assert.deepEqual(lib, readFileSync(join(ROOT, 'src/remote-provision.sh')));
    assert.equal(md['tracegate-remote-provision-sha'], createHash('sha256').update(lib).digest('hex'));
    assert.deepEqual(JSON.parse(md['tracegate-remote-gate-spec']), normalizeGateSpec({ install: ['npm ci'], command: 'npm test' }));
    assert.equal(md['tracegate-remote-client-key'], `${edKey(9)} tracegate-remote`);
    assert.equal(md['tracegate-remote-runner-id'], 'gce-gate');
    assert.deepEqual([md['tracegate-remote-node-version'], md['tracegate-remote-idle-min'], md['tracegate-remote-retire']], ['22.13.1', '20', 'old-idle.timer']);
    assert.match(r.stdout, new RegExp(`"publicHostKey": "${edKey(5).replace(/[+/]/g, (c) => `\\${c}`)}"`));
    assert.match(r.stdout, new RegExp(`"policySha256":  "${payloadSha256()}"`));
  } finally { g.cleanup(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('provision-gce never starts a flagged VM and never clears the flag; a non-gce config is refused', () => {
  const f = cliRepo(); const g = fakeGcloud({ status: 'TERMINATED', items: [{ key: DEFAULT_DISABLED_KEY, value: 'budget' }] });
  try {
    const remote = { runnerId: 'gce-gate', identityFile: join(f.dir, 'id'), provider: 'gce', gate: 'npm test', providerOptions: { ...OPTS, gcloud: g.bin } };
    const r = cli(f, ['provision-gce', '--yes'], remote);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /the disabled flag tracegate-remote-disabled is set \("budget"\): the instance is NOT started/);
    assert.deepEqual(g.verbs(), ['describe', 'add-metadata']);
    assert(g.state().items.some((i) => i.key === DEFAULT_DISABLED_KEY), 'the flag stays');
    assert.equal(g.state().status, 'TERMINATED');

    const s = cli(f, ['provision-gce', '--yes'], { ...remote, provider: undefined, host: 'ci@gate.example.test' });
    assert.notEqual(s.status, 0);
    assert.match(s.stderr, /"provider" is not "gce"/);
  } finally { g.cleanup(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('provision-gce: this machine\'s key joins the keys already there; --client-key is exactly that file, and names what it removes', () => {
  const f = cliRepo(); const other = `${edKey(3)} other-mac`;
  const g = fakeGcloud({ status: 'TERMINATED', items: [{ key: 'tracegate-remote-client-key', value: other }] });
  try {
    const remote = { runnerId: 'gce-gate', identityFile: join(f.dir, 'id'), provider: 'gce', gate: 'npm test', providerOptions: { ...OPTS, gcloud: g.bin } };
    const keys = () => g.state().items.find((i) => i.key === 'tracegate-remote-client-key').value;
    let r = cli(f, ['provision-gce', '--wait-min', '0', '--yes'], remote);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(keys(), `${other}\n${edKey(9)} tracegate-remote`);
    assert.match(r.stdout, /client keys \(2\): other-mac, tracegate-remote/);
    assert.doesNotMatch(r.stdout, /REMOVES/);
    r = cli(f, ['provision-gce', '--wait-min', '0', '--yes'], remote);
    assert.equal(keys(), `${other}\n${edKey(9)} tracegate-remote`, 'a second run adds nothing');
    r = cli(f, ['provision-gce', '--wait-min', '0', '--yes', '--client-key', join(f.dir, 'id.pub')], remote);
    assert.equal(keys(), `${edKey(9)} tracegate-remote`);
    assert.match(r.stdout, /REMOVES 1 client key\(s\): other-mac/);
    writeFileSync(join(f.dir, 'bad.pub'), `${edKey(9)} a\nssh-rsa AAAA b\n`);
    r = cli(f, ['provision-gce', '--yes', '--client-key', join(f.dir, 'bad.pub')], remote);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /one per line/);
    assert.equal(keys(), `${edKey(9)} tracegate-remote`, 'a refused file writes nothing');
    const s = g.state(); s.items.find((i) => i.key === 'tracegate-remote-client-key').value = 'not a key'; g.set(s);
    {
      r = cli(f, ['provision-gce', '--wait-min', '0', '--yes'], remote);
      assert.notEqual(r.status, 0); assert.match(r.stderr, /--client-key <file>/); assert.equal(keys(), 'not a key');
      r = cli(f, ['provision-gce', '--wait-min', '0', '--yes', '--client-key', join(f.dir, 'id.pub')], remote);
      assert.equal(r.status, 0, r.stderr); assert.equal(keys(), `${edKey(9)} tracegate-remote`, 'the exact list repairs a value that does not parse');
    }
  } finally { g.cleanup(); rmSync(f.dir, { recursive: true, force: true }); }
});
