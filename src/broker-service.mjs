// `tracegate broker install | uninstall | status` — the broker as a per-user background
// service: a launchd agent on macOS, a systemd --user service on Linux. No sudo: every
// file is under the user's home, and only the user's own service manager is asked.
//
// Without it the broker is started on demand by the first client that needs it (client.mjs
// autostart) and exits after `broker.idleMinutes` with nothing to do. As a service it
// starts at login, never idles out (TRACEGATE_BROKER_IDLE_MIN=0), and is restarted if it
// stops: `tracegate broker stop` then means "restart with the installed code", and
// `uninstall` is how to stop it for good.
//
// Conventions follow `tracegate daemon install` (src/daemon.mjs): the same carried
// environment (the scheduler starts services with none of its own), the same plist and
// unit style, `--print` and `--no-load`, and `launchctl load -w` / `systemctl --user`.
//
// ONE SERVICE PER BROKER SOCKET. With the default machine scope that is one per user and
// host, named `dev.tracegate.broker`. A ledger-scoped broker, or one at an explicit
// TRACEGATE_BROKER_DIR / TRACEGATE_BROKER_SOCKET, gets its own name, keyed by its socket.
// The service runs in the repository it was installed from, so that repo's
// `broker` config is the one in force (the first broker to start reads its own repo's
// config: src/broker/paths.mjs).
//
// Idempotent: installing again with the same result changes nothing; a changed unit is
// rewritten and reloaded. Uninstalling what is not installed is not an error.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_DIR } from './config.mjs';
import { carriedEnv } from './daemon.mjs';

const MAIN = path.join(TOOL_DIR, 'src', 'broker', 'main.mjs');
const RESTART_S = 60;

/** The broker's socket, directory and scope, as clients in this environment would find them. */
async function brokerWhere() {
  const p = await import('./broker/paths.mjs');
  return { socket: p.socketPath(), dir: p.brokerDir(), scope: p.brokerScope() };
}

/** What the service needs that a service manager will not pass: daemon's set, plus the host name and PATH. */
export function serviceEnv(env = process.env) {
  const out = carriedEnv(env);
  // The host name is in the broker's directory and socket name: a broker started under
  // another name listens where these clients never look.
  if (env.TRACEGATE_HOST) out.TRACEGATE_HOST = String(env.TRACEGATE_HOST);
  // The broker runs `ps`, `vm_stat`, `sysctl` and any advisor command through PATH.
  if (env.PATH) out.PATH = String(env.PATH);
  out.TRACEGATE_BROKER_IDLE_MIN = '0'; // a service does not idle out
  return out;
}

/** The unit name: `dev.tracegate.broker` for the default machine broker, else keyed by its socket. */
export function serviceName(where, env = process.env) {
  const plain = where.scope === 'machine' && !env.TRACEGATE_BROKER_DIR && !env.TRACEGATE_BROKER_SOCKET;
  return plain ? 'dev.tracegate.broker' : `dev.tracegate.broker.${crypto.createHash('sha256').update(where.socket).digest('hex').slice(0, 10)}`;
}

/**
 * The service files: { name, platform, files: [{ path, text }], load, unload, probe }, or
 * { unsupported } on a platform with neither launchd nor systemd. Pure: writes nothing.
 * Options: home, platform, env, cwd, where (for tests).
 */
