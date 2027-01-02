#!/usr/bin/env node
// Release-bus tests (src/bus.mjs): a shared record of what other machines are running.
// Both stores are tested: a directory, and Google Cloud Storage through a fake
// `gcloud` that keeps generations and refuses a write whose precondition fails (412),
// as GCS does. Nothing here touches a real bucket.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bus-test-')));
const repo = path.join(tmp, 'repo'); const ledger = path.join(tmp, 'ledger'); const busDir = path.join(tmp, 'bus');
fs.mkdirSync(repo);
for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];
Object.assign(process.env, { TRACEGATE_ROOT: repo, TRACEGATE_LEDGER: ledger, TRACEGATE_HOST: 'here', TRACEGATE_BUS: busDir });
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
g('init', '-q', '-b', 'main');
fs.writeFileSync(path.join(repo, 'tracegate.config.json'), JSON.stringify({ lanes: { app: { dir: '.', src: 'src' } } }));
fs.mkdirSync(path.join(repo, 'src')); fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'a\n');
g('add', '-A'); g('commit', '-qm', 'base');

const PKG = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const B = await import('../src/bus.mjs');
const cli = (args, env = {}) => { try { return { code: 0, out: execFileSync(process.execPath, [path.join(PKG, 'src', 'cli.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) { return { code: e.status, out: `${e.stdout}${e.stderr}` }; } };
const writeState = (leases) => { fs.mkdirSync(path.join(busDir, 'state'), { recursive: true }); const n = (fs.readdirSync(path.join(busDir, 'state')).map((f) => parseInt(f, 10)).filter(Number.isFinite).sort((a, b) => b - a)[0] ?? 0) + 1; fs.writeFileSync(path.join(busDir, 'state', `${n}.json`), JSON.stringify({ version: 1, leases })); };
const iso = (ms) => new Date(Date.now() + ms).toISOString();

// ── a lease: claim, see it, release it ──────────────────────────────────────
{
  const c = B.claim({ kind: 'gate', lane: 'app', prs: ['#1', '#2'] });
  const s = B.busStatus();
  const mine = s.leases?.find((l) => l.id === c.id);
  check('claim: a live lease appears with host, kind and PRs, and a start event is written', c.ok && mine && !mine.stale && mine.mine && mine.host === 'here' && mine.prs.join() === '#1,#2' && s.events.some((e) => e.kind === 'start' && e.lease === c.id), JSON.stringify({ c, s }));
  check('...and this machine\'s own lease is never a warning to itself', B.warnings().length === 0, JSON.stringify(B.warnings()));
  const r = B.release(c.id, { result: 'GREEN', tree: 'abc' });
  const s2 = B.busStatus();
  check('release: the lease is gone and an end event carries the result and tree', r.ok && r.released && !s2.leases.some((l) => l.id === c.id) && s2.events.some((e) => e.kind === 'end' && e.lease === c.id && e.result === 'GREEN' && e.tree === 'abc'), JSON.stringify(s2));
  check('releasing a lease that is already gone is fine', B.release(c.id).ok);
}

// ── another machine: live warns, stale never does ───────────────────────────
{
  writeState([
    { id: 'there-live', host: 'there', kind: 'deploy', startedAt: iso(-60_000), leaseUntil: iso(30 * 60_000) },
    { id: 'there-stale', host: 'there', kind: 'gate', startedAt: iso(-3 * 3600_000), leaseUntil: iso(-60_000) },
    { id: 'there-ancient', host: 'there', kind: 'gate', startedAt: iso(-3 * 86_400_000), leaseUntil: iso(-2 * 86_400_000) },
  ]);
  const w = B.warnings();
  check('another machine\'s LIVE lease is a warning that names the host and kind', w.length === 1 && /there is running a deploy/.test(w[0]), JSON.stringify(w));
  const s = B.busStatus();
  check('an expired lease reads STALE and is never a warning', s.leases.find((l) => l.id === 'there-stale')?.stale === true && !w.some((x) => /gate/.test(x)), JSON.stringify(s.leases));
  check('a lease a day past its expiry is dropped', !s.leases.some((l) => l.id === 'there-ancient'));
  const st = cli(['bus', 'status']);
  check('`tracegate bus status` shows both machines, live and stale', st.code === 0 && /live\s+deploy\s+there/.test(st.out) && /STALE gate\s+there/.test(st.out), st.out);
  writeState([]);
}

// ── no lock: a writer that loses the race re-reads and re-applies ───────────
// Deterministic: the store's first write fails because "another machine" wrote in
// between our read and our write. A race between real processes (below) only proves
// this when they happen to collide, which fast Linux runners rarely did.
{
  let state = { gen: 0, data: { version: 1, leases: [] } }; let writes = 0;
  const store = {
    read: () => ({ gen: state.gen, data: JSON.parse(JSON.stringify(state.data)) }),
    write: (gen, data) => {
      writes++;
      if (writes === 1) { state = { gen: state.gen + 1, data: { version: 1, leases: [{ id: 'theirs', host: 'there', leaseUntil: iso(60_000) }] } }; return false; }
      if (gen !== state.gen) return false;
      state = { gen: gen + 1, data }; return true;
    },
  };
  B.update({ store, deadline: Date.now() + 5000 }, (s) => ({ ...s, leases: [...s.leases, { id: 'ours', host: 'here', leaseUntil: iso(60_000) }] }));
  const ids = state.data.leases.map((l) => l.id).sort().join();
  check('a write that lost the race is re-read and re-applied: both leases land', ids === 'ours,theirs' && writes === 2, JSON.stringify({ ids, writes }));
}

// ── no lock: writers racing on one record all land ──────────────────────────
const race = async (n, env) => {
  const kids = Array.from({ length: n }, (_, i) => new Promise((res) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(path.join(PKG, 'src', 'bus.mjs'))}); const r = m.claim({ kind: 'gate' }); process.exit(r.ok ? 0 : 1);`],
      { env: { ...process.env, TRACEGATE_HOST: `racer${i}`, ...env }, stdio: 'ignore' });
    p.on('exit', (code) => res(code));
  }));
  return Promise.all(kids);
};
{
  const codes = await race(8, {});
  const s = B.busStatus();
  check('eight machines claiming at once: every lease lands (the loser re-reads and re-applies)', codes.every((c) => c === 0) && s.leases.filter((l) => l.host.startsWith('racer')).length === 8, JSON.stringify({ codes, n: s.leases.length }));
  writeState([]);
}

// ── never fail the caller ───────────────────────────────────────────────────
{
  process.env.TRACEGATE_BUS = 'off';
  check('off: every call is { ok: false, why: off } and warnings are silent', B.claim().why === 'off' && B.busStatus().why === 'off' && B.warnings().length === 0);
  process.env.TRACEGATE_BUS = 'gs://nowhere'; // leak-check: allow (a fake bucket)
  process.env.TRACEGATE_GCLOUD = path.join(tmp, 'no-such-gcloud');
  let r; try { r = B.claim({ kind: 'gate' }); } catch (e) { r = { threw: e.message }; }
  check('no gcloud: { ok: false } with the reason, never a throw', r.ok === false && /not found/.test(r.why), JSON.stringify(r));
  check('...and the warning says the bus is unavailable', /^bus: unavailable/.test(B.warnings()[0] ?? ''), JSON.stringify(B.warnings()));
  const hang = path.join(tmp, 'hang-gcloud');
  fs.writeFileSync(hang, '#!/bin/sh\nsleep 30\n'); fs.chmodSync(hang, 0o755);
  process.env.TRACEGATE_GCLOUD = hang; process.env.TRACEGATE_BUS_TIMEOUT_MS = '700';
  const t0 = Date.now(); const h = B.busStatus(); const dt = Date.now() - t0;
  check('a hung gcloud is cut off at the deadline', h.ok === false && /timed out/.test(h.why) && dt < 5000, JSON.stringify({ h, dt }));
  const st = cli(['bus', 'status']);
  check('`tracegate bus status` exits 0 when the bus is unavailable', st.code === 0 && /unavailable/.test(st.out), st.out);
  delete process.env.TRACEGATE_BUS_TIMEOUT_MS;
  process.env.TRACEGATE_BUS = busDir; delete process.env.TRACEGATE_GCLOUD;
}

// ── GCS, through a fake gcloud that keeps generations ───────────────────────
{
  const gcs = path.join(tmp, 'gcs'); fs.mkdirSync(gcs);
  const fake = path.join(tmp, 'fake-gcloud');
  fs.writeFileSync(fake, `#!/usr/bin/env node
// storage objects describe|cat|cp|ls over a directory: <key>.<generation>. A write is
// conditional on --if-generation-match and is made with link(2), so it is atomic.
const fs = require('fs'), path = require('path');
const D = ${JSON.stringify(gcs)};
const a = process.argv.slice(2);
const key = (u) => u.replace(/^gs:\\/\\//, '').replace(/#\\d+$/, '').replace(/\\//g, '__');
const gens = (k) => fs.readdirSync(D).filter((f) => f.startsWith(k + '.')).map((f) => Number(f.slice(k.length + 1))).filter(Number.isFinite);
const cur = (k) => { const g = gens(k); return g.length ? Math.max(...g) : 0; };
const die = (m) => { process.stderr.write(m + '\\n'); process.exit(1); };
if (a[0] !== 'storage') die('unsupported');
if (a[1] === 'objects' && a[2] === 'describe') { const g = cur(key(a[3])); if (!g) die('ERROR: NotFound: 404 No such object'); console.log(g); }
else if (a[1] === 'cat') { const k = key(a[2]); const m = /#(\\d+)$/.exec(a[2]); const g = m ? Number(m[1]) : cur(k); const f = path.join(D, k + '.' + g); if (!g || !fs.existsSync(f)) die('ERROR: NotFound: 404'); process.stdout.write(fs.readFileSync(f)); }
else if (a[1] === 'cp' && a[2] === '-') {
  const k = key(a[3]); const want = Number((a.find((x) => x.startsWith('--if-generation-match=')) || '').split('=')[1]);
  const body = fs.readFileSync(0); const g = cur(k);
  if (Number.isFinite(want) && want !== g) die('ERROR: HTTPError 412: At least one of the pre-conditions you specified did not hold.');
  const tmp = path.join(D, '.t' + process.pid + Math.random()); fs.writeFileSync(tmp, body);
  try { fs.linkSync(tmp, path.join(D, k + '.' + (g + 1))); } catch { fs.rmSync(tmp); die('ERROR: HTTPError 412: race'); }
  fs.rmSync(tmp);
}
else if (a[1] === 'ls') { const p = key(a[2]); const names = [...new Set(fs.readdirSync(D).filter((f) => f.startsWith(p)).map((f) => f.replace(/\\.\\d+$/, '')))]; if (!names.length) die('ERROR: One or more URLs matched no objects.'); for (const n of names) console.log('gs://' + n.replace(/__/g, '/')); }
else die('unsupported');
`);
  fs.chmodSync(fake, 0o755);
  const env = { TRACEGATE_BUS: 'gs://tg-test/bus', TRACEGATE_GCLOUD: fake }; // leak-check: allow (a fake bucket)
  Object.assign(process.env, env);
  const c = B.claim({ kind: 'deploy', note: 'backend' });
  const s = B.busStatus();
  check('gcs: claim and status through gcloud, with the state written by generation', c.ok && s.ok && s.leases.some((l) => l.id === c.id && l.kind === 'deploy') && fs.readdirSync(gcs).some((f) => f.startsWith('tg-test__bus__state.json.')), JSON.stringify({ c, s }));
  check('gcs: events are listed back in order', s.events.at(-1)?.kind === 'start');
  const codes = await race(6, env);
  const s2 = B.busStatus();
  check('gcs: six machines claiming at once all land through 412 retries', codes.every((x) => x === 0) && s2.leases.filter((l) => l.host.startsWith('racer')).length === 6, JSON.stringify({ codes, n: s2.leases?.length }));
  process.env.TRACEGATE_BUS = busDir; delete process.env.TRACEGATE_GCLOUD;
}

// ── sync through the bus's store: no SSH between the machines ───────────────
{
  const root = path.join(tmp, 'gcs-files'); fs.mkdirSync(root);
  const fake = path.join(tmp, 'fake-gcloud-files');
  fs.writeFileSync(fake, `#!/usr/bin/env node
// storage rsync|cp|ls with gs://… mapped onto plain files under one directory.
const fs = require('fs'), path = require('path');
const R = ${JSON.stringify(root)};
const a = process.argv.slice(2).filter((x) => !x.startsWith('--'));
const flags = process.argv.slice(2).filter((x) => x.startsWith('--'));
const loc = (u) => u.startsWith('gs://') ? path.join(R, u.slice(5)) : u;
const die = (m) => { process.stderr.write(m + '\\n'); process.exit(1); };
const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)).map((f) => path.join(e.name, f)) : [e.name]) : [];
if (a[1] === 'rsync') {
  const [src, dst] = [loc(a[2]), loc(a[3])];
  if (!fs.existsSync(src)) die('ERROR: One or more URLs matched no objects.');
  for (const f of walk(src)) { const t = path.join(dst, f); if (flags.includes('--no-clobber') && fs.existsSync(t)) continue; fs.mkdirSync(path.dirname(t), { recursive: true }); fs.copyFileSync(path.join(src, f), t); }
} else if (a[1] === 'cp') {
  const dst = loc(a.at(-1)); fs.mkdirSync(dst, { recursive: true });
  for (const s of a.slice(2, -1)) fs.copyFileSync(loc(s), path.join(dst, path.basename(s)));
} else if (a[1] === 'ls') {
  const d = loc(a[2]); if (!fs.existsSync(d)) die('ERROR: One or more URLs matched no objects.');
  for (const e of fs.readdirSync(d, { withFileTypes: true })) console.log(a[2].replace(/\\/?$/, '/') + e.name + (e.isDirectory() ? '/' : ''));
} else die('unsupported');
`);
  fs.chmodSync(fake, 0o755);
  // The other machine already pushed: a blob, its shadow log, an escalation, and its train queue.
  const far = path.join(root, 'tg-test', 'ledger');
  fs.mkdirSync(path.join(far, 'blobs'), { recursive: true }); fs.writeFileSync(path.join(far, 'blobs', 'cafe.json.gz'), 'x');
  fs.writeFileSync(path.join(far, 'shadow-there.tsv'), 'at\tlane\n'); fs.writeFileSync(path.join(far, 'escalations-there.tsv'), 'at\n'); fs.writeFileSync(path.join(far, 'trainq-there.tsv'), 'at\n');
  fs.mkdirSync(path.join(ledger, 'fp', 'app'), { recursive: true }); fs.writeFileSync(path.join(ledger, 'fp', 'app', 'f.json'), '{}');
  fs.writeFileSync(path.join(ledger, 'shadow-here.tsv'), 'at\tlane\n');
  fs.mkdirSync(path.join(ledger, 'blobs'), { recursive: true }); fs.writeFileSync(path.join(ledger, 'blobs', 'cafe.json.gz'), 'ours, same content address');
  const { sync } = await import('../src/sync.mjs');
  process.env.TRACEGATE_GCLOUD = fake;
  const log = console.log; console.log = () => {};
  let ok; try { ok = sync({ remote: 'gs://tg-test/ledger' }); } finally { console.log = log; delete process.env.TRACEGATE_GCLOUD; } // leak-check: allow (a fake bucket)
  check('sync gs://: the other machine\'s blobs and shared logs arrive; ours go up', ok && fs.existsSync(path.join(ledger, 'shadow-there.tsv')) && fs.existsSync(path.join(ledger, 'escalations-there.tsv')) && fs.existsSync(path.join(far, 'shadow-here.tsv')) && fs.existsSync(path.join(far, 'fp', 'app', 'f.json')));
  check('sync gs://: the other machine\'s train queue stays there', !fs.existsSync(path.join(ledger, 'trainq-there.tsv')));
  check('sync gs://: an existing blob is never overwritten (content-addressed)', fs.readFileSync(path.join(ledger, 'blobs', 'cafe.json.gz'), 'utf8') === 'ours, same content address' && fs.readFileSync(path.join(far, 'blobs', 'cafe.json.gz'), 'utf8') === 'x');
  // One sync of a ledger at a time; a dead owner's lock is taken over; a hung transfer
  // is cut off (TRACEGATE_SYNC_TIMEOUT_S) instead of holding the tick and the lock.
  const host = (await import('../src/config.mjs')).ctx().host;
  const lockF = path.join(ledger, `sync-${host}.lock`);
  const calls = path.join(tmp, 'gcloud-calls');
  const spy = path.join(tmp, 'fake-gcloud-spy');
  fs.writeFileSync(spy, `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\n[ -n "$FAKE_GCLOUD_SLEEP" ] && sleep "$FAKE_GCLOUD_SLEEP"\nexec ${JSON.stringify(fake)} "$@"\n`); fs.chmodSync(spy, 0o755);
  const runSync = (env = {}) => { Object.assign(process.env, { TRACEGATE_GCLOUD: spy }, env); const l = console.log, e = console.error; console.log = () => {}; console.error = () => {}; try { return sync({ remote: 'gs://tg-test/ledger' }); } finally { console.log = l; console.error = e; process.exitCode = 0; delete process.env.TRACEGATE_GCLOUD; for (const k of Object.keys(env)) delete process.env[k]; } }; // leak-check: allow (a fake bucket)
  fs.writeFileSync(lockF, String(process.pid)); fs.rmSync(calls, { force: true });
  const held = runSync();
  check('sync: a live sync of the same ledger is not joined (no transfer starts)', held === false && !fs.existsSync(calls) && fs.existsSync(lockF));
  fs.writeFileSync(lockF, '999999999');
  const took = runSync();
  check('sync: a dead owner\'s lock is taken over, and released after', took === true && fs.existsSync(calls) && !fs.existsSync(lockF));
  const t0 = Date.now();
  const hung = runSync({ TRACEGATE_SYNC_TIMEOUT_S: '1', FAKE_GCLOUD_SLEEP: '5' });
  check('sync: a hung gcloud is cut off by TRACEGATE_SYNC_TIMEOUT_S (a partial exchange, not a stall)', hung === false && Date.now() - t0 < 25_000 && !fs.existsSync(lockF), `${Date.now() - t0} ms`);
}

// ── notes ───────────────────────────────────────────────────────────────────
{
  const n = B.note({ text: 'deploying backend after the train', to: 'peer' });
  check('a note is an event addressed to a session, host or *', n.ok && n.event.kind === 'note' && n.event.to === 'peer');
  // Built at run time: a credential-shaped literal in a shipped file is flagged by secret
  // scanners (the plugin directory blocks it), even when it is a fake one for this test.
  const fakeKey = (prefix, n) => prefix + '_' + 'x'.repeat(n);
  const bad = B.note({ text: `token ${fakeKey('ghp', 36)}` });
  check('a note that looks like it holds a credential is refused, not sent', bad.ok === false && /credential/.test(bad.why) && !B.busStatus({ n: 50 }).events.some((e) => /ghp_/.test(e.text ?? '')));
  const cl = cli(['bus', 'note', '--text', fakeKey('npm', 32)]);
  check('`tracegate bus note` exits 2 on a refused note', cl.code === 2, cl.out);
}

// ── MCP: agents can see the other machine ───────────────────────────────────
{
  writeState([{ id: 'there-gate', host: 'there', kind: 'gate', startedAt: iso(-60_000), leaseUntil: iso(30 * 60_000) }]);
  const m = spawn(process.execPath, [path.join(PKG, 'src', 'cli.mjs'), 'mcp'], { env: { ...process.env, TRACEGATE_BROKER_DIR: path.join(tmp, 'b'), TRACEGATE_BROKER_SOCKET: path.join(tmp, 's.sock') }, stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = ''; const answers = [];
  m.stdout.on('data', (x) => { buf += x; let i; while ((i = buf.indexOf('\n')) >= 0) { answers.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const rpc = (id, method, params) => m.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  rpc(2, 'tools/list', {}); rpc(3, 'tools/call', { name: 'bus_status', arguments: {} });
  for (let i = 0; i < 50 && answers.length < 3; i++) await new Promise((r) => setTimeout(r, 100));
  m.stdin.end(); m.kill();
  const tool = answers.find((a) => a.id === 2)?.result?.tools?.find((t) => t.name === 'bus_status');
  const got = JSON.parse(answers.find((a) => a.id === 3)?.result?.content?.[0]?.text ?? '{}');
  check('MCP: bus_status is a read tool and shows the other machine\'s live gate', tool?.annotations?.readOnlyHint === true && got.ok && got.leases?.some((l) => l.host === 'there' && !l.stale && !l.mine), JSON.stringify(got).slice(0, 300));
  writeState([]);
}

// ── the train holds a lease and reports its result ──────────────────────────
{
  const T = await import('../src/train.mjs');
  g('checkout', '-q', '-b', 'pr1', 'main'); fs.writeFileSync(path.join(repo, 'src', 'b.txt'), 'b\n'); g('add', '-A'); g('commit', '-qm', 'pr1'); g('checkout', '-q', 'main');
  writeState([{ id: 'there-deploy', host: 'there', kind: 'deploy', startedAt: iso(-60_000), leaseUntil: iso(30 * 60_000) }]);
  const said = []; const log = console.log; console.log = (m) => said.push(String(m));
  let r; try { T.add({ pr: 'pr1' }); r = T.run({ gate: 'true', 'no-lease': true }); } finally { console.log = log; }
  check('train: warns that another machine is deploying, and lands anyway (advisory)', said.some((m) => /WARN bus: there is running a deploy/.test(m)) && r.landed.join() === 'pr1', said.join('\n'));
  const s = B.busStatus({ n: 50 });
  const start = s.events.find((e) => e.kind === 'start' && e.work === 'train');
  const end = s.events.find((e) => e.kind === 'end' && e.lease === start?.lease);
  check('train: a start event names the PRs; the end event the result and the landed tree', start?.prs?.join() === 'pr1' && end?.result === '1 landed, 0 rejected' && end?.tree === g('rev-parse', 'main^{tree}') && end?.landed?.join() === 'pr1', JSON.stringify({ start, end }));
  check('train: its lease is released when it ends', !s.leases.some((l) => l.host === 'here'));
  process.env.TRACEGATE_BUS = 'gs://nowhere'; process.env.TRACEGATE_GCLOUD = path.join(tmp, 'no-such-gcloud'); // leak-check: allow (a fake bucket)
  g('checkout', '-q', '-b', 'pr2', 'main'); fs.writeFileSync(path.join(repo, 'src', 'c.txt'), 'c\n'); g('add', '-A'); g('commit', '-qm', 'pr2'); g('checkout', '-q', 'main');
  console.log = () => {}; let r2; try { T.add({ pr: 'pr2' }); r2 = T.run({ gate: 'true', 'no-lease': true }); } finally { console.log = log; }
  check('train: an unreachable bus changes nothing about the train', r2.landed.join() === 'pr2' && !r2.invalidated, JSON.stringify(r2));
}

// ── the outbox: nothing is lost while the bus is away (field note 2) ───────────
{
  const saved = { ...process.env };
  const away = path.join(tmp, 'away-bus'); const box = path.join(tmp, 'outbox');
  fs.writeFileSync(away, 'a file where the bus directory should be'); // every write fails: ENOTDIR/EEXIST
  Object.assign(process.env, { TRACEGATE_BUS: away, TRACEGATE_BUS_OUTBOX: box });
  const c1 = B.claim({ kind: 'deploy', target: 'web' });
  const n1 = B.note({ text: 'written while the bus was away', to: '*' });
  const r1 = B.release(c1.id, { result: 'GREEN' });
  check('outbox: a claim, a note and a release the bus could not take are queued, with the lease id', !c1.ok && c1.queued && c1.id && n1.queued && r1.queued && B.outbox(away).length === 3, JSON.stringify({ c1, n1, r1 }));
  const bad = B.note({ text: 'ghp_' + 'a'.repeat(36) });
  check('outbox: a refusal (the credential scan) is never queued', !bad.ok && !bad.queued && /credential/.test(bad.why) && B.outbox(away).length === 3, JSON.stringify(bad));
  const st = cli(['bus', 'status']);
  check('outbox: `bus status` says how many wait here, and since when', st.code === 0 && /3 queued here since/.test(st.out), st.out);
  const cq = cli(['bus', 'claim', '--kind', 'gate']);
  check('outbox: `bus claim` while away still prints the lease id and exits 0', cq.code === 0 && /^away-bus|^here-/m.test(cq.out.trim()) && B.outbox(away).length === 4, cq.out);
  B.release(cq.out.trim().split('\n').pop()); // queued too: 5
  fs.rmSync(away); // the bus is back
  const c2 = B.claim({ kind: 'deploy', target: 'web' });
  const leftAfterClaim = B.outbox(away).length; // the claim itself drained the queue, not a later status
  const s = B.busStatus({ n: 50, drain: false });
  const ev = s.events;
  const late = ev.filter((e) => e.sentAt);
  const i = (pred) => ev.findIndex(pred);
  check('outbox: the next call sends everything queued first, then its own work', c2.ok && leftAfterClaim === 0 && late.length === 5 && !ev.find((e) => e.lease === c2.id).sentAt, JSON.stringify(ev.map((e) => [e.kind, e.lease, !!e.sentAt])));
  check('outbox: the queued lease end is on the bus before the same host\'s new lease starts', i((e) => e.kind === 'end' && e.lease === c1.id) >= 0 && s.leases.every((l) => l.id !== c1.id) && s.leases.some((l) => l.id === c2.id), JSON.stringify(s.leases.map((l) => l.id)));
  check('outbox: each queued event keeps its original time', ev.filter((e) => e.sentAt).every((e) => e.at <= e.sentAt) && ev.find((e) => e.lease === c1.id && e.kind === 'start').at === c1.lease.startedAt);
  B.release(c2.id);
  const goAway = () => { fs.rmSync(away, { recursive: true, force: true }); fs.writeFileSync(away, 'x'); };
  // A lease that expired while it waited is history, never a live lease.
  goAway();
  const old = B.claim({ kind: 'gate', leaseMin: 0.0001 });
  const t = Date.now(); while (Date.now() - t < 30) { /* let it expire */ }
  fs.rmSync(away);
  B.note({ text: 'drain' });
  const s3 = B.busStatus({ n: 50 });
  check('outbox: a queued lease that expired meanwhile posts its start but holds nothing', old.queued && !s3.leases.some((l) => l.id === old.id) && s3.events.some((e) => e.kind === 'start' && e.lease === old.id), JSON.stringify(s3.leases));
  // A resend of an event that already landed counts as done: create-only names never post twice.
  goAway();
  const dup = B.note({ text: 'sent twice?' });
  const q = B.outbox(away)[0];
  fs.rmSync(away);
  fs.mkdirSync(path.join(away, 'events'), { recursive: true });
  fs.writeFileSync(path.join(away, 'events', q.op.name), JSON.stringify({ at: q.op.at, host: 'here', kind: 'note', text: 'sent twice?' }));
  B.note({ text: 'after' });
  const s4 = B.busStatus({ n: 100 });
  check('outbox: a resend of an event that already landed is done, not an error or a second copy', dup.queued && B.outbox(away).length === 0 && s4.events.filter((e) => e.text === 'sent twice?').length === 1, JSON.stringify(B.outbox(away)));
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

// ── a git remote as the bus (src/bus-git.mjs): no cloud account ────────────────
{
  const saved = { ...process.env };
  const bare = path.join(tmp, 'bus-remote.git');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  const gitOut = (...a) => execFileSync('git', ['-C', bare, ...a], { encoding: 'utf8' });
  Object.assign(process.env, { TRACEGATE_BUS: `git+${bare}`, TRACEGATE_BUS_GIT_CACHE: path.join(tmp, 'git-bus-cache'), TRACEGATE_BUS_TIMEOUT_MS: '60000' });
  const c = B.claim({ kind: 'deploy', target: 'web', prs: ['#7'] });
  const n = B.note({ text: 'over git', to: '*' });
  const s = B.busStatus({ n: 10 });
  check('git bus: a claim and a note land, and status reads the lease and both events', c.ok && n.ok && s.ok && s.leases.some((l) => l.id === c.id && l.target === 'web') && s.events.some((e) => e.kind === 'start' && e.lease === c.id) && s.events.some((e) => e.text === 'over git'), JSON.stringify({ c, n, s }));
  const refs = gitOut('for-each-ref', '--format=%(refname)', 'refs/tracegate/bus/');
  check('git bus: one ref for the state and one per event, under refs/tracegate/bus', /refs\/tracegate\/bus\/state\n/.test(refs) && (refs.match(/refs\/tracegate\/bus\/events\//g) ?? []).length === 2, refs);
  const r = B.release(c.id, { result: 'GREEN' });
  check('git bus: release drops the lease and posts the end', r.ok && r.released && !B.busStatus().leases.some((l) => l.id === c.id));

  const { gitBusStore } = await import('../src/bus-git.mjs');
  const mk = (cache) => gitBusStore(bare, 'refs/tracegate/bus', { deadline: Date.now() + 60_000, cacheDir: path.join(tmp, cache) });
  const a = mk('cache-a'); const b = mk('cache-b');
  const ra = a.read(); const rb = b.read();
  const wa = a.write(ra.gen, { version: 1, leases: [], by: 'a' });
  const wb = b.write(rb.gen, { version: 1, leases: [], by: 'b' });
  check('git bus: two writers on one generation: exactly one wins (force-with-lease), the other is told it lost', ra.gen === rb.gen && wa === true && wb === false && b.read().data.by === 'a', JSON.stringify({ wa, wb }));
  const codes = await race(4, {});
  const s2 = B.busStatus();
  check('git bus: four machines claiming at once all land (the losers re-read and re-apply)', codes.every((x) => x === 0) && s2.leases.filter((l) => /^racer/.test(l.host)).length === 4, JSON.stringify({ codes, n: s2.leases.length }));

  a.event('20270101T000000Z-here-aaaaaa.json', { kind: 'note', text: 'first' });
  let dupe = ''; try { b.event('20270101T000000Z-here-aaaaaa.json', { kind: 'note', text: 'second' }); } catch (e) { dupe = e.message; }
  check('git bus: an event name is create-only: a second push of it is refused (EEXIST), the first stays', /EEXIST/.test(dupe) && mk('cache-c').readEvent('20270101T000000Z-here-aaaaaa.json').data?.text === 'first', dupe);

  const seen = new Set();
  const e1 = B.eventsSince(seen); for (const x of e1.events) seen.add(x.name);
  B.note({ text: 'only this one is new' });
  const e2 = B.eventsSince(seen);
  check('git bus: eventsSince reads only events not seen yet', e1.ok && e1.events.length >= 3 && e2.ok && e2.events.length === 1 && e2.events[0].data?.text === 'only this one is new', JSON.stringify(e2.events.map((x) => x.name)));

  a.putPresence('tower one', { host: 'tower one', role: 'listener' });
  const pr = b.presence();
  check('git bus: presence is written per host (names %-encoded into the ref) and read back with its time', pr.some((p) => p.host === 'tower one' && Date.parse(p.at) > Date.now() - 600_000), JSON.stringify(pr));

  // Pruning: events older than keepDays go, at most once a day; newer ones stay.
  const old = '20250101T000000Z-here-bbbbbb.json';
  a.event(old, { kind: 'note', text: 'old' });
  const pruner = gitBusStore(bare, 'refs/tracegate/bus', { deadline: Date.now() + 60_000, cacheDir: path.join(tmp, 'cache-p'), keepDays: 30 });
  const dropped = pruner.prune();
  const names = pruner.eventNames();
  check('git bus: prune deletes events older than keepDays and keeps the rest', dropped === 1 && !names.includes(old) && names.includes('20270101T000000Z-here-aaaaaa.json'), JSON.stringify({ dropped, names }));
  check('git bus: prune runs at most once a day', pruner.prune() === 0);

  process.env.TRACEGATE_BUS = `git+${path.join(tmp, 'no-such-remote.git')}`;
  const un = B.busStatus();
  check('git bus: an unreachable remote is { ok: false } with the reason, never a throw', un.ok === false && /ls-remote|repository|not found|does not appear/i.test(un.why), JSON.stringify(un));
  process.env.TRACEGATE_BUS = `git+${bare}`; process.env.TRACEGATE_BUS_TIMEOUT_MS = '1';
  const t0 = Date.now(); const to = B.busStatus();
  check('git bus: every call shares one deadline', to.ok === false && /timed out/.test(to.why) && Date.now() - t0 < 5000, JSON.stringify(to));
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

// ── quiet devices: each host's newest sign of life ───────────────────────────
{
  const now = Date.parse('2027-01-01T12:00:00Z');
  const at = (min) => new Date(now - min * 60_000).toISOString();
  const name = (min, host) => `${at(min).replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${host}-abc123.json`;
  const hosts = B.hostsOf({
    eventNames: [name(40, 'mac-b'), name(60, 'mac-a'), name(30, 'pc-1')],
    leases: [{ host: 'mac-b', startedAt: at(40), leaseUntil: at(-20) }, { host: 'pc-1', startedAt: at(30), leaseUntil: at(-30) }],
    listeners: [{ host: 'box', at: at(50) }],
    presence: [{ host: 'pc-1', at: at(1) }],
    now, quietMin: 15,
  });
  const H = Object.fromEntries(hosts.map((h) => [h.host, h]));
  check('hosts: a host with a live lease and nothing for 40 min is quiet', H['mac-b'].quiet && ['event', 'lease'].includes(H['mac-b'].last.kind), JSON.stringify(H['mac-b']));
  check('hosts: a listener that stopped writing its presence is quiet', H.box.quiet && H.box.listener, JSON.stringify(H.box));
  check('hosts: an idle host with no lease and no listener is never quiet', !H['mac-a'].quiet && !H['mac-a'].liveLease);
  check('hosts: fresh presence is alive, and says presence was the newest signal (its work may be failing)', !H['pc-1'].quiet && H['pc-1'].last.kind === 'presence' && H['pc-1'].signals.event === at(30), JSON.stringify(H['pc-1']));
  // The listener writes its presence; status lists it.
  process.env.TRACEGATE_BUS = busDir; delete process.env.TRACEGATE_GCLOUD; delete process.env.TRACEGATE_BUS_TIMEOUT_MS;
  const hb = B.heartbeat('listener', { everyMs: 0 });
  const s = B.busStatus({ hosts: true });
  check('hosts: a listener\'s heartbeat is its sign of life in `bus status`', hb.ok && s.hosts.some((h) => h.host === 'here' && h.listener && h.signals.listener), JSON.stringify(s.hosts));
  const skip = B.heartbeat('listener', { everyMs: 60_000 });
  check('hosts: the heartbeat writes at most once per interval', skip.skipped === true);
  // An outside presence location (another tool's per-host files) counts too.
  const pres = path.join(tmp, 'presence'); fs.mkdirSync(pres, { recursive: true }); fs.writeFileSync(path.join(pres, 'other-mac.json'), '{}');
  process.env.TRACEGATE_BUS_PRESENCE = pres;
  const s2 = B.busStatus({ hosts: true });
  check('hosts: an outside presence location is read as a sign of life', s2.hosts.some((h) => h.host === 'other-mac' && h.last.kind === 'presence'), JSON.stringify(s2.hosts));
  delete process.env.TRACEGATE_BUS_PRESENCE;
  const out = cli(['bus', 'status']);
  check('hosts: `bus status` prints a line per host with its newest signal', /host\s+here\s+last (listener|event|lease)/.test(out.out), out.out);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n== bus tests: ${fail} FAILED, ${pass} passed ==` : `\n== bus tests: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
