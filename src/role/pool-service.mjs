// `tracegate pool listen --install | --uninstall | --status`: keep this machine's pool listener
// running, per user, with no administrator rights, on macOS, Linux and Windows.
//
//   macOS    a LaunchAgent, ~/Library/LaunchAgents/dev.tracegate.pool-listen.plist: started at
//            login (RunAtLoad), restarted when it exits (KeepAlive, at most once a minute),
//            loaded with `launchctl bootstrap gui/<uid>`.
//   Linux    a systemd user unit, ~/.config/systemd/user/tracegate-pool-listen.service
//            (Restart=always, RestartSec=60), `systemctl --user enable --now`. A machine nobody
//            logs in to needs `loginctl enable-linger` once; without a systemd user manager the
//            installer writes nothing and says what to do instead.
//   Windows  a Scheduled Task at logon for this user ("tracegate pool listen"), registered with
//            PowerShell's Register-ScheduledTask (restart on failure, no time limit), which runs
//            a hidden launcher (wscript, no console window) for a small .cmd that runs the
//            listener and starts it again a minute after it exits, until `--uninstall` leaves a
//            stop file. Where the task cannot be registered, the launcher goes in the user's
//            Startup folder instead: same loop, started at logon.
//
// Every path is absolute and resolved at install time (node, the CLI, gcloud), and the bus, the
// role store and the host name are written into the service's environment, so the listener finds
// the pool without a repository or a shell profile. Everything is planned as data first
// (servicePlan), so --dry-run prints exactly what --install would write and run, and the tests
// check each platform's files and commands without touching launchctl, systemctl or schtasks.
import path from 'node:path';

export const LABEL = 'dev.tracegate.pool-listen';
export const UNIT = 'tracegate-pool-listen.service';
export const TASK = 'tracegate pool listen';
const STARTUP_LAUNCHER = 'tracegate-pool-listen.vbs';

/** The directory on PATH that holds `name` (PATHEXT on Windows), or null. */
export function findOnPath(name, { env = process.env, platform = process.platform, exists }) {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const dirs = String(env[key] ?? '').split(win ? ';' : ':').filter(Boolean).map((d) => d.replace(/^"|"$/g, ''));
  const exts = win ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase()) : [''];
  for (const d of dirs) for (const e of exts) if (exists(p.join(d, name + e))) return d;
  return null;
}

// ── macOS ────────────────────────────────────────────────────────────────────
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function plist({ node, cli, env, logFile, home, stopSec }) {
  const envXml = Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(cli)}</string>
    <string>pool</string>
    <string>listen</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ExitTimeOut</key><integer>${stopSec}</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict>
</plist>
`;
}

// ── Linux ────────────────────────────────────────────────────────────────────
// Inside double quotes systemd takes \" and \\; % starts a specifier and $ a variable.
const sdq = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;

export function systemdUserUnit({ node, cli, env, logFile, stopSec }) {
  return `[Unit]
Description=tracegate pool listen (presence on the pool bus, and deploy requests when this machine deploys)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
${Object.entries(env).map(([k, v]) => `Environment=${sdq(`${k}=${v}`)}`).join('\n')}
ExecStart=${sdq(node)} ${sdq(cli)} pool listen
Restart=always
RestartSec=60
# A deploy in flight runs in its own process group and is not killed by a stop (KillMode=mixed):
# it may finish or roll back, within TimeoutStopSec.
KillMode=mixed
KillSignal=SIGTERM
TimeoutStopSec=${stopSec}
StandardOutput=append:${String(logFile).replace(/%/g, '%%')}
StandardError=append:${String(logFile).replace(/%/g, '%%')}

