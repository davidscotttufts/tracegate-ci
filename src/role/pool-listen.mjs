// `tracegate pool listen`: keep this machine present in the pool. One process per machine.
//
// Every `--every` seconds (default 12) it
//   - writes this machine's presence to the bus, `<bus>/presence/<host>.json` (its own file
//     only): host, time, pid, interval, its pool capabilities, the tracegate version and the
//     projects it deploys. A reader counts it online while it is under 3 intervals old; a
//     clean stop writes `stoppedAt`, so it reads offline at once. `tracegate pool who` lists them.
//   - copies new bus events to a local spool, `<stateDir>/bus-spool.jsonl`, one JSON line each,
//     so agents and tools on this machine read notes without a network call.
//
// On a deploy device (a ~/.config/tracegate/deploy.json), it also answers deploy requests: it
// runs the SAME poller as `tracegate deploy listen` (src/deploy/listen.mjs deployPoller), on that
// config's own pollSec, with its own memory in the deploy stateDir. The two readers share one
// in-process cache, so each bus event is read once. A deploy lock in the deploy stateDir makes
// exactly one process on the device answer requests: whichever of `deploy listen` and `pool
// listen` starts first; the other keeps presence only and says why. Presence keeps beating
// while a deploy runs: the beat is a timer, and the deploy is awaited, not blocking.
//
// A second `pool listen` on the same machine exits 0 at once (a lock in the pool state dir),
// so a service manager restarting it, or a person running it by hand beside the service, is
// harmless. A stop (SIGINT, SIGTERM, and on Windows Ctrl+C, Ctrl+Break or closing the window)
// lets a running deploy finish under its own grace rules, writes the final presence, and
// removes only this process's own lock files. Nothing shared is deleted.
//
// Where the bus is: deploy.json's "bus", else the repository's tracegate.config.json, else
// TRACEGATE_BUS, else --bus. The installed service has it written into its environment.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import * as busApi from '../bus.mjs';
import { TOOL_DIR } from '../config.mjs';
import { instanceLock } from '../instance-lock.mjs';
import { applyMachineEnv, loadDeployConfig } from '../deploy/config.mjs';
import { deployLock, deployPoller } from '../deploy/listen.mjs';
import { poolAllows } from '../deploy/run.mjs';
import { STATE_EXIT, seenEvents } from '../deploy/state.mjs';
import { guardStore, settings, storeOf } from './index.mjs';
import { POOL_KEY, deviceOf, normalize } from './pool.mjs';
import { carryOut, findOnPath, servicePlan } from './pool-service.mjs';

export const DEFAULT_EVERY_S = 12;
const SPOOL_KEEP = 2000;
const SPOOL_MAX_BYTES = 2 * 1024 * 1024;
const CAPS_REFRESH_MS = 10 * 60_000;

/** This machine's pool state dir: TRACEGATE_POOL_STATE, else the platform's per-user state dir. */
export function poolStateDir({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  if (env.TRACEGATE_POOL_STATE) return env.TRACEGATE_POOL_STATE;
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), 'tracegate', 'pool');
  return path.posix.join(env.XDG_STATE_HOME || path.posix.join(home, '.local', 'state'), 'tracegate', 'pool');
}

const version = () => { try { return JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'package.json'), 'utf8')).version; } catch { return null; } };

/** Append events to the spool, and keep it to the last SPOOL_KEEP lines once it passes SPOOL_MAX_BYTES. */
export function appendSpool(file, events) {
  if (!events.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  let size = 0; try { size = fs.statSync(file).size; } catch { return; }
  if (size <= SPOOL_MAX_BYTES) return;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-SPOOL_KEEP);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, lines.map((l) => `${l}\n`).join(''));
  fs.renameSync(tmp, file);
}

/** This device's capabilities in the pool record, or undefined (no store, not registered). */
function capabilitiesOf(host) {
  try {
    const s = settings();
    if (!s.url) return undefined;
    const pool = normalize(guardStore(() => storeOf({}, s).read(POOL_KEY)).data);
    const d = deviceOf(pool, host);
    return d ? (Array.isArray(d.capabilities) ? d.capabilities : []) : undefined;
  } catch { return undefined; }
}

