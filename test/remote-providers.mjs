import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadProvider } from '../src/remote-config.mjs';
import { awsOptions, azureOptions, commandOptions, createAwsProvider, createAzureProvider, createCommandProvider } from '../src/remote/providers/command.mjs';
import { runRemoteGateOnHost } from '../src/remote/static.mjs';

// The command, aws and azure providers against FAKE CLIs on PATH (recording node
// scripts). No call reaches a cloud. What must hold, for each provider:
//   - a running host: reach hands back ONLY 127.0.0.1 and the relay's local port,
//     the relay forwards, and close kills the relay's whole process group;
//   - a stopped host is started once, then reached;
//   - a disabled host is a fallback with no start and no relay;
//   - a relay that never listens within the bound is a fallback, and is killed;
//   - a missing CLI or a failing one is a fallback, never a throw.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function edKey(fill) {
  const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill)]);
  return `ssh-ed25519 ${blob.toString('base64')}`;
}
/** Replace a fake's state.json atomically, as the fakes do: they poll it while a test edits it. */
function setState(dir, state) { const t = join(dir, 'state.json.test'); writeFileSync(t, JSON.stringify(state)); renameSync(t, join(dir, 'state.json')); }
function privateTmp(prefix) { const d = mkdtempSync(join(tmpdir(), prefix)); chmodSync(d, 0o700); return d; }

// Shared by every fake: state in state.json, each call appended to `calls`, and a
// relay() that listens on the given local port (or never does, or dies), records its
// pid and the pid of a grandchild in its process group.
const PRELUDE = `#!${process.execPath}
const fs = require('node:fs'); const net = require('node:net'); const { spawn } = require('node:child_process');
const dir = __dirname; const argv = process.argv.slice(2);
fs.appendFileSync(dir + '/calls', JSON.stringify([require('node:path').basename(__filename), ...argv]) + '\\n');
const st = JSON.parse(fs.readFileSync(dir + '/state.json', 'utf8'));
// Replace state.json in one step (write a temporary file, then rename): a fake polled every
// 50 ms must never read it half-written (CI, #80: "fakecloud status failed: Node.js v24").
const save = () => { const t = dir + '/state.json.' + process.pid; fs.writeFileSync(t, JSON.stringify(st)); fs.renameSync(t, dir + '/state.json'); };
const out = (v) => { process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0); };
const fail = (m) => { process.stderr.write(m + '\\n'); process.exit(1); };
const relay = (port) => {
  const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(dir + '/relay.pids', JSON.stringify([process.pid, kid.pid]));
  if (st.relay === 'dies') fail('relay: could not connect to the host');
  setInterval(() => {}, 1000);
  if (st.relay === 'silent') return;
  net.createServer((s) => s.on('data', (d) => s.write('relay:' + d)).on('error', () => {})).listen(Number(port), '127.0.0.1');
};
`;
const FAKE_AWS = `${PRELUDE}
const [svc, verb] = argv;
const arg = (k) => argv[argv.indexOf(k) + 1];
if (svc === 'ec2' && verb === 'describe-instances') {
  if (st.failDescribe) fail('An error occurred (UnauthorizedOperation) when calling the DescribeInstances operation');
  out({ Reservations: [{ Instances: [{ InstanceId: arg('--instance-ids'), State: { Name: st.state }, Tags: st.tags ?? [],
    PublicIpAddress: '203.0.113.5', PrivateIpAddress: '10.0.0.5' }] }] });
}
if (svc === 'ec2' && verb === 'start-instances') {
  if (st.failStart) fail('An error occurred (InsufficientInstanceCapacity)');
  st.state = st.afterStart ?? 'running'; save(); out({ StartingInstances: [] });
}
if (svc === 'ssm' && verb === 'start-session') return relay(/localPortNumber=(\\d+)/.exec(arg('--parameters'))[1]);
fail('unexpected aws call');
`;
const FAKE_AZ = `${PRELUDE}
const arg = (k) => argv[argv.indexOf(k) + 1];
const verb = argv.slice(0, 2).join(' ');
if (verb === 'vm get-instance-view') {
  if (st.failDescribe) fail('ERROR: (AuthorizationFailed) The client does not have authorization');
  out({ name: arg('--name'), tags: st.tags ?? {}, instanceView: { statuses: [{ code: 'ProvisioningState/succeeded' }, { code: 'PowerState/' + st.state }] } });
}
if (verb === 'vm start') { if (st.failStart) fail('ERROR: (AllocationFailed)'); st.state = st.afterStart ?? 'running'; save(); out(''); }
if (verb === 'network bastion' && argv[2] === 'tunnel') return relay(arg('--port'));
fail('unexpected az call');
`;
const FAKE_CMD = `${PRELUDE}
const [verb, port] = argv;
if (verb === 'status') { if (st.failDescribe) fail('status: permission denied'); out(st.state + '\\n'); }
if (verb === 'disabled') out(st.disabled ?? '');
if (verb === 'start') { if (st.failStart) fail('start: no capacity'); st.state = st.afterStart ?? 'running'; save(); out(''); }
if (verb === 'relay') return relay(port);
fail('unexpected call');
`;

