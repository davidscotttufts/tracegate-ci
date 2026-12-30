/** Remote gate providers driven by command-line tools: `command`, `aws` and `azure`.
 *
 * Selected by `"provider": "command" | "aws" | "azure"` (docs/remote-gate.md,
 * "Providers"). Loaded ONLY then: the static path never imports this file. It lives
 * below src/remote/ but in a subdirectory, so it is not part of the worker payload
 * and does not move the policy pin. No cloud SDK is imported: each cloud is reached
 * through its own CLI, run as a child process.
 *
 * There is ONE machine here, `cliProvider`, and three ways to feed it:
 *   command  the config author's own commands (any cloud, any tool);
 *   aws      EC2 + SSM Session Manager port forwarding, via the `aws` CLI;
 *   azure    a VM + Azure Bastion native tunnel, via the `az` CLI.
 *
 * What the machine does:
 *   disabled  a reason to fall back without touching the host (a flag or tag).
 *   start     read the host's state; start a stopped host once, then wait through
 *             transient states, re-reading each time; bounded by startBoundMs.
 *             It never stops the host: another machine may be mid-gate.
 *   reach     either a fixed host:port (no relay), or a RELAY: a long-running
 *             command that forwards a local port on 127.0.0.1 to the host's SSH
 *             port. The provider picks the free local port, waits within the bound
 *             for it to accept TCP, and hands back ONLY 127.0.0.1 and that port.
 *             `close` kills the relay's whole process group (a CLI's helper, such
 *             as the SSM session-manager-plugin, dies with it).
 * SSH then connects to that literal address with the pinned host key,
 * ProxyCommand=none and the dedicated identity, exactly as for a static host
 * (static.mjs, ssh.mjs). Nothing here can change those.
 *
 * Every failure (a missing CLI, a non-zero exit, a timeout, a relay that never
 * listens) is a FALLBACK, never a red and never a stall.
 *
 * Injection: a command is either an argv array (run with no shell) or a string
 * (run with `/bin/sh -c`; the config author owns it, as they own the gate command).
 * The only value this module ever puts into a command is the local port, an integer
 * it chose itself. The aws and azure presets build argv arrays from options that
 * are checked against strict shapes first, and never use a shell.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { tcpReachable } from '../static.mjs';

export const START_BOUND_MS = 3 * 60_000;
const MAX_START_BOUND_MS = 15 * 60_000;
export const DEFAULT_DISABLED_TAG = 'tracegate-remote-disabled';
const KILL_GRACE_MS = 2000;

// ---- processes --------------------------------------------------------------

/** argv form of a command: an array is used as is, a string runs under /bin/sh -c. */
function argvOf(cmd, port) {
  const fill = s => (port === undefined ? s : s.replaceAll('{port}', String(port)));
  return Array.isArray(cmd) ? cmd.map(fill) : ['/bin/sh', '-c', fill(cmd)];
}
const label = argv => (argv[0] === '/bin/sh' ? argv[2] : argv.slice(0, 3).join(' ')).slice(0, 60);

function killGroup(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
}

/** Run a short command in its own process group: { stdout } or throws. Bounded:
 * at the deadline the whole group is killed. */
export function runCommand(cmd, { timeoutMs = 60_000, env = process.env } = {}) {
  const argv = argvOf(cmd);
  return new Promise((resolve, reject) => {
    let out = ''; let err = ''; let timedOut = false;
    let child;
    try { child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env }); } catch (e) { return reject(new Error(`${label(argv)}: ${e.message}`)); }
    const t = setTimeout(() => { timedOut = true; killGroup(child, 'SIGKILL'); }, Math.max(1, timeoutMs));
    child.stdout.on('data', d => { if (out.length < 8 << 20) out += d; });
    child.stderr.on('data', d => { err = (err + d).slice(-4096); });
    child.once('error', e => { clearTimeout(t); reject(new Error(`${label(argv)}: ${e.code === 'ENOENT' ? 'command not found' : e.message}`)); });
    child.once('close', (code, signal) => {
      clearTimeout(t);
      if (timedOut) return reject(new Error(`${label(argv)} timed out`));
      if (code !== 0) {
        const why = err.trim().split('\n').pop()?.slice(0, 160) || `exit ${code ?? signal}`;
        return reject(new Error(`${label(argv)} failed: ${why}`));
      }
      resolve({ stdout: out });
    });
  });
}

