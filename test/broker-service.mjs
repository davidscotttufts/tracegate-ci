#!/usr/bin/env node
// Broker service tests (src/broker-service.mjs): the launchd plist and systemd unit are
// generated into a temp HOME and never loaded. No service manager is ever called: every
// install/uninstall/status here passes a `spawn` that throws on launchctl/systemctl, or a
// pure recorder that runs nothing (status's probe included). The broker socket and directory point into the temp dir, so nothing here
// can reach a broker running on this machine.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-broker-service-')));
const home = path.join(tmp, 'home'); const repo = path.join(tmp, 'repo');
fs.mkdirSync(home); fs.mkdirSync(repo);
for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];
Object.assign(process.env, {
  TRACEGATE_ROOT: repo, TRACEGATE_LEDGER: path.join(tmp, 'ledger'), TRACEGATE_HOST: 'svc',
  TRACEGATE_BROKER_DIR: path.join(tmp, 'broker'), TRACEGATE_BROKER_SOCKET: path.join(tmp, 'b.sock'),
});
execFileSync('git', ['-C', repo, 'init', '-q']);
const S = await import('../src/broker-service.mjs');
const quiet = async (fn) => { const log = console.log; const err = console.error; const out = []; console.log = (...a) => out.push(a.join(' ')); console.error = (...a) => out.push(a.join(' ')); try { return { r: await fn(), out: out.join('\n') }; } finally { console.log = log; console.error = err; } };
// No call below may reach a real service manager. `guard` is passed to every call
// that must not load anything, and throws if it is ever asked to run launchctl or
// systemctl. `spawn` is a pure recorder for the reload cases: it runs nothing.
const touched = [];
const guard = (c) => { const cmd = path.basename(String(c[0])); if (cmd === 'launchctl' || cmd === 'systemctl') { touched.push(c.join(' ')); throw new Error(`test tried to run ${c.join(' ')}`); } return { status: 0 }; };
const calls = []; const spawn = (c) => { calls.push(c.join(' ')); return { status: 0 }; };

// ── macOS: a LaunchAgent under ~/Library/LaunchAgents ───────────────────────
{
  const u = await S.serviceFiles({ platform: 'darwin', home, cwd: repo });
  const f = u.files[0];
  check('darwin: one plist, in the user\'s LaunchAgents (no sudo)', u.files.length === 1 && f.path.startsWith(path.join(home, 'Library', 'LaunchAgents') + path.sep) && f.path.endsWith('.plist'), f.path);
  check('darwin: it runs the broker\'s own entry, `serve`, with this node', f.text.includes(`<string>${process.execPath}</string><string>${path.join(ROOT, 'src', 'broker', 'main.mjs')}</string><string>serve</string>`));
  check('darwin: starts at login and is kept alive, restarting at most once a minute', /<key>RunAtLoad<\/key><true\/>/.test(f.text) && /<key>KeepAlive<\/key><true\/>/.test(f.text) && /<key>ThrottleInterval<\/key><integer>60<\/integer>/.test(f.text));
  check('darwin: the service never idles out (TRACEGATE_BROKER_IDLE_MIN=0)', f.text.includes('<key>TRACEGATE_BROKER_IDLE_MIN</key><string>0</string>'));
  check('darwin: carries the broker\'s socket, directory and host name, so clients find it', ['TRACEGATE_BROKER_SOCKET', 'TRACEGATE_BROKER_DIR', 'TRACEGATE_HOST'].every((k) => f.text.includes(`<key>${k}</key><string>${process.env[k]}</string>`)));
  check('darwin: runs in the repo it was installed from (its broker config is in force)', f.text.includes(`<key>WorkingDirectory</key><string>${repo}</string>`));
  check('darwin: the plist is well formed', (() => { try { execFileSync('plutil', ['-lint', '-'], { input: f.text, stdio: ['pipe', 'ignore', 'ignore'] }); return true; } catch (e) { return e.code === 'ENOENT'; } })());
  check('darwin: load and unload go through launchctl, as the user', u.load[0].join(' ') === `launchctl load -w ${f.path}` && u.unload[0][0] === 'launchctl');
  check('darwin: a broker at an explicit socket gets a unit named by it', /^dev\.tracegate\.broker\.[0-9a-f]{10}$/.test(u.name), u.name);
  const plain = await S.serviceFiles({ platform: 'darwin', home, env: { HOME: home }, where: { socket: '/x.sock', dir: path.join(tmp, 'b2'), scope: 'machine' } });
  check('darwin: the default machine broker is `dev.tracegate.broker`', plain.name === 'dev.tracegate.broker');
  const esc = await S.serviceFiles({ platform: 'darwin', home, cwd: path.join(tmp, 'a&b<c>') });
  check('darwin: XML in paths is escaped', esc.files[0].text.includes('a&amp;b&lt;c&gt;') && !esc.files[0].text.includes('a&b<c>'));
}

