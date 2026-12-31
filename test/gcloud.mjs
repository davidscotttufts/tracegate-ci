#!/usr/bin/env node
// Starting gcloud (src/gcloud.mjs). The one test file that also runs on Windows, where gcloud is
// `gcloud.cmd`: there it goes through a real .cmd file; elsewhere through a `#!` script. Both
// front the same fake, which keeps generations as Google Cloud Storage does.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gcloudCommand, gcloudSync } from '../src/gcloud.mjs';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };
const WIN = process.platform === 'win32';
// A space in the path, as in C:\Program Files.
const tmp = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gcloud-'))), 'with space');
const bin = path.join(tmp, 'bin'); const repo = path.join(tmp, 'repo'); const gcs = path.join(tmp, 'gcs');
for (const d of [bin, repo, gcs]) fs.mkdirSync(d, { recursive: true });
for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];

// ── the command line, on any platform ───────────────────────────────────────
{
  const same = gcloudCommand('gcloud', ['storage', 'ls'], { platform: 'linux' });
  check('macOS and Linux: the plain command, unchanged', same[0] === 'gcloud' && same[1].join() === 'storage,ls' && Object.keys(same[2]).length === 0);
  const env = { Path: 'C:\\nope;"C:\\Program Files\\sdk"', PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\W\\cmd.exe' };
  const at = (p) => ({ platform: 'win32', env, exists: (f) => f === p });
  const [file, args, extra] = gcloudCommand('gcloud', ['storage', 'cat', 'gs://b/o#12'], at('C:\\Program Files\\sdk\\gcloud.cmd')); // leak-check: allow (a fake bucket)
  check('Windows: gcloud.cmd is found on PATH and run by cmd.exe, quoted', file === 'C:\\W\\cmd.exe' && args.slice(0, 3).join(' ') === '/d /s /c' && args[3].startsWith('"C:\\Program^ Files\\sdk\\gcloud.cmd ^"storage^"') && extra.windowsVerbatimArguments === true, JSON.stringify(args));
  check('Windows: an .exe is started directly', gcloudCommand('gcloud', ['x'], at('C:\\nope\\gcloud.exe'))[0] === 'C:\\nope\\gcloud.exe');
  check('Windows: a gcloud that is not there stays a plain "not found"', gcloudCommand('gcloud', ['x'], at('none'))[0] === 'gcloud');
  let e = null; try { gcloudCommand('gcloud', ['a\nb'], at('C:\\nope\\gcloud.cmd')); } catch (x) { e = x; }
  check('Windows: an argument with a line break is refused, not cut short', /line break/.test(e?.message ?? ''));
}

// ── a real process ──────────────────────────────────────────────────────────
const fake = path.join(bin, 'fake.cjs');
fs.writeFileSync(fake, `const fs = require('fs'), path = require('path');
const D = ${JSON.stringify(gcs)}; const a = process.argv.slice(2); const EOL = ${JSON.stringify(WIN ? '\r\n' : '\n')};
const key = (u) => u.replace(/^gs:\\/\\//, '').replace(/#\\d+$/, '').replace(/\\//g, '__');
const cur = (k) => Math.max(0, ...fs.readdirSync(D).filter((f) => f.startsWith(k + '.')).map((f) => Number(f.slice(k.length + 1))).filter(Number.isFinite));
const die = (m) => { process.stderr.write(m + EOL); process.exit(1); };
if (a[0] === 'echo') process.stdout.write(JSON.stringify(a.slice(1)));
else if (a[1] === 'objects') { const g = cur(key(a[3])); if (!g) die('ERROR: NotFound: 404'); process.stdout.write(g + EOL); }
else if (a[1] === 'cat') { const f = path.join(D, key(a[2]) + '.' + (/#(\\d+)$/.exec(a[2]) || [0, cur(key(a[2]))])[1]); if (!fs.existsSync(f)) die('ERROR: NotFound: 404'); process.stdout.write(fs.readFileSync(f)); }
else if (a[1] === 'cp') { const k = key(a[3]); const g = cur(k); if (Number(a.find((x) => x.startsWith('--if-generation-match=')).split('=')[1]) !== g) die('ERROR: HTTPError 412'); fs.writeFileSync(path.join(D, k + '.' + (g + 1)), fs.readFileSync(0)); }
else if (a[1] === 'ls') { const n = [...new Set(fs.readdirSync(D).filter((f) => f.startsWith(key(a[2]))).map((f) => f.replace(/\\.\\d+$/, '')))]; if (!n.length) die('ERROR: matched no objects'); for (const x of n) process.stdout.write('gs://' + x.replace(/__/g, '/') + EOL); }
else die('unsupported ' + a.join(' '));
`);
if (WIN) fs.writeFileSync(path.join(bin, 'gcloud.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0fake.cjs" %*\r\n`);
else { fs.writeFileSync(path.join(bin, 'gcloud'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`); fs.chmodSync(path.join(bin, 'gcloud'), 0o755); }
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
process.env[pathKey] = `${bin}${path.delimiter}${process.env[pathKey]}`;
{
  const odd = ['echo', 'gs://b/o#1', '--format=value(generation)', 'a b', 'say "hi"', 'x&y|z', '%PATH%', 'C:\\dir\\', '!v!', '^']; // leak-check: allow (a fake bucket)
  const r = gcloudSync(odd, { encoding: 'utf8', timeout: 30_000 });
  check('every argument arrives as it was sent', r.stdout === JSON.stringify(odd.slice(1)), `${r.error ?? ''} ${r.stdout} ${r.stderr}`);
}
{
  const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { stdio: 'ignore' });
  g('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(repo, 'tracegate.config.json'), '{"lanes":{"app":{"dir":".","src":"src"}}}'); g('add', '-A'); g('commit', '-qm', 'base');
  Object.assign(process.env, { TRACEGATE_ROOT: repo, TRACEGATE_LEDGER: path.join(tmp, 'ledger'), TRACEGATE_HOST: 'here', TRACEGATE_BUS: 'gs://tg-test/bus', TRACEGATE_BUS_TIMEOUT_MS: '60000' }); // leak-check: allow (a fake bucket)
  const B = await import('../src/bus.mjs');
  const c = B.claim({ kind: 'deploy', note: 'backend' }); const s = B.busStatus();
  check('the bus: a claim is written, and status and events read it back', c.ok && s.ok && s.leases.some((l) => l.id === c.id) && s.events.at(-1)?.kind === 'start', JSON.stringify({ c, s }));
  const { gcloudRunner, gcsStore } = await import('../src/role/stores.mjs');
  const store = gcsStore('gs://tg-test/r', gcloudRunner(Date.now() + 60_000)); // leak-check: allow (a fake bucket)
  check('roles: a write and a read through the same launcher', store.write('releaser', 0, { a: 1 }) === true && store.read('releaser').data?.a === 1);
}
fs.rmSync(path.dirname(tmp), { recursive: true, force: true, maxRetries: 5 });
console.log(`\ngcloud: ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