/** A free TCP port on 127.0.0.1 (bound and released; the relay binds it next). */
export function freeLocalPort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** Start a relay command with `{port}` filled in, and wait within `left()` for the
 * local port to accept TCP. Returns { port, close, child } or { fallback }. The
 * relay leads its own process group; close (and every failure) kills the group. */
export async function openRelay(cmd, { left, env = process.env, log = () => {} }) {
  let port;
  try { port = await freeLocalPort(); } catch (e) { return { fallback: `remote gate relay: no local port (${e.message})` }; }
  const argv = argvOf(cmd, port);
  let child;
  try { child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'ignore', 'pipe'], detached: true, env }); } catch (e) { return { fallback: `remote gate relay would not start: ${e.message}` }; }
  let err = ''; let exited = null;
  child.stderr.on('data', d => { err = (err + d).slice(-4096); });
  const gone = new Promise(resolve => {
    child.once('error', e => { exited = e.code === 'ENOENT' ? 'command not found' : e.message; resolve(); });
    child.once('close', (code, signal) => { exited ??= `exit ${code ?? signal}`; resolve(); }); // after stderr is read
  });
  const close = () => {
    killGroup(child, 'SIGTERM');
    const t = setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS); t.unref();
    gone.then(() => clearTimeout(t));
  };
  const tail = () => err.trim().split('\n').pop()?.slice(0, 160);
  for (;;) {
    if (exited !== null) {
      close();
      return { fallback: `remote gate relay ended before it listened (${label(argv)}: ${tail() || exited})` };
    }
    const remaining = left();
    if (remaining <= 0) {
      close();
      return { fallback: `remote gate relay did not listen in time (127.0.0.1:${port})` };
    }
    if (await tcpReachable('127.0.0.1', port, Math.min(1000, remaining)) === null && exited === null) {
      log(`relay listening on 127.0.0.1:${port}`);
      return { port, close, child };
    }
    await Promise.race([delay(Math.min(200, Math.max(0, left()))), gone]);
  }
}

// ---- the machine ------------------------------------------------------------

/** What to do with a host in `state`: 'ready' | 'start' | 'wait', or { fallback }. */
export function stateDecision(state) {
  if (state === 'running') return { action: 'ready' };
  if (state === 'stopped') return { action: 'start' };
  if (state === 'starting' || state === 'stopping') return { action: 'wait' };
  return { fallback: `remote gate host ${String(state || 'in no state').slice(0, 40)}` };
}

/** The shared provider. Hooks (all async, all optional but one of relay/fixed):
 *   read()     -> { state, disabled }   state as stateDecision reads it; disabled a reason or null
 *   disabled() -> reason|null           (default: read().disabled)
 *   startHost()                         ask the host to start (once)
 *   relay                               a command with {port} (argv or string)
 *   fixed      { host, port }           no relay: connect here */
export function cliProvider({ name, user, boundMs = START_BOUND_MS, pollMs = 5000, commandTimeoutMs = 60_000,
  read = null, disabled = null, startHost = null, relay = null, fixed = null }) {
  let last = null; // the latest read, so start() need not re-read what disabled() just read
  const readNow = async () => (last = await read());
  return {
    name,
    boundMs,
    planned: () => (fixed ? { host: fixed.host, port: fixed.port, user } : { host: '127.0.0.1', port: 22, user }),
    async disabled(ctx) {
      if (disabled) return disabled(ctx);
      if (!read) return null;
      return (await readNow()).disabled ?? null;
    },
    async start({ left, log = () => {} }) {
      if (!read) return;
      let started = false;
      for (;;) {
        const r = last ?? await readNow();
        last = null;
        if (r.disabled) throw new Error(`remote gate disabled (${String(r.disabled).slice(0, 60)})`);
        const d = stateDecision(r.state);
        if (d.fallback) throw new Error(d.fallback);
        if (d.action === 'ready') return;
        if (d.action === 'start' && !started) {
          if (!startHost) throw new Error('remote gate host is stopped and no start command is configured');
          log(`${name}: starting the host`);
          await startHost({ timeoutMs: Math.max(1, Math.min(commandTimeoutMs, left())) });
          started = true;
        }
        if (left() <= pollMs) throw new Error('the host did not start in time');
        await delay(pollMs);
      }
    },
    async reach(ctx) {
      if (fixed) return { host: fixed.host, port: fixed.port, user };
      const r = await openRelay(relay, ctx);
      if (r.fallback) return { fallback: r.fallback };
      return { host: '127.0.0.1', port: r.port, user, close: r.close };
    },
  };
}