// ── Linux: a systemd --user service ─────────────────────────────────────────
{
  const u = await S.serviceFiles({ platform: 'linux', home, cwd: repo });
  const f = u.files[0];
  check('linux: one unit, under ~/.config/systemd/user (no sudo)', u.files.length === 1 && f.path === path.join(home, '.config', 'systemd', 'user', `${u.name}.service`), f.path);
  check('linux: ExecStart runs the broker entry with `serve`', f.text.includes(`ExecStart="${process.execPath}" "${path.join(ROOT, 'src', 'broker', 'main.mjs')}" "serve"`));
  check('linux: restarts if it stops, and is wanted by the user\'s default target', /\nRestart=always\n/.test(f.text) && /\nRestartSec=60\n/.test(f.text) && /\[Install\]\nWantedBy=default\.target/.test(f.text));
  check('linux: carries the environment, idle off', f.text.includes('Environment="TRACEGATE_BROKER_IDLE_MIN=0"') && f.text.includes(`Environment="TRACEGATE_BROKER_SOCKET=${process.env.TRACEGATE_BROKER_SOCKET}"`));
  check('linux: load and unload are systemctl --user, never system-wide', [...u.load, ...u.unload].every((c) => c[0] === 'systemctl' && c[1] === '--user'));
  const q = await S.serviceFiles({ platform: 'linux', home, env: { ...process.env, PATH: '/a b/$x"y' } });
  check('linux: quotes and $ in values are escaped', q.files[0].text.includes('Environment="PATH=/a b/\\$x\\"y"'));
}

// ── elsewhere ───────────────────────────────────────────────────────────────
{
  const u = await S.serviceFiles({ platform: 'win32', home });
  check('win32: no files, marked unsupported', u.unsupported === 'win32' && !u.files);
  const { r, out } = await quiet(() => S.brokerService('install', { platform: 'win32', home, spawn: guard }));
  check('win32: install says unsupported, clearly, and exits 2', r === 2 && /unsupported on win32/.test(out) && /tracegate broker serve/.test(out), out);
  check('win32: and wrote nothing', fs.readdirSync(home).length === 0);
}

// ── install / uninstall: idempotent, never loaded here ──────────────────────
for (const platform of ['darwin', 'linux']) {
  const o = { platform, home, cwd: repo, 'no-load': true, spawn: guard };
  const u = await S.serviceFiles(o);
  const p = u.files[0].path;
  const a = await quiet(() => S.brokerService('install', o));
  check(`${platform}: install --no-load writes the unit and loads nothing`, a.r === 0 && fs.readFileSync(p, 'utf8') === u.files[0].text && /not loaded \(--no-load\)/.test(a.out), a.out);
  const m1 = fs.statSync(p).mtimeMs;
  const b = await quiet(() => S.brokerService('install', o));
  check(`${platform}: install again changes nothing`, b.r === 0 && /already installed and unchanged/.test(b.out) && fs.statSync(p).mtimeMs === m1, b.out);
  // A loaded install, through a recording spawn: an unchanged unit is not reloaded.
  calls.length = 0;
  await quiet(() => S.brokerService('install', { platform, home, cwd: repo, spawn }));
  check(`${platform}: an unchanged unit is not reloaded`, calls.length === 0, calls.join('; '));
  // A changed unit (another node, say) is rewritten, then unloaded and loaded again.
  calls.length = 0;
  await quiet(() => S.brokerService('install', { platform, home, cwd: repo, spawn, node: '/other/node' }));
  check(`${platform}: a changed unit is rewritten and reloaded (unload, then load)`, fs.readFileSync(p, 'utf8').includes('/other/node') && calls.length === u.unload.length + u.load.length && calls[0] === u.unload[0].join(' '), calls.join('; '));
  const s = await quiet(() => S.brokerService('status', { platform, home, cwd: repo, 'no-probe': true, json: true, spawn: guard }));
  const js = JSON.parse(s.out);
  check(`${platform}: status reports installed, and not running (no broker on the test socket)`, js.installed === true && js.running === null && js.unit === u.name, s.out);
  calls.length = 0;
  const d = await quiet(() => S.brokerService('uninstall', { platform, home, cwd: repo, spawn }));
  check(`${platform}: uninstall unloads and removes the unit`, d.r === 0 && !fs.existsSync(p) && calls[0] === u.unload[0].join(' '), calls.join('; '));
  calls.length = 0;
  const e = await quiet(() => S.brokerService('uninstall', { platform, home, cwd: repo, spawn }));
  check(`${platform}: uninstall again is not an error, and calls nothing`, e.r === 0 && /not installed/.test(e.out) && calls.length === 0, e.out);
  const s2 = JSON.parse((await quiet(() => S.brokerService('status', { platform, home, cwd: repo, 'no-probe': true, json: true, spawn: guard }))).out);
  check(`${platform}: status then reports not installed`, s2.installed === false);
}