/** The machine's deploy config, applied to this process's environment (bus, role store, host). */
function machineConfig(log) {
  let cfg = null;
  try { cfg = loadDeployConfig({ required: false }); } catch (e) { log(`deploy.json: ${e.message}; this listener keeps presence only`); }
  if (cfg) applyMachineEnv(cfg);
  return cfg;
}

/**
 * The listener. `deps` is for tests: { stateDir, signals (an EventEmitter in place of process),
 * log, runDeploy }. With o.once: one beat, one spool pass and one deploy poll, then a clean stop.
 */
export async function poolListen(o = {}, deps = {}) {
  const log = deps.log ?? ((m) => process.stderr.write(`${new Date().toISOString()} tracegate pool listen: ${m}\n`));
  if (o.bus && o.bus !== true) process.env.TRACEGATE_BUS = String(o.bus);
  const cfg = machineConfig(log);
  const dir = deps.stateDir ?? poolStateDir();
  const lock = instanceLock(path.join(dir, 'listen.lock'));
  if (!lock.ok) { console.log(`tracegate pool listen: already running on this machine (pid ${lock.holder?.pid ?? '?'}); nothing to do`); return 0; }
  const everyS = Number(o.every) > 0 ? Number(o.every) : DEFAULT_EVERY_S;
  const host = settings().host;
  const cache = new Map();
  let caps = capabilitiesOf(host); let capsAt = Date.now();
  let lastWhy = ''; let lastWhyAt = 0;
  const quietLog = (why) => { if (why !== lastWhy || Date.now() - lastWhyAt > 10 * 60_000) { log(why); lastWhy = why; lastWhyAt = Date.now(); } };

  // The deploy side: only on a deploy device the pool allows, and only if no other process
  // on this device already answers its requests.
  let poller = null; let dlock = null;
  if (cfg) {
    let allowed; try { allowed = poolAllows(host); } catch (e) { allowed = { ok: false, why: e.message }; }
    if (!allowed.ok) log(`deploy requests not answered here: ${allowed.why}`);
    else {
      dlock = deployLock(cfg);
      if (!dlock.ok) { log(`deploy requests on this device are answered by pid ${dlock.holder?.pid ?? '?'}; this listener keeps presence only`); dlock = null; }
      else {
        try { poller = deployPoller({ cfg, host, log, o, cache, run: deps.runDeploy }); }
        catch (e) { log(e.message); dlock.release(); lock.release(); return e.exitCode ?? STATE_EXIT; }
      }
    }
  }

  let seen;
  try { seen = seenEvents({ stateDir: dir }); } catch (e) { log(`${e.message}; the spool is off until it is fixed`); seen = null; }
  const spoolFile = path.join(dir, 'bus-spool.jsonl');
  const presence = (extra = {}) => ({ listener: { pid: process.pid, everyS }, capabilities: caps, version: version(), deploys: cfg ? Object.keys(cfg.projects) : undefined, ...extra });

  const pass = () => {
    if (Date.now() - capsAt > CAPS_REFRESH_MS) { caps = capabilitiesOf(host); capsAt = Date.now(); }
    const w = busApi.writePresence(presence());
    if (!w.ok) quietLog(w.why === 'off' ? 'no bus configured: set "bus" in deploy.json or tracegate.config.json, TRACEGATE_BUS, or --bus' : `bus: presence not written (${w.why})`);
    if (!seen || !w.ok) return;
    if (seen.first) { const s = busApi.eventsSince(seen, { max: 0 }); if (s.ok) { for (const n of s.all) seen.add(n); seen.save(); } return; }
    const s = busApi.eventsSince(seen, { max: 200, cache });
    if (!s.ok) { quietLog(`bus: events not read (${s.why})`); return; }
    const got = [];
    for (const e of s.events) { if (e.failed) continue; seen.add(e.name); if (e.data) got.push({ name: e.name, ...e.data }); }
    appendSpool(spoolFile, got);
    seen.save();
  };

  const signals = deps.signals ?? process;
  const stopper = new AbortController();
  let code = 0;
  const onStop = () => stopper.abort();
  const SIGS = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'];
  for (const s of SIGS) signals.on(s, onStop);
  log(`listening as ${host}: presence every ${everyS} s on ${busApi.busUrl() ?? '(no bus yet)'}${poller ? `; deploy requests for ${Object.keys(cfg.projects).join(', ')} every ${cfg.pollSec} s` : ''}`);
  try {
    pass();
    if (o.once) { if (poller) code = (await poller.tick()) || 0; return code; }
    const timer = setInterval(pass, everyS * 1000);
    const deployLoop = poller ? (async () => {
      while (!stopper.signal.aborted) {
        if (await poller.tick() === STATE_EXIT) { code = STATE_EXIT; stopper.abort(); break; }
        try { await delay(cfg.pollSec * 1000, undefined, { signal: stopper.signal }); } catch { break; }
      }
    })() : Promise.resolve();
    await new Promise((resolve) => (stopper.signal.aborted ? resolve() : stopper.signal.addEventListener('abort', resolve, { once: true })));
    clearInterval(timer);
    await deployLoop; // a deploy in flight finishes first (run.mjs handles its own grace)
    return code;
  } finally {
    for (const s of SIGS) signals.off(s, onStop);
    busApi.writePresence(presence({ listener: null, stoppedAt: new Date().toISOString() }));
    dlock?.release();
    lock.release();
  }
}