// ---- option checks ----------------------------------------------------------

function known(kind, options, keys) {
  for (const k of Object.keys(options ?? {})) if (!keys.includes(k)) throw new Error(`${kind} provider: unknown option "${k}" (known: ${keys.join(', ')})`);
}
function commonBounds(kind, o) {
  if (!(Number.isSafeInteger(o.startBoundMs) && o.startBoundMs > 0 && o.startBoundMs <= MAX_START_BOUND_MS)) {
    throw new Error(`${kind} provider: "startBoundMs" must be 1..${MAX_START_BOUND_MS}`);
  }
  for (const k of ['pollMs', 'commandTimeoutMs']) if (!(Number.isSafeInteger(o[k]) && o[k] > 0)) throw new Error(`${kind} provider: "${k}" must be a positive integer`);
}
const isCommand = c => (typeof c === 'string' && c.trim() !== '')
  || (Array.isArray(c) && c.length > 0 && c.every(a => typeof a === 'string') && c[0] !== '' && !c[0].startsWith('-'));
const CLI_BIN = (kind, v, name) => { if (typeof v !== 'string' || !v || v.startsWith('-')) throw new Error(`${kind} provider: "${name}" must be a command or path`); };
const TAG = /^[A-Za-z0-9_.:-]{1,128}$/;
const tagValue = (key, v) => `${key}=${String(v ?? '').slice(0, 40)}`;

/** `command` options, checked, with defaults. */
export function commandOptions(options = {}) {
  const kind = 'command';
  known(kind, options, ['disabled', 'status', 'start', 'relay', 'host', 'port', 'user', 'startBoundMs', 'pollMs', 'commandTimeoutMs']);
  const o = { port: 22, user: null, startBoundMs: START_BOUND_MS, pollMs: 5000, commandTimeoutMs: 60_000, ...options };
  for (const k of ['disabled', 'status', 'start', 'relay']) if (o[k] !== undefined && !isCommand(o[k])) throw new Error(`${kind} provider: "${k}" must be a command string or an argv array`);
  if ((o.relay === undefined) === (o.host === undefined)) throw new Error(`${kind} provider: give exactly one of "relay" (a command forwarding 127.0.0.1:{port}) or "host"`);
  if (o.relay !== undefined && !JSON.stringify(o.relay).includes('{port}')) throw new Error(`${kind} provider: "relay" must contain the {port} placeholder`);
  if (o.host !== undefined && (typeof o.host !== 'string' || !/^[A-Za-z0-9.-]{1,253}$/.test(o.host))) throw new Error(`${kind} provider: "host" must be a literal host name or address`);
  if (!(Number.isSafeInteger(o.port) && o.port >= 1 && o.port <= 65535)) throw new Error(`${kind} provider: "port" must be 1..65535`);
  if (o.start !== undefined && o.status === undefined) throw new Error(`${kind} provider: "start" needs "status"`);
  commonBounds(kind, o);
  return o;
}

/** The `command` provider: the config author's own commands. */
export function createCommandProvider(options, config = {}) {
  const o = commandOptions(options);
  const run = (cmd, t = o.commandTimeoutMs) => runCommand(cmd, { timeoutMs: t });
  return cliProvider({
    name: 'command', user: o.user ?? config.user ?? 'ci', boundMs: o.startBoundMs, pollMs: o.pollMs, commandTimeoutMs: o.commandTimeoutMs,
    // A non-empty stdout is the reason; a failure to run it is a fallback (thrown).
    disabled: o.disabled === undefined ? async () => null : async () => (await run(o.disabled)).stdout.trim().split('\n')[0].slice(0, 80) || null,
    read: o.status === undefined ? null : async () => ({ state: (await run(o.status)).stdout.trim().split('\n')[0].toLowerCase(), disabled: null }),
    startHost: o.start === undefined ? null : async ({ timeoutMs }) => { await run(o.start, timeoutMs); },
    relay: o.relay ?? null,
    fixed: o.host === undefined ? null : { host: o.host, port: o.port },
  });
}

