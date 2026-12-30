/** `tracegate remote provision-gce`: write a GCE worker's configuration into an
 * EXISTING instance's metadata, then restart it so its boot script
 * (gce-startup.sh) provisions it (docs/remote-gate.md, "Google Compute Engine").
 *
 * It reads the project's remote config (the gate, the runner id, the identity
 * file whose `.pub` is the client key, and `providerOptions` for the instance),
 * prints every metadata key it would add or change, and changes nothing without
 * `--yes`. It never creates an instance, a network or an IAM binding, never
 * clears the disabled flag, and never starts an instance whose disabled flag is set.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildPayloadFromDir, payloadSha256 } from '../payload.mjs';
import { disabledFlag, gceOptions, gcloudJson } from './gce.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const STARTUP_SCRIPT = path.join(HERE, 'gce-startup.sh');
export const PROVISION_LIB = path.join(HERE, '..', '..', 'remote-provision.sh');
export const HOST_KEY_ATTRIBUTE = 'tracegate-remote/host-key';
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const PROVISION_KEYS = ['nodeVersion', 'nodeSha256', 'extraPackages', 'gateEnv', 'maxGateMin', 'idleMin', 'autoUpgrades', 'retire'];

/** The client's PUBLIC key line ("ssh-ed25519 AAAA…"), from a .pub file. */
export function readClientKey(file) {
  const text = fs.readFileSync(file, 'utf8').trim();
  const m = /^(ssh-ed25519 [A-Za-z0-9+/]+=*)(?:\s|$)/.exec(text);
  if (!m || text.includes('\n')) throw new Error(`${file}: one ssh-ed25519 public key expected`);
  return m[1];
}

/** Every metadata value provision-gce writes, from the remote config. Pure apart
 * from reading this package's own files. */
export function gceMetadata({ cfg, options, clientKey }) {
  const p = options.provision ?? {};
  for (const k of Object.keys(p)) if (!PROVISION_KEYS.includes(k)) throw new Error(`gce provider: unknown provision option "${k}" (known: ${PROVISION_KEYS.join(', ')})`);
  const tgz = buildPayloadFromDir();
  const lib = fs.readFileSync(PROVISION_LIB);
  const md = {
    'startup-script': fs.readFileSync(STARTUP_SCRIPT, 'utf8'),
    'enable-guest-attributes': 'TRUE',
    'tracegate-remote-provision-b64': lib.toString('base64'),
    'tracegate-remote-provision-sha': sha256(lib),
    'tracegate-remote-payload-b64': tgz.toString('base64'),
    'tracegate-remote-payload-sha': sha256(tgz),
    'tracegate-remote-policy-sha': payloadSha256(),
    'tracegate-remote-runner-id': cfg.runnerId,
    'tracegate-remote-client-key': clientKey,
    'tracegate-remote-gate-spec': JSON.stringify(cfg.gate),
    'tracegate-remote-gate-env': JSON.stringify(p.gateEnv ?? {}),
    'tracegate-remote-max-gate-min': String(p.maxGateMin ?? 120),
    'tracegate-remote-idle-min': String(p.idleMin ?? 15),
    'tracegate-remote-auto-upgrades': p.autoUpgrades === false ? '0' : '1',
    'tracegate-remote-extra-packages': (p.extraPackages ?? []).join(' '),
    'tracegate-remote-node-version': p.nodeVersion ?? '',
    'tracegate-remote-node-sha256': p.nodeSha256 ?? '',
    'tracegate-remote-retire': (p.retire ?? []).join(' '),
  };
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cfg.runnerId)) throw new Error('runnerId: letters, digits, . _ - (max 64)');
  if (p.gateEnv !== undefined && (typeof p.gateEnv !== 'object' || Array.isArray(p.gateEnv) || p.gateEnv === null)) throw new Error('provision.gateEnv: an object');
  if (p.nodeVersion !== undefined && !(/^\d+\.\d+\.\d+$/.test(p.nodeVersion) && /^[a-f0-9]{64}$/.test(p.nodeSha256 ?? ''))) {
    throw new Error('provision.nodeVersion needs provision.nodeSha256 (the linux-x64 tarball sha256, from SHASUMS256.txt)');
  }
  for (const pkg of p.extraPackages ?? []) if (!/^[a-z0-9][a-z0-9.+-]*$/.test(pkg)) throw new Error(`provision.extraPackages: ${pkg}`);
  for (const u of p.retire ?? []) if (!/^[A-Za-z0-9@._-]{1,128}\.(service|timer|socket|path)$/.test(u)) throw new Error(`provision.retire: ${u} is not a unit name`);
  for (const [k, v] of Object.entries({ maxGateMin: p.maxGateMin, idleMin: p.idleMin })) {
    if (v !== undefined && !(Number.isSafeInteger(v) && v >= (k === 'idleMin' ? 5 : 1) && v <= 9999)) throw new Error(`provision.${k}: minutes`);
  }
  for (const [k, v] of Object.entries(md)) if (Buffer.byteLength(v) > 256 * 1024) throw new Error(`metadata ${k} is over GCE's 256 KiB value limit`);
  return md;
}

const show = (v) => (v.length > 72 || v.includes('\n') ? `sha256:${sha256(v).slice(0, 12)} (${Buffer.byteLength(v)} bytes)` : JSON.stringify(v));

