#!/usr/bin/env node
// Starting gcloud (src/gcloud.mjs). The one test file that also runs on Windows, where gcloud is
// `gcloud.cmd`: there it goes through a real .cmd file; elsewhere through a `#!` script. Both
// front the same fake, which keeps generations as Google Cloud Storage does.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkIdentity, gcloudCommand, gcloudSync } from '../src/gcloud.mjs';
import { identityFor, loadAccounts, parseAccounts, withIdentity } from '../src/accounts.mjs';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };
const WIN = process.platform === 'win32';
// A space in the path, as in C:\Program Files.
const tmp = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gcloud-'))), 'with space');
const bin = path.join(tmp, 'bin'); const repo = path.join(tmp, 'repo'); const gcs = path.join(tmp, 'gcs');
for (const d of [bin, repo, gcs]) fs.mkdirSync(d, { recursive: true });
for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];
process.env.TRACEGATE_ACCOUNTS = 'off'; // not the developer's own file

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

// ── accounts.json: which identity each bucket runs as (field note 1) ───────────
{
  const m = parseAccounts(JSON.stringify({ buckets: { 'pool-b': { account: 'bus@p.iam.gserviceaccount.com' }, 'old-b': { impersonate: 'dep@p.iam.gserviceaccount.com' }, '*': { account: 'me@example.com' } } }));
  check('accounts: a bucket, an impersonation and a default all parse', m['pool-b'].account && m['old-b'].impersonate && m['*'].account);
  const bad = (o) => { try { parseAccounts(JSON.stringify(o)); return null; } catch (e) { return e.message; } };
  check('accounts: a gs:// URL is not a bucket name', /not a bucket name/.test(bad({ buckets: { 'gs://pool-b': { account: 'a@b.co' } } }) ?? ''));
  check('accounts: both account and impersonate is refused', /exactly one/.test(bad({ buckets: { 'pool-b': { account: 'a@b.co', impersonate: 'c@d.co' } } }) ?? ''));
  check('accounts: an account that is not an email (a flag, say) is refused', /email/.test(bad({ buckets: { 'pool-b': { account: '--configuration=x' } } }) ?? ''));
  check('accounts: not JSON is refused', /not JSON/.test((() => { try { parseAccounts('{'); } catch (e) { return e.message; } })() ?? ''));
  const f = path.join(tmp, 'accounts.json'); fs.writeFileSync(f, JSON.stringify({ buckets: { 'pool-b': { account: 'bus@p.iam.gserviceaccount.com' }, 'old-b': { impersonate: 'dep@p.iam.gserviceaccount.com' } } }));
  const env = { TRACEGATE_ACCOUNTS: f, fresh: true };
  const o = { env, fresh: true };
  check('accounts: a call on a named bucket gets --account', withIdentity(['storage', 'cat', 'gs://pool-b/bus/state.json#3'], o).at(-1) === '--account=bus@p.iam.gserviceaccount.com'); // leak-check: allow (a fake bucket)
  check('accounts: an impersonated bucket gets --impersonate-service-account', withIdentity(['storage', 'ls', 'gs://old-b/events/'], o).at(-1) === '--impersonate-service-account=dep@p.iam.gserviceaccount.com'); // leak-check: allow (a fake bucket)
  check('accounts: a bucket with no entry and no "*" is unchanged (gcloud\'s active account)', withIdentity(['storage', 'ls', 'gs://other-b/x'], o).length === 3); // leak-check: allow (a fake bucket)
  check('accounts: a caller that chose an account keeps it', withIdentity(['storage', 'ls', 'gs://pool-b/x', '--account=z@y.co'], o).filter((x) => x.startsWith('--account')).length === 1); // leak-check: allow (a fake bucket)
  check('accounts: no file means no change', withIdentity(['storage', 'ls', 'gs://pool-b/x'], { env: { TRACEGATE_ACCOUNTS: path.join(tmp, 'none.json') }, fresh: true }).length === 3); // leak-check: allow (a fake bucket)
  fs.writeFileSync(f, JSON.stringify({ buckets: { 'pool-b': { account: 'bus@p.iam.gserviceaccount.com' }, '*': { account: 'me@example.com' } } }));
  check('accounts: "*" covers a bucket with no entry of its own', identityFor('gs://other-b/x', o).account === 'me@example.com' && identityFor('gs://pool-b', o).from === 'pool-b'); // leak-check: allow (a fake bucket)
  loadAccounts({ env: { TRACEGATE_ACCOUNTS: 'off' }, fresh: true });
}

