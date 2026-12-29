/** Remote gate: reach the worker through a PROVIDER, then gate over plain SSH.
 *
 * A provider answers one question before any connection: "is the host up, and
 * where is it?". The built-in provider is a STATIC host (`user@host[:port]`, an
 * always-on Linux box or a WSL2 distro): nothing to start, and no cloud call of
 * any kind. A cloud provider (a plugin, see docs/remote-gate.md) may read a
 * disabled flag, start a stopped instance, or open a relay to 127.0.0.1, and hands
 * back a literal host:port. Whatever it returns, SSH still connects to that
 * literal address with the ONE pinned Ed25519 host key, ProxyCommand=none and
 * the dedicated identity (ssh.mjs). A key that is not the pinned one is refused
 * at once. A host that does not answer within the bound is a FALLBACK (gate
 * locally), never a stall and never a red.
 *
 * Provider interface (every member but `reach` optional):
 *   name                         a short word for logs ("static", "gce", …)
 *   planned() -> { host, port, user? }
 *                                the address, when it is known before any call: it is
 *                                checked against every SSH-plan rule before anything else
 *   disabled(ctx) -> string|null a reason to fall back without touching the host
 *                                (a budget stop's flag, a maintenance switch)
 *   start(ctx)                   make sure the host is up (start a stopped VM);
 *                                throwing is a fallback
 *   reach(ctx) -> { host, port, user?, close?() } | { fallback: reason }
 *                                where to connect; `close` ends a relay it opened
 *   boundMs                      the bound for reach + SSH readiness (default: the
 *                                static reach bound, 30 s; a VM that boots needs more)
 *   ctx = { config, log, left() } — left(): milliseconds before the bound expires.
 */
