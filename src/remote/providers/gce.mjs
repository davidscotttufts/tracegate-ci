/** Remote gate provider: a Google Compute Engine instance, reached over IAP.
 *
 * Selected by `"provider": "gce"` (docs/remote-gate.md, "Google Compute Engine").
 * Loaded ONLY then: the static path never imports this file and never runs gcloud.
 * It lives below src/remote/ but in a subdirectory, so it is not part of the worker
 * payload and does not move the policy pin.
 *
 * What it does, all through the `gcloud` CLI (no client library, no new dependency):
 *   disabled  describe the instance; its disabled metadata flag (set by the budget
 *             stop, or by hand) is a FALLBACK, and so is an instance it cannot read.
 *   start     start a TERMINATED instance (`--async`), wait through the transient
 *             states, re-reading the flag each time; bounded by startBoundMs (3 min).
 *             It never stops the instance: another machine may be mid-gate. The
 *             instance powers itself off when idle (gce-startup.sh).
 *   reach     open a relay on 127.0.0.1: each TCP connection gets its own
 *             `gcloud compute start-iap-tunnel <instance> 22 --listen-on-stdin`.
 *             The only address it ever hands back is 127.0.0.1 and the relay's port,
 *             never an address from the instance description. SSH then connects to
 *             that literal address with the pinned host key and ProxyCommand=none,
 *             exactly as for a static host (static.mjs, ssh.mjs).
 *
 * gcloud's own `--local-host-port` mode was measured hanging at "Testing if tunnel
 * connection works" for > 200 s against such a VM, while `--listen-on-stdin` reached
 * sshd at once; hence the per-connection relay.
 */
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_DISABLED_KEY = 'tracegate-remote-disabled';
export const START_BOUND_MS = 3 * 60_000;
const MAX_START_BOUND_MS = 15 * 60_000;
const TRANSIENT = ['PROVISIONING', 'STAGING', 'STOPPING', 'SUSPENDING', 'REPAIRING'];

// Names are passed to gcloud as separate argv entries (no shell), and these shapes
// also keep any of them from reading as a flag.
const NAME = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PROJECT = /^(?:[a-z][a-z0-9.-]{0,62}:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const ZONE = /^[a-z]+-[a-z]+[0-9]+-[a-z]$/;
const KEY = /^[A-Za-z0-9_-]{1,128}$/;

/** Checked provider options with their defaults. Throws on anything else. */
export function gceOptions(options = {}) {
  const known = ['project', 'zone', 'instance', 'iap', 'disabledKey', 'startBoundMs', 'pollMs', 'gcloud', 'user', 'provision'];
  for (const k of Object.keys(options ?? {})) if (!known.includes(k)) throw new Error(`gce provider: unknown option "${k}" (known: ${known.join(', ')})`);
  const o = { iap: true, disabledKey: DEFAULT_DISABLED_KEY, startBoundMs: START_BOUND_MS, pollMs: 5000, gcloud: 'gcloud', user: null, provision: {}, ...options };
  if (!PROJECT.test(String(o.project ?? ''))) throw new Error('gce provider: "project" must be a project id');
  if (!ZONE.test(String(o.zone ?? ''))) throw new Error('gce provider: "zone" must be a zone, e.g. us-central1-b');
  if (!NAME.test(String(o.instance ?? ''))) throw new Error('gce provider: "instance" must be an instance name');
  if (o.iap !== true) throw new Error('gce provider: only IAP reach is supported ("iap": true); the instance needs no external address');
  if (!KEY.test(String(o.disabledKey))) throw new Error('gce provider: "disabledKey" must be a metadata key');
  if (!(Number.isSafeInteger(o.startBoundMs) && o.startBoundMs > 0 && o.startBoundMs <= MAX_START_BOUND_MS)) {
    throw new Error(`gce provider: "startBoundMs" must be 1..${MAX_START_BOUND_MS}`);
  }
  if (!(Number.isSafeInteger(o.pollMs) && o.pollMs > 0)) throw new Error('gce provider: "pollMs" must be a positive integer');
  if (typeof o.gcloud !== 'string' || !o.gcloud || o.gcloud.startsWith('-')) throw new Error('gce provider: "gcloud" must be a command or path');
  return o;
}

const where = o => [`--project=${o.project}`, `--zone=${o.zone}`];

/** Run gcloud with --format=json and parse its output. No shell; bounded. */
export function gcloudJson(gcloud, args, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => execFile(gcloud, [...args, '--format=json'],
    { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, out, err) => {
      if (error) {
        const why = String(err ?? '').trim().split('\n').pop()?.slice(0, 160) || String(error.code ?? error.signal);
        return reject(new Error(`gcloud ${args.slice(0, 3).join(' ')} failed: ${why}`));
      }
      try { resolve(out.trim() ? JSON.parse(out) : null); } catch { reject(new Error(`gcloud ${args.slice(0, 3).join(' ')}: output unreadable`)); }
    }));
}