export async function serviceFiles(o = {}) {
  const platform = o.platform ?? process.platform;
  const home = o.home ?? os.homedir();
  const env = o.env ?? process.env;
  const where = o.where ?? await brokerWhere();
  const vars = serviceEnv(env);
  const name = serviceName(where, env);
  const cwd = o.cwd ?? process.cwd();
  const logFile = path.join(where.dir, 'service.log');
  const args = [o.node ?? process.execPath, MAIN, 'serve'];
  if (platform === 'darwin') {
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const plist = path.join(home, 'Library', 'LaunchAgents', `${name}.plist`);
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(name)}</string>
  <key>ProgramArguments</key>
  <array>${args.map((a) => `<string>${esc(a)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${esc(cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(vars).map(([k, v]) => `<key>${esc(k)}</key><string>${esc(v)}</string>`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>${RESTART_S}</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${esc(logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(logFile)}</string>
</dict>
</plist>
`;
    return {
      name, platform, where, logFile, files: [{ path: plist, text }],
      load: [['launchctl', 'load', '-w', plist]], unload: [['launchctl', 'unload', '-w', plist]], probe: ['launchctl', 'list', name],
    };
  }
  if (platform === 'linux') {
    const unit = path.join(home, '.config', 'systemd', 'user', `${name}.service`);
    const q = (s) => `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`;
    const text = `[Unit]\nDescription=Tracegate broker (one queue for this machine's CI work)\n\n[Service]\nType=simple\nWorkingDirectory=${cwd}\n${Object.entries(vars).map(([k, v]) => `Environment=${q(`${k}=${v}`)}\n`).join('')}ExecStart=${args.map(q).join(' ')}\nRestart=always\nRestartSec=${RESTART_S}\nStandardOutput=append:${logFile}\nStandardError=append:${logFile}\n\n[Install]\nWantedBy=default.target\n`;
    return {
      name, platform, where, logFile, files: [{ path: unit, text }],
      load: [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', `${name}.service`]],
      unload: [['systemctl', '--user', 'disable', '--now', `${name}.service`]], probe: ['systemctl', '--user', 'is-active', '--quiet', `${name}.service`],
    };
  }
  return { unsupported: platform, name, where };
}

const UNSUPPORTED = (p) => `tracegate broker: installing a service is unsupported on ${p} (launchd on macOS and systemd --user on Linux only). Run \`tracegate broker serve\` from your own service manager, or let clients start the broker on demand.`;

/** `tracegate broker install|uninstall|status`. Returns an exit code. */
export async function brokerService(sub, o = {}) {
  const u = await serviceFiles(o);
  const say = (m) => console.log(`tracegate broker: ${m}`);
  const run = o.spawn ?? ((c) => spawnSync(c[0], c.slice(1), { stdio: 'inherit' }));
  if (sub === 'status') {
    const installed = !u.unsupported && u.files.every((f) => fs.existsSync(f.path));
    let loaded = null;
    if (installed && !o['no-probe']) { const r = (o.spawn ?? ((c) => spawnSync(c[0], c.slice(1), { stdio: 'ignore' })))(u.probe); loaded = r.error ? null : r.status === 0; }
    let live = null;
    try { live = await (await import('./broker/client.mjs')).call({ op: 'status' }, { autostart: false }); } catch { /* not running */ }
    const s = { platform: process.platform, supported: !u.unsupported, installed, unit: u.name, loaded, files: u.files?.map((f) => f.path) ?? [], socket: u.where.socket, scope: u.where.scope,
      running: live ? { pid: live.pid, version: live.version ?? null, protocol: live.protocol ?? 1, startedBy: live.startedBy?.repo ?? null } : null };
    if (o.json) { console.log(JSON.stringify(s, null, 2)); return 0; }
    say(`service ${u.unsupported ? `unsupported on ${u.unsupported}` : installed ? `installed (${u.name}${loaded === true ? ', loaded' : loaded === false ? ', NOT loaded' : ''})` : 'not installed (tracegate broker install)'}`);
    say(live ? `running: pid ${live.pid}${live.version ? `, ${live.version}` : ''}, ${u.where.scope} scope${live.startedBy?.repo ? `, started by ${live.startedBy.repo}` : ''}` : `not running (socket ${u.where.socket})`);
    return 0;
  }
  if (u.unsupported) { console.error(UNSUPPORTED(u.unsupported)); return 2; }
  if (sub === 'install') {
    if (o.print) { for (const f of u.files) console.log(`# ${f.path}\n${f.text}`); console.log(`# then: ${u.load.map((c) => c.join(' ')).join(' && ')}`); return 0; }
    if (/[\\/]_npx[\\/]/.test(MAIN)) console.error(`tracegate broker: warning: this copy is in npx's cache (${TOOL_DIR}), which npm may clear; install tracegate-ci into the project or globally and run install from there.`);
    const changed = u.files.filter((f) => { try { return fs.readFileSync(f.path, 'utf8') !== f.text; } catch { return true; } });
    const existed = u.files.some((f) => fs.existsSync(f.path));
    if (!changed.length) say(`${u.name} is already installed and unchanged (${u.files.map((f) => f.path).join(', ')})`);
    for (const f of changed) { fs.mkdirSync(path.dirname(f.path), { recursive: true }); fs.writeFileSync(f.path, f.text); say(`wrote ${f.path}`); }
    fs.mkdirSync(path.dirname(u.logFile), { recursive: true });
    if (o['no-load']) { if (changed.length) say(`not loaded (--no-load); load with: ${u.load.map((c) => c.join(' ')).join(' && ')}`); return 0; }
    if (!changed.length) return 0;
    if (existed) for (const c of u.unload) run(c); // a changed unit: reload it
    for (const c of u.load) { const r = run(c); if (r.status !== 0) { console.error(`tracegate broker: ${c.join(' ')} failed`); return 1; } }
    say(`${u.name} serves ${u.where.socket}; restarts if it stops; log ${u.logFile}`);
    return 0;
  }
  if (sub === 'uninstall') {
    const present = u.files.filter((f) => fs.existsSync(f.path));
    if (!present.length) { say(`${u.name} is not installed — nothing to do.`); return 0; }
    if (!o['no-load']) for (const c of u.unload) run(c);
    for (const f of present) { fs.rmSync(f.path); say(`removed ${f.path}`); }
    if (u.platform === 'linux' && !o['no-load']) run(['systemctl', '--user', 'daemon-reload']);
    return 0;
  }
  throw new Error('broker: serve | stop | install [--print] [--no-load] | uninstall [--no-load] | status [--json]');
}