/** The change, as lines a person reads before saying yes. */
export function describePlan({ options, instance, metadata }) {
  const have = new Map((instance.metadata?.items ?? []).map((i) => [i.key, String(i.value ?? '')]));
  const lines = [`instance ${options.instance} (project ${options.project}, zone ${options.zone}): ${instance.status}`];
  let changes = 0;
  for (const [k, v] of Object.entries(metadata)) {
    if (!have.has(k)) { changes++; lines.push(`  add     ${k} = ${show(v)}`); }
    else if (have.get(k) !== v) { changes++; lines.push(`  change  ${k}: ${show(have.get(k))} -> ${show(v)}`); }
    else lines.push(`  same    ${k}`);
  }
  const flag = disabledFlag(instance, options.disabledKey);
  let restart;
  if (flag !== null) {
    restart = 'none';
    lines.push(`the disabled flag ${options.disabledKey} is set (${JSON.stringify(flag)}): the instance is NOT started, and the flag is not cleared.`,
      `  It provisions at its next start, after you remove the flag yourself.`);
  } else if (instance.status === 'RUNNING') {
    restart = 'stop+start';
    lines.push('then: stop the instance and start it (a gate running on it now is interrupted; its controller falls back)');
  } else if (instance.status === 'TERMINATED') {
    restart = 'start';
    lines.push('then: start the instance, so it provisions now (it powers itself off when idle)');
  } else {
    throw new Error(`the instance is ${instance.status}: wait until it is RUNNING or TERMINATED`);
  }
  return { lines, changes, restart };
}

export async function provisionGce(o, { log = (m) => console.log(m) } = {}) {
  const { ctx } = await import('../../config.mjs');
  const { remoteConfig } = await import('../../remote-config.mjs');
  const c = ctx();
  const cfg = remoteConfig({ repo: c.remote, root: c.root, unpinned: true });
  if (!cfg.enabled) throw new Error(cfg.why);
  if (cfg.provider !== 'gce') throw new Error('provision-gce: the remote config\'s "provider" is not "gce" (docs/remote-gate.md)');
  const flags = Object.fromEntries(['project', 'zone', 'instance'].filter((k) => typeof o[k] === 'string').map((k) => [k, o[k]]));
  const options = gceOptions({ ...cfg.providerOptions, ...flags });
  const keyFile = typeof o['client-key'] === 'string' ? o['client-key'] : `${cfg.identityFile}.pub`;
  const metadata = gceMetadata({ cfg, options, clientKey: readClientKey(keyFile) });
  const where = [`--project=${options.project}`, `--zone=${options.zone}`];
  const g = (args) => gcloudJson(options.gcloud, args, { timeoutMs: 10 * 60_000 });

  const instance = await g(['compute', 'instances', 'describe', options.instance, ...where]);
  const plan = describePlan({ options, instance, metadata });
  for (const l of plan.lines) log(l);
  if (o.yes !== true) {
    log(`\nnothing changed: ${plan.changes} metadata key(s) to write${plan.restart === 'none' ? '' : `, then ${plan.restart}`}. Run again with --yes to apply.`);
    return 0;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-gce-'));
  try {
    fs.chmodSync(dir, 0o700);
    const pairs = Object.entries(metadata).map(([k, v], i) => {
      const f = path.join(dir, `v${i}`);
      fs.writeFileSync(f, v, { mode: 0o600 });
      if (/[,=]/.test(f)) throw new Error(`temporary path ${f} holds , or =`);
      return `${k}=${f}`;
    });
    log(`writing ${pairs.length} metadata keys`);
    await g(['compute', 'instances', 'add-metadata', options.instance, ...where, `--metadata-from-file=${pairs.join(',')}`]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  if (plan.restart === 'stop+start') { log('stopping'); await g(['compute', 'instances', 'stop', options.instance, ...where]); }
  if (plan.restart !== 'none') { log('starting'); await g(['compute', 'instances', 'start', options.instance, ...where]); }

  let hostKey = null;
  const waitMin = o['wait-min'] === undefined ? 20 : Number(o['wait-min']);
  if (plan.restart !== 'none' && waitMin > 0) {
    log(`waiting up to ${waitMin} min for the boot script to publish the host key`);
    const until = Date.now() + waitMin * 60_000;
    while (!hostKey && Date.now() < until) {
      const got = await g(['compute', 'instances', 'get-guest-attributes', options.instance, ...where, `--query-path=${HOST_KEY_ATTRIBUTE}`]).catch(() => null);
      const v = (Array.isArray(got) ? got : []).find((a) => `${a.namespace}/${a.key}` === HOST_KEY_ATTRIBUTE)?.value;
      if (typeof v === 'string' && /^ssh-ed25519 [A-Za-z0-9+/]+=*$/.test(v.trim())) hostKey = v.trim();
      else await delay(Number(o['poll-ms'] ?? 15_000));
    }
  }
  log(`\ndone. Pin these on each controller (~/.config/tracegate/remote.json):`);
  log(`  "runnerId":      ${JSON.stringify(cfg.runnerId)}`);
  log(`  "policySha256":  ${JSON.stringify(metadata['tracegate-remote-policy-sha'])}`);
  log(`  "publicHostKey": ${hostKey ? JSON.stringify(hostKey) : '(not published yet: read it with `gcloud compute instances get-guest-attributes … --query-path=tracegate-remote/host-key`)'}`);
  log('The host key comes over the authenticated GCE API from the VM itself; check it against the serial console if you can.');
  return 0;
}