[Install]
WantedBy=default.target
`;
}

// ── Windows ──────────────────────────────────────────────────────────────────
// cmd.exe: `set "K=V"` keeps everything but %, which is doubled. A " cannot be passed at all.
const batchValue = (s) => { if (/["\r\n]/.test(String(s))) throw new Error(`cannot put ${JSON.stringify(s)} in a .cmd file (a quote or line break)`); return String(s).replace(/%/g, '%%'); };
/** A PowerShell single-quoted string: a ' inside is doubled. */
export const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

export function windowsLoop({ node, cli, env, logFile, stopFile }) {
  return ['@echo off',
    'rem tracegate pool listen: started hidden at logon; runs the listener and starts it again a',
    'rem minute after it exits, until `tracegate pool listen --uninstall` leaves the stop file.',
    ...Object.entries(env).map(([k, v]) => `set "${batchValue(k)}=${batchValue(v)}"`),
    ':loop',
    `if exist "${batchValue(stopFile)}" goto end`,
    `"${batchValue(node)}" "${batchValue(cli)}" pool listen >> "${batchValue(logFile)}" 2>&1`,
    `if exist "${batchValue(stopFile)}" goto end`,
    'timeout /t 60 /nobreak >nul',
    'goto loop',
    ':end',
    ''].join('\r\n');
}

/** wscript runs this with no window: 0 hides it, False does not wait. */
export const windowsLauncher = (cmdFile) => `CreateObject("WScript.Shell").Run """${String(cmdFile).replace(/"/g, '""')}""", 0, False\r\n`;

export function registerTaskScript(vbsFile) {
  return [
    '$ErrorActionPreference = \'Stop\'',
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
    `$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ${psq(`"${vbsFile}"`)}`,
    '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me',
    '$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited',
    '$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable',
    `Register-ScheduledTask -TaskName ${psq(TASK)} -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${psq(TASK)}`,
  ].join('\n');
}
const unregisterTaskScript = () => `Unregister-ScheduledTask -TaskName ${psq(TASK)} -Confirm:$false -ErrorAction SilentlyContinue`;
export const powershell = (script) => ({ argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], script });

// ── the plan ─────────────────────────────────────────────────────────────────
/**
 * What installing, removing and checking the service means on `platform`, as data:
 * { kind, files: [{ path, content }], install: [cmd], uninstall: [cmd], remove: [path],
 *   status: [cmd], fallback?, notes: [..] }, where a cmd is { argv, mayFail?, script? }.
 */
export function servicePlan({ platform = process.platform, home, uid, node, cli, env, stateDir, stopSec = 30, appData, configHome }) {
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;
  const logFile = P.join(stateDir, 'listen.log');
  if (platform === 'darwin') {
    const file = P.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
    const domain = `gui/${uid}`;
    return { kind: 'launchd', file, logFile,
      files: [{ path: file, content: plist({ node, cli, env, logFile, home, stopSec }) }],
      install: [{ argv: ['launchctl', 'bootout', `${domain}/${LABEL}`], mayFail: true }, { argv: ['launchctl', 'bootstrap', domain, file] }],
      uninstall: [{ argv: ['launchctl', 'bootout', `${domain}/${LABEL}`], mayFail: true }],
      remove: [file],
      status: [{ argv: ['launchctl', 'print', `${domain}/${LABEL}`], mayFail: true }],
      notes: [`logs: ${logFile}`] };
  }
  if (win) {
    const cmdFile = P.join(stateDir, 'pool-listen.cmd');
    const vbsFile = P.join(stateDir, 'pool-listen.vbs');
    const stopFile = P.join(stateDir, 'stop');
    const startup = P.join(appData ?? P.join(home, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', STARTUP_LAUNCHER);
    return { kind: 'schtasks', file: cmdFile, logFile, stopFile, startup,
      files: [{ path: cmdFile, content: windowsLoop({ node, cli, env, logFile, stopFile }) }, { path: vbsFile, content: windowsLauncher(cmdFile) }],
      clearStop: stopFile,
      install: [powershell(registerTaskScript(vbsFile))],
      // No task (a policy that refuses it): the same launcher from the Startup folder.
      fallback: { files: [{ path: startup, content: windowsLauncher(cmdFile) }], install: [{ argv: ['wscript.exe', vbsFile] }] },
      uninstall: [{ mayFail: true, ...powershell(unregisterTaskScript()) }],
      remove: [startup, cmdFile, vbsFile],
      status: [{ argv: ['schtasks', '/Query', '/TN', TASK, '/FO', 'LIST'], mayFail: true }],
      notes: [`logs: ${logFile}`] };
  }
  const file = P.join(configHome ?? P.join(home, '.config'), 'systemd', 'user', UNIT);
  return { kind: 'systemd', file, logFile,
    files: [{ path: file, content: systemdUserUnit({ node, cli, env, logFile, stopSec }) }],
    precheck: { argv: ['systemctl', '--user', 'show-environment'] },
    install: [{ argv: ['systemctl', '--user', 'daemon-reload'] }, { argv: ['systemctl', '--user', 'enable', '--now', UNIT] }],
    uninstall: [{ argv: ['systemctl', '--user', 'disable', '--now', UNIT], mayFail: true }],
    after: [{ argv: ['systemctl', '--user', 'daemon-reload'], mayFail: true }],
    remove: [file],
    status: [{ argv: ['systemctl', '--user', 'status', '--no-pager', UNIT], mayFail: true }],
    notes: [`logs: ${logFile}`, 'on a machine nobody logs in to, run once: loginctl enable-linger "$USER" (so the unit runs without a login session)'] };
}

const show = (c) => (c.script ? `${c.argv.slice(0, -1).join(' ')} <the PowerShell below>\n${c.script.split('\n').map((l) => `    ${l}`).join('\n')}` : c.argv.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' '));

/**
 * Carry out `action` (install | uninstall | status) from a plan. `d` does the real work and is
 * replaced in tests: { run(argv) → { status, stdout, stderr }, write(path, content), remove(path),
 * exists(path), print(line), stopRunning() }.
 */
export function carryOut(action, plan, d, { dryRun = false } = {}) {
  const say = d.print;
  const exec = (c) => { say(`$ ${show(c)}`); if (dryRun) return true; const r = d.run(c.argv); if (r.status === 0) return true; if (!c.mayFail) say(`  failed (exit ${r.status}): ${String(r.stderr || r.stdout || '').trim().split('\n').pop() ?? ''}`); return !!c.mayFail; };
  const write = (f) => { say(dryRun ? `would write ${f.path}:` : `wrote ${f.path}`); if (dryRun) say(f.content.split(/\r?\n/).map((l) => `    ${l}`).join('\n')); else d.write(f.path, f.content); };
  if (action === 'status') {
    say(`service: ${plan.kind}, ${plan.file}${d.exists(plan.file) ? '' : ' (not installed)'}`);
    for (const c of plan.status) { const r = dryRun ? { status: 0, stdout: '' } : d.run(c.argv); say(`$ ${show(c)} → exit ${r.status}`); if (r.stdout) say(String(r.stdout).trim().split('\n').slice(0, 12).map((l) => `    ${l}`).join('\n')); }
    for (const n of plan.notes) say(n);
    return 0;
  }
  if (action === 'install') {
    if (plan.precheck && !dryRun && d.run(plan.precheck.argv).status !== 0) {
      say('no systemd user manager here, so nothing was installed. Start `tracegate pool listen` another way: a crontab line such as');
      say(`    @reboot ${plan.files[0].content.match(/^ExecStart=(.*)$/m)?.[1] ?? 'tracegate pool listen'}`);
      return 1;
    }
    if (plan.clearStop && !dryRun) d.remove(plan.clearStop);
    for (const f of plan.files) write(f);
    let ok = true;
    for (const c of plan.install) if (!exec(c)) { ok = false; break; }
    if (!ok && plan.fallback) {
      say('the scheduled task could not be registered: using the Startup folder instead (started at logon, same restart loop)');
      for (const f of plan.fallback.files) write(f);
      ok = plan.fallback.install.every(exec);
    }
    if (!ok) return 1;
    for (const n of plan.notes) say(n);
    say(dryRun ? 'dry run: nothing was written or run' : 'installed: the listener runs now and at every login');
    return 0;
  }
  if (action === 'uninstall') {
    if (plan.stopFile) { if (dryRun) say(`would write ${plan.stopFile}`); else d.write(plan.stopFile, 'stop\n'); }
    for (const c of plan.uninstall) exec(c);
    if (!dryRun) d.stopRunning?.();
    for (const f of plan.remove) { if (dryRun) say(`would remove ${f}`); else if (d.exists(f)) { d.remove(f); say(`removed ${f}`); } }
    for (const c of plan.after ?? []) exec(c);
    say(dryRun ? 'dry run: nothing was removed' : 'uninstalled: the listener no longer starts at login');
    return 0;
  }
  throw new Error(`carryOut: unknown action ${action}`);
}