// ── a real process ──────────────────────────────────────────────────────────
const fake = path.join(bin, 'fake.cjs');
fs.writeFileSync(fake, `const fs = require('fs'), path = require('path');
const D = ${JSON.stringify(gcs)}; const a = process.argv.slice(2); const EOL = ${JSON.stringify(WIN ? '\r\n' : '\n')};
const key = (u) => u.replace(/^gs:\\/\\//, '').replace(/#\\d+$/, '').replace(/\\//g, '__');
const cur = (k) => Math.max(0, ...fs.readdirSync(D).filter((f) => f.startsWith(k + '.')).map((f) => Number(f.slice(k.length + 1))).filter(Number.isFinite));
const die = (m) => { process.stderr.write(m + EOL); process.exit(1); };
fs.appendFileSync(path.join(D, '..', 'calls.log'), JSON.stringify(a) + '\\n');
const who = (a.find((x) => x.startsWith('--account=')) || '').slice(10);
if (a[0] === 'auth') { if (who.startsWith('expired')) die('ERROR: (gcloud.auth.print-access-token) There was a problem refreshing your current auth tokens: Reauthentication failed. cannot prompt during non-interactive execution.'); process.stdout.write('ya29.fake' + EOL); }
else if (a[0] === 'config') process.stdout.write('active@example.com' + EOL);
else if (a[0] === 'echo') process.stdout.write(JSON.stringify(a.slice(1)));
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
{
  // A fresh bus on Cloud Storage: listing an empty events/ says "matched no objects", which is an
  // empty bus, not an unreachable one.
  process.env.TRACEGATE_BUS = 'gs://tg-test/fresh-bus'; // leak-check: allow (a fake bucket)
  const B = await import('../src/bus.mjs');
  const s = B.busStatus();
  check('the bus: a brand-new bucket with no events reads as empty, not unavailable', s.ok && s.leases.length === 0 && s.events.length === 0, JSON.stringify(s));
  // Every Cloud Storage call runs as the bucket's account from accounts.json.
  const f = path.join(tmp, 'accounts.json'); const log = path.join(tmp, 'calls.log');
  fs.writeFileSync(f, JSON.stringify({ buckets: { 'tg-test': { account: 'bus@p.iam.gserviceaccount.com' } } }));
  process.env.TRACEGATE_ACCOUNTS = f; loadAccounts({ fresh: true }); fs.rmSync(log, { force: true });
  const c = B.claim({ kind: 'gate' });
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x[0] === 'storage');
  check('accounts: every bus call on the bucket runs as its named account', c.ok && calls.length > 2 && calls.every((x) => x.includes('--account=bus@p.iam.gserviceaccount.com')), JSON.stringify(calls.slice(0, 3)));
  const ok = checkIdentity('gs://tg-test/bus'); // leak-check: allow (a fake bucket)
  check('doctor: a named account with a token passes, and says which account', ok.ok && /tg-test as bus@p\.iam/.test(ok.line), ok.line);
  fs.writeFileSync(f, JSON.stringify({ buckets: { 'tg-test': { account: 'expired@example.com' } } })); loadAccounts({ fresh: true });
  const no = checkIdentity('gs://tg-test/bus'); // leak-check: allow (a fake bucket)
  check('doctor: an expired sign-in fails without prompting, names the account and the fix', !no.ok && /expired@example\.com/.test(no.line) && /cannot prompt/.test(no.line) && /gcloud auth login expired@example\.com/.test(no.line), no.line);
  fs.rmSync(f); loadAccounts({ fresh: true });
  const def = checkIdentity('gs://tg-test/bus'); // leak-check: allow (a fake bucket)
  check('doctor: with no entry it tests gcloud\'s active account, and says so', def.ok && /active account \(active@example\.com\)/.test(def.line), def.line);
  fs.writeFileSync(f, '{"buckets": {"tg-test": {"account": "nope"}}}'); loadAccounts({ fresh: false, env: { TRACEGATE_ACCOUNTS: path.join(tmp, 'x') } });
  const bad = B.busStatus();
  check('accounts: a malformed accounts.json makes the bus unavailable, never the default account', !bad.ok && /email/.test(bad.why), JSON.stringify(bad));
  delete process.env.TRACEGATE_ACCOUNTS;
}
fs.rmSync(path.dirname(tmp), { recursive: true, force: true, maxRetries: 5 });
console.log(`\ngcloud: ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