import assert from 'node:assert/strict';
import { connect as tcpConnect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { remoteGateControl, runRemoteGate, sshConnector, WORKER_EXIT } from './controller.mjs';
import { pinnedHostKey, remoteGateSshPlan } from './ssh.mjs';

export const STATIC_REACH_MS = 30_000;
export const HOST_KEY_MISMATCH = /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .* has changed/i;

/** `user@host[:port]` → { user, host, port }. The account and host rules are the
 * SSH plan's own (ssh.mjs re-checks them); this only splits. */
export function parseStaticHost(spec) {
  assert.equal(typeof spec, 'string', 'static host must be a string');
  const m = /^([a-z_][a-z0-9_-]{0,31})@([A-Za-z0-9.-]{1,253})(?::([0-9]{1,5}))?$/.exec(spec);
  assert(m, 'static host must be user@host[:port]');
  const port = m[3] === undefined ? 22 : Number(m[3]);
  assert(port >= 1 && port <= 65535, 'static host port');
  return { user: m[1], host: m[2], port };
}

export function assertRunnerConfig(config) {
  assert(config && typeof config === 'object', 'remote config');
  for (const k of ['runnerId', 'policySha256', 'publicHostKey', 'identityFile']) {
    assert.equal(typeof config[k], 'string', `remote config ${k}`);
  }
  return config;
}

/** The reach bound: STATIC_REACH_MS, or lower (tests) via TRACEGATE_REMOTE_REACH_MS.
 * It can never be raised past 30 s for a static host. */
export function reachBoundMs(env = process.env) {
  const v = Number(env.TRACEGATE_REMOTE_REACH_MS);
  return Number.isFinite(v) && v > 0 ? Math.min(v, STATIC_REACH_MS) : STATIC_REACH_MS;
}

export function tcpReachable(host, port, ms) {
  return new Promise(resolve => {
    const s = tcpConnect({ host, port });
    const done = err => { clearTimeout(t); s.destroy(); resolve(err); };
    const t = setTimeout(() => done('timed out'), ms);
    s.once('connect', () => done(null));
    s.once('error', e => done(e.code ?? e.message));
  });
}

/** The built-in provider: a fixed SSH host. TCP first (cheap, and bounded even when
 * the network drops packets silently); no cloud call at all. */
export function staticProvider(hostSpec) {
  return {
    name: 'static',
    planned: () => parseStaticHost(hostSpec),
    async reach({ left }) {
      const { user, host, port } = parseStaticHost(hostSpec);
      for (let lastErr = null; ;) {
        const remaining = left();
        if (remaining <= 0) return { fallback: `remote gate host unreachable (${host}:${port}: ${lastErr ?? 'no answer'})` };
        lastErr = await tcpReachable(host, port, Math.min(5000, remaining));
        if (lastErr === null) return { host, port, user };
        if (left() > 0) await delay(Math.min(2000, Math.max(0, left())));
      }
    },
  };
}

/** Gate a candidate on the provider's host. Same outcomes as runRemoteGate, plus
 * `runner` (the runnerId) and `provider` so a train can say where the gate ran.
 * `config` holds the pins: { runnerId, policySha256, publicHostKey, identityFile, user? }. */
export async function runRemoteGateOnHost({ config, provider, reachMs = STATIC_REACH_MS, log = () => {}, ...gate }) {
  const runner = config?.runnerId;
  const name = provider?.name ?? 'provider';
  const fallback = reason => ({ verdict: 'fallback', reason, runner, provider: name });
  let pins;
  try {
    assertRunnerConfig(config);
    assert(provider && typeof provider.reach === 'function', 'a provider needs reach()');
    pins = { runnerId: config.runnerId, policySha256: config.policySha256, publicHostKey: config.publicHostKey,
      hostKey: pinnedHostKey(config.publicHostKey), identityFile: config.identityFile };
    // A host known up front meets every SSH-plan rule (no root account, a literal
    // host, …) before any connection, cloud call or provider hook.
    const planned = provider.planned?.();
    if (planned) remoteGateSshPlan({ ...pins, user: planned.user ?? config.user, host: planned.host, port: planned.port }, '/dev/null');
  } catch (error) { return fallback(`remote config invalid: ${error.message}`); }
  const bound = Number.isSafeInteger(provider.boundMs) && provider.boundMs > 0 ? provider.boundMs : reachMs;
  const began = performance.now();
  const left = () => bound - (performance.now() - began);
  const ctx = { config, log, left };

  try {
    const off = await provider.disabled?.(ctx);
    if (off) return fallback(`remote gate disabled (${String(off).slice(0, 80)})`);
  } catch (error) { return fallback(`remote gate host unreadable: ${error.message}`); }
  try { await provider.start?.(ctx); } catch (error) { return fallback(`remote gate host would not start: ${error.message}`); }
  let at;
  try { at = await provider.reach(ctx); } catch (error) { return fallback(`remote gate host unreachable: ${error.message}`); }
  if (!at || at.fallback) return fallback(at?.fallback ?? 'remote gate host unreachable');
  try {
    let trust;
    try {
      trust = { ...pins, user: at.user ?? config.user, host: at.host, port: at.port };
      remoteGateSshPlan(trust, '/dev/null'); // every SSH-plan rule (no root account, a literal host, …) before any connection
    } catch (error) { return fallback(`remote host invalid: ${error.message}`); }
    const where = `${trust.host}:${trust.port}`;

    // SSH: the pinned key and our identity, through a harmless control call. Each
    // probe races the same deadline; on expiry its ssh is killed, so nothing lingers.
    const live = new Set();
    const base = sshConnector({ trust, privateDir: gate.workRoot });
    const probeConnect = () => { const c = base(); live.add(c); c.exit.finally(() => live.delete(c)); return c; };
    for (;;) {
      const remaining = left();
      if (remaining <= 0) return fallback(`remote gate host did not answer SSH in time (${where})`);
      const timer = new AbortController();
      const probe = await Promise.race([
        remoteGateControl({ connect: probeConnect, operation: 'status', spoolRoot: gate.workRoot, requestBytes: Buffer.from('{}') })
          .catch(() => ({ code: WORKER_EXIT.ssh })),
        delay(remaining, { timedOut: true }, { signal: timer.signal }).catch(() => null),
      ]);
      timer.abort();
      if (probe?.timedOut) {
        for (const c of live) c.kill?.();
        return fallback(`remote gate host did not answer SSH in time (${where})`);
      }
      if (probe.code !== WORKER_EXIT.ssh) break;
      // A key that is not the pinned one is a security signal: stop at once.
      if (HOST_KEY_MISMATCH.test(probe.reason ?? '')) return fallback('remote gate host key mismatch');
      log(`${name} host ${where}: ssh not ready (${String(probe.reason ?? '').slice(0, 120)}); retrying`);
      if (left() > 0) await delay(Math.min(3000, Math.max(0, left())));
    }
    log(`${name} host ${where} (${runner}) is ready`);
    const outcome = await runRemoteGate({ ...gate, trust, connect: sshConnector({ trust, privateDir: gate.workRoot }), log });
    return { ...outcome, runner, provider: name };
  } finally { try { at.close?.(); } catch { /* the relay is already gone */ } }
}