// ── who ──────────────────────────────────────────────────────────────────────
const age = (s) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);

/** Every device: registered in the pool, seen on the bus, or both. */
export function whoRows(presences, pool) {
  const rows = new Map();
  for (const p of presences) rows.set(p.host.toLowerCase(), { name: p.host, seen: p, registered: null });
  for (const [name, d] of Object.entries(pool?.devices ?? {})) {
    const k = name.toLowerCase();
    const r = rows.get(k) ?? { name, seen: null };
    r.registered = d; rows.set(k, r);
  }
  return [...rows.values()].map((r) => ({
    name: r.name,
    state: r.seen ? (r.seen.online ? 'online' : r.seen.stoppedAt ? 'stopped' : 'stale') : 'never seen',
    lastSeenS: r.seen ? r.seen.ageS : null,
    capabilities: r.registered?.capabilities ?? r.seen?.capabilities ?? null,
    registered: !!r.registered,
    version: r.seen?.version ?? null,
  })).sort((a, b) => (a.state !== 'online') - (b.state !== 'online') || a.name.localeCompare(b.name));
}

export function who(o = {}) {
  const r = busApi.readPresences();
  let pool = null; try { const s = settings(); if (s.url) pool = normalize(guardStore(() => storeOf({}, s).read(POOL_KEY)).data); } catch { /* the bus alone */ }
  if (!r.ok && !pool) { console.log(`tracegate pool who: ${r.why === 'off' ? 'no bus configured, and no role store' : `bus unavailable (${r.why})`}`); return 0; }
  const rows = whoRows(r.ok ? r.presences : [], pool);
  if (o.json) { console.log(JSON.stringify({ bus: r.ok ? r.url : null, devices: rows }, null, 2)); return 0; }
  console.log(`pool devices (bus ${r.ok ? r.url : `unavailable: ${r.why}`})`);
  if (!rows.length) console.log('  none yet: run `tracegate pool listen` (or `--install` it) on each machine');
  for (const d of rows) console.log(`  ${d.name.padEnd(24)} ${d.state.padEnd(10)} ${d.lastSeenS === null ? '' : `seen ${age(d.lastSeenS)} ago`.padEnd(16)} ${(d.capabilities?.join(',') || (d.registered ? 'none' : 'not registered')).padEnd(14)} ${d.version ?? ''}`.trimEnd());
  return 0;
}