/** A PATH dir holding the fake `aws`, `az` and `fakecloud`, with `state`. */
function fakeClouds(state) {
  const dir = privateTmp('tg-cloud-');
  for (const [name, body] of [['aws', FAKE_AWS], ['az', FAKE_AZ], ['fakecloud', FAKE_CMD]]) {
    writeFileSync(join(dir, name), body); chmodSync(join(dir, name), 0o755);
  }
  setState(dir, state);
  const savedPath = process.env.PATH;
  process.env.PATH = `${dir}:${savedPath}`;
  const lines = () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    dir,
    calls: lines,
    relayPids: () => (existsSync(join(dir, 'relay.pids')) ? JSON.parse(readFileSync(join(dir, 'relay.pids'), 'utf8')) : null),
    cleanup: () => {
      process.env.PATH = savedPath;
      const pids = existsSync(join(dir, 'relay.pids')) ? JSON.parse(readFileSync(join(dir, 'relay.pids'), 'utf8')) : [];
      for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function allDead(pids, ms = 5000) {
  for (const t0 = performance.now(); performance.now() - t0 < ms;) { if (!pids.some(alive)) return true; await delay(50); }
  return !pids.some(alive);
}
const ctxFor = (ms) => { const t0 = performance.now(); return { config: {}, log: () => {}, left: () => ms - (performance.now() - t0) }; };
const echo = (port) => new Promise((resolve, reject) => {
  const s = connect(port, '127.0.0.1'); let got = '';
  s.on('data', (d) => { got += d; if (got.includes('hello')) { s.end(); resolve(got); } }).on('error', reject);
  s.write('hello');
});
const baseConfig = (dir) => ({ runnerId: 'tracegate-remote-test', policySha256: 'a'.repeat(64), publicHostKey: edKey(7), identityFile: join(dir, 'id_missing') });

// Each provider under test, as the fake sees it: how to make it, its state words,
// how the disabled flag is set, and the exact relay argv expected for a port.
const AWS = { instanceId: 'i-0123456789abcdef0', region: 'us-east-1', profile: 'gate' };
const AZURE = { subscription: '00000000-0000-4000-8000-000000000000', resourceGroup: 'rg-gate', vm: 'gate-vm', bastion: 'gate-bastion' };
const CASES = [
  {
    name: 'command',
    make: (extra = {}) => createCommandProvider({ status: ['fakecloud', 'status'], start: ['fakecloud', 'start'], disabled: 'fakecloud disabled',
      relay: 'exec fakecloud relay {port}', pollMs: 50, ...extra }),
    running: 'running', stopped: 'stopped',
    disabledState: { disabled: 'budget 200/200' }, disabledReason: 'remote gate disabled (budget 200/200)',
    verbs: (calls) => calls.map((c) => c[1]),
    readVerb: 'status', startVerb: 'start', relayVerb: 'relay',
    relayArgv: (port) => ['fakecloud', 'relay', String(port)],
    bin: null,
  },
  {
    name: 'aws',
    make: (extra = {}) => createAwsProvider({ ...AWS, pollMs: 50, ...extra }),
    running: 'running', stopped: 'stopped',
    disabledState: { tags: [{ Key: 'tracegate-remote-disabled', Value: 'budget' }] }, disabledReason: 'remote gate disabled (tracegate-remote-disabled=budget)',
    verbs: (calls) => calls.map((c) => c[2]),
    readVerb: 'describe-instances', startVerb: 'start-instances', relayVerb: 'start-session',
    relayArgv: (port) => ['aws', 'ssm', 'start-session', '--target', AWS.instanceId, '--document-name', 'AWS-StartPortForwardingSession',
      '--parameters', `portNumber=22,localPortNumber=${port}`, '--region', 'us-east-1', '--profile', 'gate'],
    bin: 'aws',
  },
  {
    name: 'azure',
    make: (extra = {}) => createAzureProvider({ ...AZURE, pollMs: 50, ...extra }),
    running: 'running', stopped: 'deallocated',
    disabledState: { tags: { 'tracegate-remote-disabled': 'budget' } }, disabledReason: 'remote gate disabled (tracegate-remote-disabled=budget)',
    verbs: (calls) => calls.map((c) => (c[1] === 'network' ? c[3] : c[2])),
    readVerb: 'get-instance-view', startVerb: 'start', relayVerb: 'tunnel',
    relayArgv: (port) => ['az', 'network', 'bastion', 'tunnel', '--name', 'gate-bastion', '--resource-group', 'rg-gate',
      '--subscription', AZURE.subscription, '--target-resource-id',
      `/subscriptions/${AZURE.subscription}/resourceGroups/rg-gate/providers/Microsoft.Compute/virtualMachines/gate-vm`,
      '--resource-port', '22', '--port', String(port)],
    bin: 'az',
  },
];

for (const c of CASES) {
  test(`${c.name}: a running host is reached at 127.0.0.1 through the relay, and close kills the relay's group`, async () => {
    const f = fakeClouds({ state: c.running });
    try {
      const p = c.make();
      const ctx = ctxFor(10_000);
      assert.equal(await p.disabled(ctx), null);
      await p.start(ctx);
      const at = await p.reach(ctx);
      let pids;
      try {
        assert.equal(at.host, '127.0.0.1');
        assert.equal(at.user, 'ci');
        assert(Number.isInteger(at.port) && at.port !== 22, `a local port (${at.port})`);
        assert.equal(await echo(at.port), 'relay:hello', 'the local port forwards through the relay');
        assert.deepEqual(f.calls().find((a) => c.verbs([a])[0] === c.relayVerb), c.relayArgv(at.port));
        assert(!c.verbs(f.calls()).includes(c.startVerb), 'a running host is not started');
        pids = f.relayPids();
        assert(pids.every(alive), 'the relay and its child run while in use');
      } finally { at.close(); }
      assert(await allDead(pids), 'close killed the relay and its child (the whole process group)');
    } finally { f.cleanup(); }
  });

  test(`${c.name}: a stopped host is started once, then reached`, async () => {
    const f = fakeClouds({ state: c.stopped, afterStart: c.stopped });
    try {
      const p = c.make();
      const ctx = ctxFor(10_000);
      assert.equal(await p.disabled(ctx), null);
      const starting = p.start(ctx);
      await delay(300);
      setState(f.dir, { state: c.running });
      await starting;
      assert.equal(c.verbs(f.calls()).filter((v) => v === c.startVerb).length, 1, 'one start request, not one per poll');
      const at = await p.reach(ctx);
      try {
        assert.equal(at.host, '127.0.0.1');
        assert.equal(await echo(at.port), 'relay:hello');
      } finally { at.close(); }
      const v = c.verbs(f.calls());
      assert(v.indexOf(c.startVerb) < v.indexOf(c.relayVerb), 'started before the relay opened');
    } finally { f.cleanup(); }
  });

  test(`${c.name}: a disabled host is a fallback, with no start and no relay`, async () => {
    const dir = privateTmp('tg-cloud-run-');
    for (const state of [c.running, c.stopped]) {
      const f = fakeClouds({ state, ...c.disabledState });
      try {
        const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: c.make(), workRoot: dir });
        assert.equal(out.verdict, 'fallback');
        assert.equal(out.reason, c.disabledReason);
        assert.equal(out.provider, c.name);
        const v = c.verbs(f.calls());
        assert(!v.includes(c.startVerb) && !v.includes(c.relayVerb), `${state}: nothing started or reached (${v})`);
      } finally { f.cleanup(); }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test(`${c.name}: a relay that never listens is a bounded fallback, and the relay is killed`, async () => {
    const f = fakeClouds({ state: c.running, relay: 'silent' });
    try {
      const t0 = performance.now();
      const r = await c.make().reach(ctxFor(1500));
      assert.match(r.fallback, /^remote gate relay did not listen in time \(127\.0\.0\.1:\d+\)$/);
      assert(performance.now() - t0 < 4000, 'bounded');
      const pids = f.relayPids();
      assert(pids, 'the relay ran');
      assert(await allDead(pids), 'the silent relay and its child were killed');

      setState(f.dir, { state: c.running, relay: 'dies' });
      const d = await c.make().reach(ctxFor(5000));
      assert.match(d.fallback, /^remote gate relay ended before it listened \(.*could not connect to the host\)$/);
    } finally { f.cleanup(); }
  });

  test(`${c.name}: a missing or failing CLI is a fallback, never a throw`, async () => {
    const dir = privateTmp('tg-cloud-run-');
    try {
      let f = fakeClouds({ state: c.running, failDescribe: true });
      try {
        const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: c.make(), workRoot: dir });
        assert.equal(out.verdict, 'fallback');
        if (c.name === 'command') {
          // the disabled command still runs; the status command fails in start()
          assert.match(out.reason, /^remote gate host would not start: fakecloud status failed: status: permission denied$/);
        } else assert.match(out.reason, /^remote gate host unreadable: .* failed: .*(Unauthorized|AuthorizationFailed)/);
        assert(!c.verbs(f.calls()).includes(c.relayVerb));
      } finally { f.cleanup(); }

      f = fakeClouds({ state: c.stopped, failStart: true });
      try {
        // A short bound: a provider that wrongly went on to SSH fails here in seconds.
        const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: c.make({ startBoundMs: 4000 }), workRoot: dir });
        assert.match(out.reason, /^remote gate host would not start: .* failed: .*(capacity|Capacity|AllocationFailed)/);
        assert(!c.verbs(f.calls()).includes(c.relayVerb));
      } finally { f.cleanup(); }

      // Not installed: the CLI is not on PATH (or the named command does not exist).
      const missing = c.bin ? { [c.bin]: `tracegate-no-such-${c.bin}` } : { status: ['tracegate-no-such-cli', 'status'], disabled: undefined };
      const p = c.make(missing);
      const out = await runRemoteGateOnHost({ config: baseConfig(dir), provider: p, workRoot: dir });
      assert.equal(out.verdict, 'fallback');
      assert.match(out.reason, /command not found/);
      const r = await c.make(c.bin ? missing : { relay: ['tracegate-no-such-cli', '{port}'] }).reach(ctxFor(3000));
      assert.match(r.fallback, /^remote gate relay ended before it listened \(.*command not found\)$/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('command: a fixed host needs no relay, and is checked against the SSH plan', async () => {
  const p = createCommandProvider({ host: 'gate.example.test', port: 2222 }, { user: 'gate' });
  assert.deepEqual(p.planned(), { host: 'gate.example.test', port: 2222, user: 'gate' });
  assert.deepEqual(await p.reach(ctxFor(1000)), { host: 'gate.example.test', port: 2222, user: 'gate' });
  assert.equal(await p.disabled(ctxFor(1000)), null);
  await p.start(ctxFor(1000)); // no status command: nothing to start
});

test('options: every shape is checked; nothing from config can read as a flag or reach a shell', () => {
  assert.throws(() => commandOptions({}), /exactly one of "relay"/);
  assert.throws(() => commandOptions({ relay: 'x {port}', host: 'h' }), /exactly one of "relay"/);
  assert.throws(() => commandOptions({ relay: 'x' }), /\{port\} placeholder/);
  assert.throws(() => commandOptions({ relay: 'x {port}', start: 'y' }), /"start" needs "status"/);
  assert.throws(() => commandOptions({ relay: ['-x', '{port}'] }), /argv array/);
  assert.throws(() => commandOptions({ host: 'h;rm -rf /' }), /literal host/);
  assert.throws(() => commandOptions({ relay: 'x {port}', other: 1 }), /unknown option "other"/);
  assert.equal(commandOptions({ relay: ['r', '{port}'] }).startBoundMs, 180_000);

  for (const bad of [{ instanceId: '--profile=x' }, { instanceId: 'i-xyz' }, { region: 'us-east-1;x' }, { region: '-x' }, { profile: '--debug' },
    { aws: '--x' }, { remotePort: 0 }, { startBoundMs: 3_600_000 }, { other: 1 }]) {
    assert.throws(() => awsOptions({ ...AWS, ...bad }), /aws provider/, JSON.stringify(bad));
  }
  for (const bad of [{ subscription: 'not-a-guid' }, { resourceGroup: '-x' }, { resourceGroup: 'rg.' }, { vm: '--name' }, { bastion: 'a b' },
    { bastionResourceGroup: '$(x)' }, { az: '-x' }, { other: 1 }]) {
    assert.throws(() => azureOptions({ ...AZURE, ...bad }), /azure provider/, JSON.stringify(bad));
  }
  assert.equal(azureOptions(AZURE).bastionResourceGroup, 'rg-gate', 'the bastion defaults to the VM\'s resource group');
});

test('loadProvider: "command", "aws" and "azure" are built in; a bad option fails the load', async () => {
  for (const [provider, providerOptions] of [['command', { relay: ['r', '{port}'] }], ['aws', AWS], ['azure', AZURE]]) {
    const p = await loadProvider({ provider, providerOptions, root: ROOT, user: null });
    assert.equal(p.name, provider);
    assert.equal(p.boundMs, 180_000);
    assert.deepEqual(p.planned(), { host: '127.0.0.1', port: 22, user: 'ci' });
  }
  await assert.rejects(loadProvider({ provider: 'aws', providerOptions: { ...AWS, instanceId: 'x' }, root: ROOT }), /aws provider/);
  await assert.rejects(loadProvider({ provider: 'azure', providerOptions: {}, root: ROOT }), /azure provider/);
});