// ---- aws: EC2 + SSM Session Manager ------------------------------------------

const AWS_INSTANCE = /^i-[0-9a-f]{8,17}$/;
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-[0-9]{1,2}$/;
const AWS_PROFILE = /^[A-Za-z0-9_.+][A-Za-z0-9_.+-]{0,63}$/;
const AWS_STATES = { pending: 'starting', running: 'running', stopping: 'stopping', stopped: 'stopped' };

export function awsOptions(options = {}) {
  const kind = 'aws';
  known(kind, options, ['region', 'profile', 'instanceId', 'disabledTag', 'remotePort', 'user', 'startBoundMs', 'pollMs', 'commandTimeoutMs', 'aws']);
  const o = { profile: null, disabledTag: DEFAULT_DISABLED_TAG, remotePort: 22, user: null, startBoundMs: START_BOUND_MS, pollMs: 5000, commandTimeoutMs: 60_000, aws: 'aws', ...options };
  if (!AWS_REGION.test(String(o.region ?? ''))) throw new Error('aws provider: "region" must be a region, e.g. us-east-1');
  if (!AWS_INSTANCE.test(String(o.instanceId ?? ''))) throw new Error('aws provider: "instanceId" must be an instance id, e.g. i-0123456789abcdef0');
  if (o.profile !== null && !AWS_PROFILE.test(String(o.profile))) throw new Error('aws provider: "profile" must be a profile name');
  if (!TAG.test(String(o.disabledTag))) throw new Error('aws provider: "disabledTag" must be a tag key');
  if (!(Number.isSafeInteger(o.remotePort) && o.remotePort >= 1 && o.remotePort <= 65535)) throw new Error('aws provider: "remotePort" must be 1..65535');
  CLI_BIN(kind, o.aws, 'aws');
  commonBounds(kind, o);
  return o;
}

/** The instance's { state, disabled } from `aws ec2 describe-instances` JSON. */
export function awsRead(json, disabledTag = DEFAULT_DISABLED_TAG) {
  const inst = json?.Reservations?.[0]?.Instances?.[0];
  if (!inst || typeof inst !== 'object') throw new Error('remote gate instance unreadable');
  const tag = (inst.Tags ?? []).find(t => t?.Key === disabledTag);
  const name = String(inst.State?.Name ?? '');
  return { state: AWS_STATES[name] ?? name, disabled: tag ? tagValue(disabledTag, tag.Value) : null };
}

export function createAwsProvider(options, config = {}) {
  const o = awsOptions(options);
  const where = ['--region', o.region, ...(o.profile ? ['--profile', o.profile] : [])];
  const json = async (args, t = o.commandTimeoutMs) => {
    const { stdout } = await runCommand([o.aws, ...args, ...where, '--output', 'json'], { timeoutMs: t });
    try { return JSON.parse(stdout); } catch { throw new Error(`aws ${args.slice(0, 2).join(' ')}: output unreadable`); }
  };
  return {
    ...cliProvider({
      name: 'aws', user: o.user ?? config.user ?? 'ci', boundMs: o.startBoundMs, pollMs: o.pollMs, commandTimeoutMs: o.commandTimeoutMs,
      read: async () => awsRead(await json(['ec2', 'describe-instances', '--instance-ids', o.instanceId]), o.disabledTag),
      startHost: async ({ timeoutMs }) => { await json(['ec2', 'start-instances', '--instance-ids', o.instanceId], timeoutMs); },
      relay: [o.aws, 'ssm', 'start-session', '--target', o.instanceId, '--document-name', 'AWS-StartPortForwardingSession',
        '--parameters', `portNumber=${o.remotePort},localPortNumber={port}`, ...where],
    }),
    options: o,
  };
}

// ---- azure: a VM + Azure Bastion ----------------------------------------------