// ── the service ──────────────────────────────────────────────────────────────
/** The environment the installed service gets: the bus, role store and host resolved now,
 *  and a PATH holding node and gcloud as found now. Refuses without a bus. */
export function serviceEnv({ env = process.env, platform = process.platform, exists = fs.existsSync, node = process.execPath, bus = busApi.busUrl(), s = settings() } = {}) {
  if (!bus) throw new Error('no bus to listen on: set "bus" in deploy.json or tracegate.config.json, TRACEGATE_BUS, or pass --bus <url>');
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;
  const gcloudDir = env.TRACEGATE_GCLOUD ? P.dirname(env.TRACEGATE_GCLOUD) : findOnPath('gcloud', { env, platform, exists });
  const base = win ? [] : ['/usr/local/bin', '/usr/bin', '/bin'];
  const dirs = [...new Set([P.dirname(node), gcloudDir, ...base].filter(Boolean))];
  const out = { TRACEGATE_BUS: bus, TRACEGATE_HOST: s.host };
  if (s.url) out.TRACEGATE_ROLES_STORE = s.url;
  for (const k of ['TRACEGATE_DEPLOY_CONFIG', 'TRACEGATE_GCLOUD', 'TRACEGATE_POOL_STATE']) if (env[k]) out[k] = env[k];
  if (win) { const sysroot = env.SystemRoot || 'C:\\Windows'; out.PATH = [...dirs, P.join(sysroot, 'System32'), sysroot].join(';'); }
  else out.PATH = dirs.join(':');
  return out;
}

/** A stop timeout that never cuts a deploy short: its longest install + run + grace, plus 5 min. */
export function stopSecFor(cfg) {
  if (!cfg) return 30;
  const longest = Math.max(30 + 90 + 30, ...Object.values(cfg.projects).map((p) => p.installMaxMin + p.maxMin + p.stopGraceMin));
  return Math.ceil(longest * 60 + 300);
}

export function serviceCli(action, o = {}, d = {}) {
  const log = (m) => console.error(`tracegate pool listen: ${m}`);
  if (o.bus && o.bus !== true) process.env.TRACEGATE_BUS = String(o.bus);
  const cfg = machineConfig(log);
  const platform = d.platform ?? process.platform;
  const home = d.home ?? os.homedir();
  const stateDir = d.stateDir ?? poolStateDir({ home, platform });
  let env;
  try { env = action === 'install' ? serviceEnv({ platform }) : {}; } catch (e) { console.error(`tracegate pool listen: ${e.message}`); return 2; }
  const plan = servicePlan({ platform, home, uid: d.uid ?? process.getuid?.() ?? 0, node: d.node ?? process.execPath, cli: d.cli ?? path.join(TOOL_DIR, 'src', 'cli.mjs'), env, stateDir, stopSec: stopSecFor(cfg), appData: process.env.APPDATA, configHome: process.env.XDG_CONFIG_HOME });
  const real = {
    run: (argv) => spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', windowsHide: true }),
    write: (f, c) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c); },
    remove: (f) => fs.rmSync(f, { force: true }),
    exists: (f) => fs.existsSync(f),
    print: (l) => console.log(l),
    // The service's loop is told to stop first (launchd bootout, systemctl stop, the stop file);
    // a listener still running (started by hand, or the Windows loop's current run) is asked to stop.
    stopRunning: () => {
      let pid = null; try { pid = JSON.parse(fs.readFileSync(path.join(stateDir, 'listen.lock'), 'utf8')).pid; } catch { return; }
      if (!Number.isInteger(pid)) return;
      // /F without /T: the listener only. A deploy it started (no process groups on Windows)
      // runs on to its own end; the stop file keeps the loop from starting the listener again.
      if (platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true });
      else { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
    },
  };
  // launchd and systemd write the log but do not make its directory.
  if (action === 'install' && !o['dry-run'] && !d.deps) fs.mkdirSync(stateDir, { recursive: true });
  return carryOut(action, plan, { ...real, ...d.deps }, { dryRun: !!o['dry-run'] });
}