// The guard itself: it does throw on a service manager, so the passes above mean
// nothing reached one.
{
  let threw = 0;
  for (const c of [['launchctl', 'list'], ['/bin/launchctl', 'list'], ['systemctl', '--user', 'is-active']]) { try { guard(c); } catch { threw++; } }
  touched.length = 0;
  check('guard: throws on launchctl and systemctl (bare or by path)', threw === 3);
  // status's probe goes through the injected spawn too, so the guard covers it.
  const o = { platform: 'darwin', home, cwd: repo, 'no-load': true, spawn: guard };
  await quiet(() => S.brokerService('install', o));
  calls.length = 0;
  const st = await quiet(() => S.brokerService('status', { platform: 'darwin', home, cwd: repo, json: true, spawn }));
  const u = await S.serviceFiles(o);
  check('status probes through the injected spawn (so the guard can see it)', calls.length === 1 && calls[0] === u.probe.join(' ') && JSON.parse(st.out).loaded === true, calls.join('; '));
  await quiet(() => S.brokerService('uninstall', o));
}

// ── the CLI, --print (writes nothing) ───────────────────────────────────────
// A stub launchctl and systemctl come first on PATH; each exits 1 and leaves a
// marker. --print must reach neither.
{
  const home2 = path.join(tmp, 'home2'); fs.mkdirSync(home2);
  const bin = path.join(tmp, 'stub-bin'); fs.mkdirSync(bin);
  const marker = path.join(tmp, 'service-manager-called');
  for (const n of ['launchctl', 'systemctl']) { fs.writeFileSync(path.join(bin, n), `#!/bin/sh\necho "${n} $*" >> "${marker}"\nexit 1\n`); fs.chmodSync(path.join(bin, n), 0o755); }
  const out = execFileSync(process.execPath, [path.join(ROOT, 'src', 'cli.mjs'), 'broker', 'install', '--print'], { encoding: 'utf8', env: { ...process.env, HOME: home2, PATH: `${bin}${path.delimiter}${process.env.PATH}` }, cwd: repo });
  check('cli: --print runs no service manager (stub launchctl/systemctl never called)', !fs.existsSync(marker), fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '');
  const kind = process.platform === 'darwin' ? '<plist' : process.platform === 'linux' ? '[Service]' : null;
  check('cli: `tracegate broker install --print` prints the unit and the load command', kind ? out.includes(kind) && /# then: (launchctl|systemctl)/.test(out) : true, out.slice(0, 200));
  check('cli: ...and writes nothing', fs.readdirSync(home2).length === 0);
}

// The idle hook the service relies on, in the broker's config.
{
  const P = await import('../src/broker/paths.mjs');
  process.env.TRACEGATE_BROKER_IDLE_MIN = '0';
  const zero = P.brokerConfig().idleMinutes;
  delete process.env.TRACEGATE_BROKER_IDLE_MIN;
  check('paths: TRACEGATE_BROKER_IDLE_MIN=0 turns the idle exit off; unset keeps the default', zero === 0 && P.brokerConfig().idleMinutes === 30);
  const bad = {};
  for (const v of ['abc', '-5', 'NaN', ' ']) { process.env.TRACEGATE_BROKER_IDLE_MIN = v; bad[v] = P.brokerConfig().idleMinutes; }
  process.env.TRACEGATE_BROKER_IDLE_MIN = '12'; const twelve = P.brokerConfig().idleMinutes;
  delete process.env.TRACEGATE_BROKER_IDLE_MIN;
  check('paths: a non-numeric or negative TRACEGATE_BROKER_IDLE_MIN falls back to the default (never NaN)', Object.values(bad).every((x) => x === 30) && twelve === 12, JSON.stringify(bad));
}

check('no test reached launchctl or systemctl', touched.length === 0, touched.join('; '));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n== broker service tests: ${pass} passed${fail ? `, ${fail} FAILED` : ''} ==`);
process.exit(fail ? 1 : 0);