const AZ_SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AZ_RG = /^[A-Za-z0-9_.()][A-Za-z0-9_.()-]{0,89}$/;
const AZ_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const AZ_POWER = { running: 'running', starting: 'starting', stopped: 'stopped', deallocated: 'stopped', stopping: 'stopping', deallocating: 'stopping' };

export function azureOptions(options = {}) {
  const kind = 'azure';
  known(kind, options, ['subscription', 'resourceGroup', 'vm', 'bastion', 'bastionResourceGroup', 'disabledTag', 'remotePort', 'user', 'startBoundMs', 'pollMs', 'commandTimeoutMs', 'az']);
  const o = { bastionResourceGroup: null, disabledTag: DEFAULT_DISABLED_TAG, remotePort: 22, user: null, startBoundMs: START_BOUND_MS, pollMs: 5000, commandTimeoutMs: 60_000, az: 'az', ...options };
  o.bastionResourceGroup ??= o.resourceGroup;
  if (!AZ_SUB.test(String(o.subscription ?? ''))) throw new Error('azure provider: "subscription" must be a subscription id (a GUID)');
  for (const k of ['resourceGroup', 'bastionResourceGroup']) if (!AZ_RG.test(String(o[k] ?? '')) || String(o[k]).endsWith('.')) throw new Error(`azure provider: "${k}" must be a resource group name`);
  for (const k of ['vm', 'bastion']) if (!AZ_NAME.test(String(o[k] ?? ''))) throw new Error(`azure provider: "${k}" must be a resource name`);
  if (!TAG.test(String(o.disabledTag))) throw new Error('azure provider: "disabledTag" must be a tag name');
  if (!(Number.isSafeInteger(o.remotePort) && o.remotePort >= 1 && o.remotePort <= 65535)) throw new Error('azure provider: "remotePort" must be 1..65535');
  CLI_BIN(kind, o.az, 'az');
  commonBounds(kind, o);
  return o;
}

/** The VM's { state, disabled } from `az vm get-instance-view` JSON. */
export function azureRead(json, disabledTag = DEFAULT_DISABLED_TAG) {
  if (!json || typeof json !== 'object') throw new Error('remote gate VM unreadable');
  const tags = json.tags ?? {};
  const power = (json.instanceView?.statuses ?? []).map(s => String(s?.code ?? '')).find(c => c.startsWith('PowerState/'));
  const name = power ? power.slice('PowerState/'.length) : '';
  return { state: AZ_POWER[name] ?? name, disabled: Object.hasOwn(tags, disabledTag) ? tagValue(disabledTag, tags[disabledTag]) : null };
}

export function createAzureProvider(options, config = {}) {
  const o = azureOptions(options);
  const sub = ['--subscription', o.subscription];
  const vmId = `/subscriptions/${o.subscription}/resourceGroups/${o.resourceGroup}/providers/Microsoft.Compute/virtualMachines/${o.vm}`;
  const run = (args, t = o.commandTimeoutMs) => runCommand([o.az, ...args, ...sub, '--output', 'json'], { timeoutMs: t });
  return {
    ...cliProvider({
      name: 'azure', user: o.user ?? config.user ?? 'ci', boundMs: o.startBoundMs, pollMs: o.pollMs, commandTimeoutMs: o.commandTimeoutMs,
      read: async () => {
        const { stdout } = await run(['vm', 'get-instance-view', '--resource-group', o.resourceGroup, '--name', o.vm]);
        let json; try { json = JSON.parse(stdout); } catch { throw new Error('az vm get-instance-view: output unreadable'); }
        return azureRead(json, o.disabledTag);
      },
      startHost: async ({ timeoutMs }) => { await run(['vm', 'start', '--resource-group', o.resourceGroup, '--name', o.vm, '--no-wait'], timeoutMs); },
      relay: [o.az, 'network', 'bastion', 'tunnel', '--name', o.bastion, '--resource-group', o.bastionResourceGroup, ...sub,
        '--target-resource-id', vmId, '--resource-port', String(o.remotePort), '--port', '{port}'],
    }),
    options: o,
  };
}

export const createProvider = createCommandProvider;
export default createCommandProvider;