/** The disabled flag's value ('' when set empty), or null when it is not set. Its
 * presence is what counts, whatever the value. An unreadable description throws. */
export function disabledFlag(instance, disabledKey = DEFAULT_DISABLED_KEY) {
  if (!instance || typeof instance !== 'object') throw new Error('remote gate VM unreadable');
  const flag = (instance.metadata?.items ?? []).find(i => i?.key === disabledKey);
  return flag ? String(flag.value ?? '') : null;
}

/** What to do with the instance right now: { action: 'ready' | 'start' | 'wait' }
 * or { fallback: reason }. Pure, so the flag rule is testable without GCE: the
 * disabled flag wins in every state, including RUNNING. */
export function instanceDecision(instance, disabledKey = DEFAULT_DISABLED_KEY) {
  if (!instance || typeof instance !== 'object') return { fallback: 'remote gate VM unreadable' };
  const flag = disabledFlag(instance, disabledKey);
  if (flag !== null) return { fallback: `remote gate disabled (${disabledKey}=${flag.slice(0, 40)})` };
  if (instance.status === 'RUNNING') return { action: 'ready' };
  if (instance.status === 'TERMINATED') return { action: 'start' };
  if (TRANSIENT.includes(instance.status)) return { action: 'wait' };
  return { fallback: `remote gate VM ${String(instance.status ?? 'in no state').toLowerCase()}` };
}

/** A relay on 127.0.0.1 whose every connection is piped through its own
 * `gcloud compute start-iap-tunnel … --listen-on-stdin`. */
export async function iapRelay(o) {
  const children = new Set();
  const server = createServer(socket => {
    const child = spawn(o.gcloud, ['compute', 'start-iap-tunnel', o.instance, '22', '--listen-on-stdin',
      '--verbosity=error', ...where(o)], { stdio: ['pipe', 'pipe', 'ignore'] });
    children.add(child);
    socket.pipe(child.stdin); child.stdout.pipe(socket);
    const end = () => { socket.destroy(); if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); children.delete(child); };
    socket.once('close', end); socket.once('error', end); child.once('exit', end); child.once('error', end); child.stdin.on('error', end);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    port: server.address().port,
    children,
    close: () => { server.close(); for (const child of children) if (child.exitCode === null) child.kill('SIGTERM'); },
  };
}

/** The provider (docs/remote-gate.md, Providers). `config` is the merged remote
 * config; its `user` is the account (default `ci`). */
export function createProvider(options, config = {}) {
  const o = gceOptions(options);
  const user = o.user ?? config.user ?? 'ci';
  let last = null; // the latest description, so start() need not re-read what disabled() just read
  const describe = async () => (last = await gcloudJson(o.gcloud, ['compute', 'instances', 'describe', o.instance, ...where(o)]));
  return {
    name: 'gce',
    boundMs: o.startBoundMs,
    options: o,
    // Known up front: checked against every SSH-plan rule before any gcloud call.
    // The port is the relay's, chosen in reach().
    planned: () => ({ host: '127.0.0.1', port: 22, user }),
    async disabled() {
      const flag = disabledFlag(await describe(), o.disabledKey);
      return flag === null ? null : `${o.disabledKey}=${flag.slice(0, 40)}`;
    },
    async start({ left, log = () => {} }) {
      let started = false;
      for (;;) {
        const d = instanceDecision(last ?? await describe(), o.disabledKey);
        last = null;
        if (d.fallback) throw new Error(d.fallback);
        if (d.action === 'ready') return;
        if (d.action === 'start' && !started) {
          log(`gce: starting ${o.instance}`);
          await gcloudJson(o.gcloud, ['compute', 'instances', 'start', o.instance, ...where(o), '--async']); // a zone stockout throws: fallback
          started = true;
        }
        if (left() <= o.pollMs) throw new Error(`${o.instance} did not start in time`);
        await delay(o.pollMs);
      }
    },
    async reach() {
      const relay = await iapRelay(o);
      return { host: '127.0.0.1', port: relay.port, user, close: relay.close };
    },
  };
}

export default createProvider;
