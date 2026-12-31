// The remote gate's configuration (docs/remote-gate.md), from three layers, the
// later winning:
//   1. the `remote` section of tracegate.config.json (the project: its gate, install
//      steps and bounds; may also name the host and its key);
//   2. a machine-local file: $TRACEGATE_REMOTE_CONFIG, else ~/.config/tracegate/remote.json
//      (this machine's identity file, and usually the host and its pinned key);
//   3. environment variables:
//        TRACEGATE_REMOTE           off: never gate remotely (train falls back silently)
//        TRACEGATE_REMOTE_HOST      user@host[:port]
//        TRACEGATE_REMOTE_HOST_KEY  the host's "ssh-ed25519 AAAA…" public key (pinned)
//        TRACEGATE_REMOTE_KEY       the client's private key file (absolute path)
//        TRACEGATE_REMOTE_RUNNER    the runner id (must equal the worker's)
//        TRACEGATE_REMOTE_POLICY    the policy pin (sha256, `tracegate remote payload`)
//        TRACEGATE_REMOTE_PROVIDER  a provider module (default: the static SSH host)
//        TRACEGATE_REMOTE_REACH_MS  lower the 30 s reach bound (tests)
// Nothing here connects anywhere.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeGateSpec } from './remote/result.mjs';
import { staticProvider } from './remote/static.mjs';

export const userRemoteConfigPath = (env = process.env, home = os.homedir()) =>
  env.TRACEGATE_REMOTE_CONFIG || path.join(home, '.config', 'tracegate', 'remote.json');

const KEYS = ['host', 'runnerId', 'publicHostKey', 'identityFile', 'policySha256', 'gate', 'install', 'jobs', 'evidenceFile',
  'evidenceValidator', 'requireNode', 'baseRef', 'maxMin', 'trainMaxMin', 'pollSec', 'provider', 'providerOptions', 'enabled', 'user', 'train'];

function expand(p, home) { return typeof p === 'string' && p.startsWith('~/') ? path.join(home, p.slice(2)) : p; }

/** The merged, checked remote configuration, or { enabled: false, why } when there is none.
 * With `unpinned`, the host key and the policy pin may be missing (`remote provision-gce`).
 * `root` is the directory relative paths (evidenceValidator, provider) resolve against:
 * the checkout that holds the config, never a candidate's worktree. */
export function remoteConfig({ repo = null, root = process.cwd(), env = process.env, home = os.homedir(), unpinned = false } = {}) {
  const userPath = userRemoteConfigPath(env, home);
  let user = {};
  if (fs.existsSync(userPath)) user = JSON.parse(fs.readFileSync(userPath, 'utf8'));
  const fromEnv = Object.fromEntries(Object.entries({
    host: env.TRACEGATE_REMOTE_HOST, publicHostKey: env.TRACEGATE_REMOTE_HOST_KEY, identityFile: env.TRACEGATE_REMOTE_KEY,
    runnerId: env.TRACEGATE_REMOTE_RUNNER, policySha256: env.TRACEGATE_REMOTE_POLICY, provider: env.TRACEGATE_REMOTE_PROVIDER,
  }).filter(([, v]) => v !== undefined && v !== ''));
  const merged = { ...(repo ?? {}), ...user, ...fromEnv };
  for (const k of Object.keys(merged)) if (!KEYS.includes(k)) throw new Error(`remote config: unknown key "${k}" (known: ${KEYS.join(', ')})`);
  if (env.TRACEGATE_REMOTE === 'off' || merged.enabled === false) return { enabled: false, why: 'remote gate is off' };
  if (!repo && !Object.keys(user).length && !Object.keys(fromEnv).length) return { enabled: false, why: 'no remote config (tracegate.config.json "remote", ~/.config/tracegate/remote.json or TRACEGATE_REMOTE_*)' };
  const num = (v, d, name) => { const n = v === undefined ? d : Number(v); if (!(n > 0)) throw new Error(`remote config: ${name} must be a positive number`); return n; };
  const out = {
    enabled: true,
    host: merged.host ?? null,
    runnerId: merged.runnerId, publicHostKey: merged.publicHostKey,
    identityFile: expand(merged.identityFile, home), policySha256: merged.policySha256,
    gate: normalizeGateSpec({ install: merged.install ?? [], command: merged.gate, evidenceFile: merged.evidenceFile ?? null, jobs: merged.jobs }),
    evidenceValidator: merged.evidenceValidator ? path.resolve(root, expand(merged.evidenceValidator, home)) : null,
    requireNode: merged.requireNode ?? null,
    baseRef: merged.baseRef ?? 'refs/remotes/origin/main',
    maxMin: num(merged.maxMin, 180, 'maxMin'), trainMaxMin: num(merged.trainMaxMin, 75, 'trainMaxMin'),
    pollSec: num(merged.pollSec, 30, 'pollSec'),
    provider: merged.provider ?? null, providerOptions: merged.providerOptions ?? {},
    user: merged.user ?? null, root,
    sources: [repo ? 'tracegate.config.json' : null, Object.keys(user).length ? userPath : null, Object.keys(fromEnv).length ? 'env' : null].filter(Boolean),
  };
  // `unpinned`: provisioning a host comes before its key and pin are known.
  for (const k of unpinned ? ['runnerId', 'identityFile'] : ['runnerId', 'publicHostKey', 'identityFile', 'policySha256']) {
    if (typeof out[k] !== 'string' || !out[k]) throw new Error(`remote config: "${k}" is required`);
  }
  if (!out.provider && !out.host) throw new Error('remote config: "host" (user@host[:port]) is required for the static SSH host');
  return out;
}

/** Providers this package ships, by name (docs/remote-gate.md). */
export const BUILT_IN_PROVIDERS = Object.freeze({
  command: './remote/providers/command.mjs',
  gce: './remote/providers/gce.mjs',
  aws: './remote/providers/aws.mjs',
  azure: './remote/providers/azure.mjs',
});

/** The provider: "static", a built-in name ("command", "gce", "aws", "azure"), or a module (path relative to the
 * config's checkout, or a package name) whose default export or `createProvider` is
 * a function (options, config) → provider. Default: the built-in static SSH host. */
export async function loadProvider(cfg) {
  if (!cfg.provider || cfg.provider === 'static') return staticProvider(cfg.host);
  // A built-in cloud provider is imported only when named: the static path stays cloud-free.
  const builtIn = Object.hasOwn(BUILT_IN_PROVIDERS, cfg.provider) ? BUILT_IN_PROVIDERS[cfg.provider] : null;
  const spec = builtIn ? new URL(builtIn, import.meta.url).href : cfg.provider.startsWith('.') || path.isAbsolute(cfg.provider) ? pathToFileURL(path.resolve(cfg.root, cfg.provider)).href : cfg.provider;
  const mod = await import(spec);
  const make = mod.createProvider ?? mod.default;
  if (typeof make !== 'function') throw new Error(`remote provider ${cfg.provider}: export createProvider(options, config) or a default function`);
  const provider = await make(cfg.providerOptions, cfg);
  if (!provider || typeof provider.reach !== 'function') throw new Error(`remote provider ${cfg.provider}: the provider has no reach()`);
  return provider;
}

/** The project's local evidence check, if it names one. */
export async function loadEvidenceValidator(cfg) {
  if (!cfg.evidenceValidator) return null;
  const mod = await import(pathToFileURL(cfg.evidenceValidator).href);
  const fn = mod.validateEvidence ?? mod.default;
  if (typeof fn !== 'function') throw new Error(`remote evidenceValidator ${cfg.evidenceValidator}: export validateEvidence({ evidence, request, result })`);
  return fn;
}
