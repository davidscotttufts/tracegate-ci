#!/usr/bin/env node
// Role tests (src/role/): a cross-machine lease with fencing.
//
// "Machines" are TRACEGATE_HOST values, each running the real CLI against one shared
// store: a directory (file://), a local bare git repository (git+), and Google Cloud
// Storage through a fake client that enforces generation preconditions as GCS does.
// Nothing here touches the network. The sign-in preflight runs against fake
// gcloud/firebase/gh binaries on PATH.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(PKG, 'src', 'cli.mjs');
let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-role-')));
const repo = path.join(tmp, 'webapp'); fs.mkdirSync(repo);
spawnSync('git', ['init', '-q', repo]);
const storeDir = path.join(tmp, 'roles');
const writeConfig = (roles) => fs.writeFileSync(path.join(repo, 'tracegate.config.json'), JSON.stringify({ roles: { store: `file://${storeDir}`, ...roles } }));
writeConfig({ pf: { preflight: 'echo checking >&2; exit 7' } });
const baseEnv = { ...process.env };
for (const k of Object.keys(baseEnv)) if (k.startsWith('TRACEGATE')) delete baseEnv[k];
Object.assign(baseEnv, { TRACEGATE_BROKER_DIR: path.join(tmp, 'broker'), TRACEGATE_BROKER_SOCKET: path.join(tmp, 'b.sock'), TRACEGATE_BROKER_CAPACITY: '2', TRACEGATE_BROKER_ADAPTIVE: 'off' });
const role = (host, args, extra = {}) => spawnSync(process.execPath, [CLI, 'role', ...args], { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: host, ...extra }, encoding: 'utf8', timeout: 30000 });
const roleAsync = (host, args, extra = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [CLI, 'role', ...args], { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: host, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  const r = { stdout: '', stderr: '' }; p.stdout.on('data', (d) => { r.stdout += d; }); p.stderr.on('data', (d) => { r.stderr += d; });
  p.on('exit', (status) => resolve({ ...r, status }));
});
const rec = (name) => JSON.parse(role('mac-a', ['status', name, '--json']).stdout || '{}').record;
const stopBroker = () => { try { process.kill(Number(fs.readFileSync(path.join(tmp, 'broker', 'broker.pid'), 'utf8')), 'SIGTERM'); } catch { /* none */ } };
process.on('exit', stopBroker);

// ── claim, renew, expiry ─────────────────────────────────────────────────────
{
  const a = role('mac-a', ['claim', 'cr', '--ttl', '1s']);
  check('claim: a free role is taken at epoch 1', a.status === 0 && rec('cr')?.epoch === 1 && rec('cr')?.holder?.host === 'mac-a', a.stdout + a.stderr);
  const b = role('mac-b', ['claim', 'cr']);
  check('claim: a live holder\'s role is refused with exit 3, naming the holder', b.status === 3 && /held by mac-a/.test(b.stderr), `${b.status} ${b.stderr}`);
  const r = role('mac-a', ['renew', 'cr', '--ttl', '1s']);
  check('renew: the holder extends its lease and keeps the epoch', r.status === 0 && rec('cr').epoch === 1, r.stderr);
  const okCheck = role('mac-a', ['check', 'cr', '--epoch', '1']);
  check('check: exit 0 while the epoch is current', okCheck.status === 0, okCheck.stderr);
  await sleep(1300);
  const exp = role('mac-a', ['check', 'cr', '--epoch', '1']);
  check('check: an expired lease fails check (exit 4)', exp.status === 4 && /expired/.test(exp.stderr), `${exp.status} ${exp.stderr}`);
  const b2 = role('mac-b', ['claim', 'cr']);
  const r2 = rec('cr');
  check('expiry: another machine may claim an expired role, and the epoch moves to 2', b2.status === 0 && r2.epoch === 2 && r2.holder.host === 'mac-b' && r2.history.at(-1).previous?.host === 'mac-a', b2.stdout + b2.stderr);
  const late = role('mac-a', ['renew', 'cr']);
  check('expiry: the old holder can no longer renew (exit 4)', late.status === 4, `${late.status} ${late.stderr}`);
  const rel = role('mac-b', ['release', 'cr']);
  check('release: frees the role and bumps the epoch', rel.status === 0 && rec('cr').holder === null && rec('cr').epoch === 3);
}

// ── two machines race for one role ───────────────────────────────────────────
{
  const delay = { TRACEGATE_ROLE_TEST_DELAY_MS: '400' }; // both read before either writes
  const [x, y] = await Promise.all([roleAsync('mac-a', ['claim', 'race'], delay), roleAsync('mac-b', ['claim', 'race'], delay)]);
  const codes = [x.status, y.status].sort().join(',');
  const loser = x.status === 3 ? x : y;
  check('race: of two simultaneous claims exactly one wins (exit 0) and the other gets exit 3', codes === '0,3', `${x.status} ${x.stderr} | ${y.status} ${y.stderr}`);
  check('race: ...the loser is told it lost the race', /lost the race/.test(loser.stderr), loser.stderr);
  check('race: ...and the record has one claim at epoch 1', rec('race')?.epoch === 1 && rec('race').history.length === 1);
}

// ── handover: an offer the next host accepts with its own preflight ───────────
{
  role('mac-a', ['claim', 'ho']);
  const h = role('mac-a', ['handover', 'ho', '--to', 'mac-b']);
  check('handover: the holder offers the role and keeps it until it is accepted', h.status === 0 && rec('ho').holder.host === 'mac-a' && rec('ho').offer?.to === 'mac-b' && role('mac-a', ['check', 'ho', '--epoch', '1']).status === 0, h.stdout + h.stderr);
  const c = role('mac-c', ['claim', 'ho']);
  check('handover: a third machine cannot use an offer made to another (exit 3)', c.status === 3, `${c.status} ${c.stderr}`);
  const b = role('mac-b', ['claim', 'ho']);
  const r = rec('ho');
  check('handover: the named host accepts by claiming: epoch 2, recorded as a handover from mac-a', b.status === 0 && r.epoch === 2 && r.holder.host === 'mac-b' && r.history.at(-1).action === 'handover' && r.history.at(-1).previous.host === 'mac-a' && !r.offer, JSON.stringify(r.history.at(-1)));
  check('handover: ...after which the old holder\'s check fails', role('mac-a', ['check', 'ho', '--epoch', '1']).status === 4);
}

// ── take: at any time, even from a live holder ───────────────────────────────
{
  role('mac-a', ['claim', 'tk']);
  const noReason = role('mac-b', ['take', 'tk']);
  check('take: needs a reason (exit 2)', noReason.status === 2 && /--reason/.test(noReason.stderr));
  const t = role('mac-b', ['take', 'tk', '--reason', 'mac-a sign-in expired']);
  const r = rec('tk');
  check('take: takes the role from a live holder, at a new epoch, with the reason and previous holder audited', t.status === 0 && r.epoch === 2 && r.holder.host === 'mac-b' && r.history.at(-1).action === 'take' && r.history.at(-1).reason === 'mac-a sign-in expired' && r.history.at(-1).previous?.host === 'mac-a' && r.history.at(-1).previous.live === true, JSON.stringify(r));
  const old = role('mac-a', ['check', 'tk', '--epoch', '1']);
  check('take: the old holder\'s `role check` now fails (exit 4)', old.status === 4 && /no longer current/.test(old.stderr), `${old.status} ${old.stderr}`);
}

// ── preflight ────────────────────────────────────────────────────────────────
{
  const mark = path.join(tmp, 'pf-ran');
  writeConfig({ pf: { preflight: 'echo checking >&2; exit 7' }, held: { preflight: `touch ${JSON.stringify(mark)}` } });
  role('mac-a', ['claim', 'held']); fs.rmSync(mark, { force: true });
  const h = role('mac-b', ['claim', 'held']);
  check('preflight: a claim that a live holder refuses runs no preflight', h.status === 3 && !fs.existsSync(mark), `${h.status} ${fs.existsSync(mark)}`);
  const p = role('mac-a', ['claim', 'pf']);
  check('preflight: a failing preflight blocks the claim (exit 5) and writes nothing', p.status === 5 && /preflight failed/.test(p.stderr) && !rec('pf'), `${p.status} ${p.stderr}`);
  const t = role('mac-a', ['take', 'pf', '--reason', 'r']);
  check('preflight: ...and blocks a take', t.status === 5 && !rec('pf'));
  const s = role('mac-a', ['take', 'pf', '--reason', 'emergency', '--skip-preflight']);
  check('preflight: take --skip-preflight works, loudly, and is recorded in the audit', s.status === 0 && /PREFLIGHT SKIPPED/.test(s.stderr) && rec('pf')?.history.at(-1).preflight === 'skipped', `${s.status} ${s.stderr}`);
}

// ── deploys: lease --role ────────────────────────────────────────────────────
const lease = (host, args) => spawnSync(process.execPath, [CLI, 'lease', '--quiet', ...args], { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: host }, encoding: 'utf8', timeout: 30000 });
{
  role('mac-a', ['claim', 'deployer']);
  const refused = lease('mac-b', ['--class', 'deploy', '--role', 'deployer', '--', process.execPath, '-e', 'console.log("SHIPPED")']);
  check('lease --role: refused (exit 4) on a host that does not hold the role, before it queues; the command does not run', refused.status === 4 && !refused.stdout.includes('SHIPPED') && /^tracegate lease: refused: .*not held by mac-b/m.test(refused.stderr), `${refused.status} ${refused.stdout} ${refused.stderr}`);
  const ok = lease('mac-a', ['--class', 'deploy', '--role', 'deployer', '--', process.execPath, '-e',
    `const r=require('child_process').spawnSync(process.execPath,[${JSON.stringify(CLI)},'role','check',process.env.TRACEGATE_ROLE,'--epoch',process.env.TRACEGATE_ROLE_EPOCH],{encoding:'utf8'}); console.log('EPOCH='+process.env.TRACEGATE_ROLE_EPOCH+' ROLE='+process.env.TRACEGATE_ROLE+' CHECK='+r.status)`]);
  check('lease --role: the holder\'s command runs with TRACEGATE_ROLE_EPOCH, and `role check` with it passes', ok.status === 0 && ok.stdout.includes(`EPOCH=${rec('deployer').epoch} ROLE=deployer CHECK=0`), `${ok.status} ${ok.stdout} ${ok.stderr}`);
}
{
  // A takeover mid-deploy: the running command is not killed; its check before the traffic shift fails.
  const gate = path.join(tmp, 'go');
  const p = spawn(process.execPath, [CLI, 'lease', '--quiet', '--class', 'deploy', '--role', 'deployer', '--', process.execPath, '-e',
    `const fs=require('fs'); const t=setInterval(()=>{ if(!fs.existsSync(${JSON.stringify(gate)})) return; clearInterval(t);
     const r=require('child_process').spawnSync(process.execPath,[${JSON.stringify(CLI)},'role','check','deployer','--epoch',process.env.TRACEGATE_ROLE_EPOCH],{encoding:'utf8'});
     if(r.status!==0){ console.log('STOPPED BEFORE SHIFT'); process.exit(r.status); } console.log('TRAFFIC SHIFTED'); },100);`],
  { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: 'mac-a' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  await sleep(1500);
  const t = role('mac-b', ['take', 'deployer', '--reason', 'mac-a is mid-deploy but unreachable']);
  fs.writeFileSync(gate, '');
  const code = await Promise.race([new Promise((r) => p.on('exit', r)), sleep(20000).then(() => 'timeout')]);
  check('take mid-deploy: the old holder\'s running deploy is not killed, and stops at its check before the traffic shift', t.status === 0 && code === 4 && out.includes('STOPPED BEFORE SHIFT') && !out.includes('TRAFFIC SHIFTED'), `${t.status} ${code} ${out}`);
}

// ── a requested deploy that needs the role: --on-demand AND --role ───────────
{
  role('mac-a', ['claim', 'shipper']);
  const events = () => fs.readFileSync(path.join(tmp, 'broker', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const waitFor = async (pred) => { for (let i = 0; i < 100; i++) { try { if (events().some(pred)) return true; } catch { /* no log yet */ } await sleep(100); } return false; };
  const bg = (host, args) => { const p = spawn(process.execPath, [CLI, 'lease', '--quiet', ...args], { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: host }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; }); return { p, out: () => out, code: new Promise((r) => p.on('exit', r)) }; };
  const done = path.join(tmp, 'hog-done');
  const hog = bg('mac-a', ['--class', 'gate', '--tokens', '2', '--label', 'od-hog', '--', process.execPath, '-e', `const fs=require('fs'); setInterval(()=>{ if(fs.existsSync(${JSON.stringify(done)})) process.exit(0); },100)`]);
  await waitFor((e) => e.type === 'grant' && events().some((x) => x.type === 'enqueue' && x.id === e.id && x.label === 'od-hog'));
  const queued = bg('mac-a', ['--class', 'gate', '--tokens', '2', '--label', 'od-queued-gate', '--', process.execPath, '-e', 'console.log("GATE")']);
  await waitFor((e) => e.type === 'enqueue' && e.label === 'od-queued-gate');
  const refused = spawnSync(process.execPath, [CLI, 'lease', '--quiet', '--class', 'deploy', '--tokens', '2', '--on-demand', '--role', 'shipper', '--label', 'od-refused', '--', process.execPath, '-e', 'console.log("SHIPPED")'], { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: 'mac-b' }, encoding: 'utf8', timeout: 30000 });
  check('on-demand + role: a requested deploy on a host without the role is refused (exit 4) and never queues', refused.status === 4 && !refused.stdout.includes('SHIPPED') && !events().some((e) => e.type === 'enqueue' && e.label === 'od-refused'), `${refused.status} ${refused.stdout} ${refused.stderr}`);
  const od = bg('mac-a', ['--class', 'deploy', '--tokens', '2', '--on-demand', '--role', 'shipper', '--label', 'od-deploy', '--', process.execPath, '-e', 'console.log("DEPLOY epoch=" + process.env.TRACEGATE_ROLE_EPOCH)']);
  await waitFor((e) => e.type === 'enqueue' && e.label === 'od-deploy');
  fs.writeFileSync(done, '');
  const [c1, c2] = await Promise.race([Promise.all([od.code, queued.code]), sleep(20000).then(() => ['timeout', 'timeout'])]);
  await hog.code;
  const ev = events(); const idOf = (label) => ev.find((e) => e.type === 'enqueue' && e.label === label)?.id;
  const seqOf = (label) => ev.find((e) => e.type === 'grant' && e.id === idOf(label))?.seq ?? Infinity;
  check('on-demand + role: the holder\'s requested deploy goes ahead of a gate queued before it, with the role\'s epoch', c1 === 0 && c2 === 0 && seqOf('od-deploy') < seqOf('od-queued-gate') && od.out().includes(`DEPLOY epoch=${rec('shipper').epoch}`) && ev.find((e) => e.type === 'enqueue' && e.label === 'od-deploy')?.onDemand === true,
    `${c1} ${c2} deploy@${seqOf('od-deploy')} gate@${seqOf('od-queued-gate')} ${od.out()}`);
}

// ── per-repo roles override the global one ───────────────────────────────────
{
  // The repo is "webapp" (its directory). mac-b holds the global deployer now.
  const g = JSON.parse(role('mac-a', ['status', 'deployer', '--json']).stdout);
  check('names: with no per-repo record, `deployer` resolves to the global role', g.role === 'deployer' && g.scope === 'global', JSON.stringify(g));
  role('mac-c', ['claim', 'deployer:webapp']);
  const r = JSON.parse(role('mac-a', ['status', 'deployer', '--json']).stdout);
  check('names: once deployer:webapp exists, `deployer` in this repo means it', r.role === 'deployer:webapp' && r.record.holder.host === 'mac-c', JSON.stringify(r));
  const l = lease('mac-b', ['--class', 'deploy', '--role', 'deployer', '--', process.execPath, '-e', 'console.log("SHIPPED")']);
  check('names: so the global holder cannot deploy this repo', l.status === 4 && !l.stdout.includes('SHIPPED'), `${l.status} ${l.stderr}`);
}

// ── the git store: one ref per role, push --force-with-lease ─────────────────
{
  const bare = path.join(tmp, 'roles.git'); spawnSync('git', ['init', '-q', '--bare', bare]);
  const { gitStore } = await import('../src/role/stores.mjs');
  const s1 = gitStore(`file://${bare}`); const s2 = gitStore(`file://${bare}`);
  const a = s1.read('deployer'); const b = s2.read('deployer');
  const w1 = s1.write('deployer', a.gen, { epoch: 1, who: 'one' }); const w2 = s2.write('deployer', b.gen, { epoch: 1, who: 'two' });
  check('git store: two writers at the same (absent) ref: exactly one push lands', w1 === true && w2 === false && s2.read('deployer').data.who === 'one', `${w1} ${w2}`);
  const c = s2.read('deployer'); const d = s1.read('deployer');
  const w3 = s2.write('deployer', c.gen, { epoch: 2, who: 'two' }); const w4 = s1.write('deployer', d.gen, { epoch: 2, who: 'one' });
  check('git store: ...and again at an existing ref (the sha is the generation)', w3 === true && w4 === false && s1.read('deployer').data.who === 'two', `${w3} ${w4}`);
  const ls = spawnSync('git', ['-C', bare, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).stdout.trim();
  check('git store: the role is one ref under refs/tracegate/roles', ls === 'refs/tracegate/roles/deployer', ls);
  const url = { TRACEGATE_ROLES_STORE: `git+file://${bare}#refs/tracegate/roles` };
  const x = role('mac-a', ['take', 'deployer', '--reason', 'git store test'], url);
  const y = role('mac-b', ['claim', 'deployer'], url);
  check('git store: through the CLI, a claim against a live holder is refused (exit 3)', x.status === 0 && y.status === 3, `${x.status} ${x.stderr} ${y.status} ${y.stderr}`);
}

// ── the GCS store: generation preconditions, with a fake client ──────────────
{
  const { gcsStore } = await import('../src/role/stores.mjs');
  // A fake bucket: objects with generations; cp honours --if-generation-match like GCS (412).
  const objects = new Map(); let nextGen = 1000; const calls = [];
  const fake = (args, input) => {
    calls.push(args);
    const [, verb, ...rest] = args;
    if (verb === 'objects' && rest[0] === 'describe') { const o = objects.get(rest[1]); return o ? { status: 0, stdout: `${o.gen}\n`, stderr: '' } : { status: 1, stdout: '', stderr: 'ERROR: (gcloud.storage.objects.describe) 404 No URLs matched' }; }
    if (verb === 'cat') { const [u, g] = rest[0].split('#'); const o = objects.get(u); return o && String(o.gen) === g ? { status: 0, stdout: o.body, stderr: '' } : { status: 1, stdout: '', stderr: '404 not found' }; }
    if (verb === 'cp') {
      const dst = rest[1]; const pre = rest.find((a) => a.startsWith('--if-generation-match='));
      const cur = objects.get(dst)?.gen ?? 0;
      if (pre && Number(pre.split('=')[1]) !== cur) return { status: 1, stdout: '', stderr: 'ERROR: HTTPError 412: At least one of the pre-conditions you specified did not hold.' };
      objects.set(dst, { gen: ++nextGen, body: input }); return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 2, stdout: '', stderr: `fake gcloud: ${args.join(' ')}` };
  };
  const s1 = gcsStore('gs://bucket/tg', fake); const s2 = gcsStore('gs://bucket/tg', fake);
  const a = s1.read('deployer'); const b = s2.read('deployer');
  check('gcs store: an absent role reads as generation 0', a.gen === 0 && a.data === null);
  const w1 = s1.write('deployer', a.gen, { epoch: 1 }); const w2 = s2.write('deployer', b.gen, { epoch: 1, late: true });
  check('gcs store: two create-only writes at generation 0: exactly one lands, the other is a lost race (412 → false)', w1 === true && w2 === false && !s1.read('deployer').data.late, `${w1} ${w2}`);
  const c = s1.read('deployer'); const d = s2.read('deployer');
  const w3 = s2.write('deployer', d.gen, { epoch: 2 }); const w4 = s1.write('deployer', c.gen, { epoch: 2, late: true });
  check('gcs store: ...and two updates at the same generation', w3 === true && w4 === false, `${w3} ${w4}`);
  check('gcs store: every write carries --if-generation-match, and reads are pinned to a generation', calls.filter((x) => x[1] === 'cp').every((x) => x.some((y) => /^--if-generation-match=\d+$/.test(y))) && calls.filter((x) => x[1] === 'cat').every((x) => /#\d+$/.test(x[2])));
  check('gcs store: the object is <prefix>/roles/<role>.json', objects.has('gs://bucket/tg/roles/deployer.json'), JSON.stringify([...objects.keys()]));
  const bad = gcsStore('gs://bucket/tg', () => ({ status: 1, stdout: '', stderr: 'ERROR: 403 Permission denied' }));
  let threw = ''; try { bad.write('deployer', 0, {}); } catch (e) { threw = e.message; }
  check('gcs store: any other failure is an error, never a silent lost race', /403/.test(threw), threw);
}

// ── the sign-in preflight example ────────────────────────────────────────────
{
  const bin = path.join(tmp, 'fakebin'); fs.mkdirSync(bin);
  const TOKEN = 'ya29.FAKE-TOKEN-must-not-print'; const GHTOKEN = 'gho_FAKEGHTOKENmustnotprint'; const KEY = 'FAKE-PRIVATE-KEY-must-not-print';
  const fakeBin = (name, body) => { const f = path.join(bin, name); fs.writeFileSync(f, `#!/usr/bin/env bash\n${body}\n`); fs.chmodSync(f, 0o755); };
  fakeBin('gcloud', `case "$*" in
  "config get-value account") echo dev@example.com;;
  "auth print-access-token") [ "\${FAKE_GCLOUD:-ok}" = ok ] && { echo ${TOKEN}; exit 0; }; echo "ERROR: Reauthentication required. token ${TOKEN}" >&2; exit 1;;
  "auth application-default print-access-token") echo ${TOKEN}; exit 0;;
  *) exit 2;; esac`);
  fakeBin('firebase', `[ "\${FAKE_FIREBASE:-ok}" = ok ] && { echo "project-a ${TOKEN}"; exit 0; }; echo "Error: Failed to authenticate, have you run firebase login?" >&2; exit 1`);
  fakeBin('gh', `[ "\${FAKE_GH:-ok}" = ok ] && { printf 'github.com\\n  ✓ Logged in to github.com account octocat (keyring)\\n  - Token: ${GHTOKEN}\\n' >&2; exit 0; }; echo "You are not logged into any GitHub hosts." >&2; exit 1`);
  const script = path.join(PKG, 'examples', 'preflight-signins.sh');
  const run = (extra = {}) => { const r = spawnSync('bash', [script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GOOGLE_APPLICATION_CREDENTIALS: '', ...extra }, encoding: 'utf8', timeout: 20000 }); r.all = r.stdout + r.stderr; return r; };
  const secret = (s) => s.includes(TOKEN) || s.includes(GHTOKEN) || s.includes(KEY) || /ya29\.|gho_/.test(s);
  const ok = run();
  check('signins: all three signed in → exit 0, with the account names', ok.status === 0 && /Google Cloud: dev@example\.com/.test(ok.all) && /GitHub: octocat/.test(ok.all) && /ok +Firebase/.test(ok.all), ok.all);
  check('signins: ...and no token is printed', !secret(ok.all), ok.all);
  const g = run({ FAKE_GCLOUD: 'expired' });
  check('signins: an expired gcloud sign-in → non-zero, naming it and its headless renewal command', g.status !== 0 && /FAILED +Google Cloud: dev@example\.com/.test(g.all) && g.all.includes('gcloud auth login dev@example.com --no-browser') && /remote-bootstrap/.test(g.all), g.all);
  check('signins: ...without echoing the token in the error output', !secret(g.all), g.all);
  const f = run({ FAKE_FIREBASE: 'expired' });
  check('signins: an expired Firebase sign-in names `firebase login --reauth --no-localhost`', f.status !== 0 && f.all.includes('firebase login --reauth --no-localhost') && !secret(f.all), f.all);
  const h = run({ FAKE_GH: 'expired' });
  check('signins: an expired GitHub sign-in names `gh auth login` and the device page', h.status !== 0 && h.all.includes('gh auth login') && h.all.includes('github.com/login/device') && !secret(h.all), h.all);
  const keyFile = path.join(tmp, 'sa.json'); fs.writeFileSync(keyFile, JSON.stringify({ type: 'service_account', client_email: 'deployer@proj.iam.gserviceaccount.com', private_key: `-----BEGIN PRIVATE KEY-----\n${KEY}\n-----END PRIVATE KEY-----\n` }), { mode: 0o600 }); // leak-check: allow (a fake key the credential scan must refuse)
  const sa = run({ FAKE_GCLOUD: 'expired', FAKE_FIREBASE: 'expired', GOOGLE_APPLICATION_CREDENTIALS: keyFile });
  check('signins: a readable GOOGLE_APPLICATION_CREDENTIALS key passes Google and Firebase from the service account, and says so', sa.status === 0 && /from the service account deployer@proj\.iam\.gserviceaccount\.com/.test(sa.all), sa.all);
  check('signins: ...reading only its client_email, never the key', !secret(sa.all) && !sa.all.includes('PRIVATE KEY'), sa.all);
  const missing = run({ GOOGLE_APPLICATION_CREDENTIALS: path.join(tmp, 'nope.json') });
  check('signins: a GOOGLE_APPLICATION_CREDENTIALS that is not readable fails', missing.status !== 0 && /not a readable file/.test(missing.all), missing.all);
}

// ── the pool: which devices may deploy which project ─────────────────────────
{
  const cli = (host, args, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: host, ...extra }, encoding: 'utf8', timeout: 30000 });
  const snap = (host = 'mac-a', project) => JSON.parse(cli(host, ['deploy-target', 'show', ...(project ? [project] : []), '--json']).stdout || '{}');
  const mark = path.join(tmp, 'shop-pf');
  writeConfig({ 'deployer:shop': { preflight: `touch ${JSON.stringify(mark)}` } });

  const none = snap('mac-a', 'shop');
  check('pool: with no pool record every project is unrestricted', none.schema === 'tracegate.deploy-targets/v1' && none.projects[0]?.rule === 'unrestricted' && none.projects[0].thisDevice.ok === true, JSON.stringify(none));
  const j = [cli('mac-a', ['pool', 'join', '--capabilities', 'gate,deploy']), cli('mac-b', ['pool', 'join', '--capabilities', 'gate,deploy', '--kind', 'mac']),
    cli('mac-a', ['pool', 'device', 'set', 'gate-box', '--capabilities', 'gate', '--kind', 'linux']),
    cli('mac-a', ['pool', 'device', 'set', 'cloud-runner', '--capabilities', 'deploy', '--kind', 'cloud'])];
  const s0 = snap();
  check('pool: devices join with capabilities; a gate-only box and a cloud deploy runner are just devices', j.every((r) => r.status === 0) && s0.devices.length === 4 && s0.gateDevices.join() === 'gate-box,mac-a,mac-b' && s0.deployDevices.join() === 'cloud-runner,mac-a,mac-b' && s0.devices.find((d) => d.name === 'cloud-runner').kind === 'cloud', JSON.stringify(s0.devices) + j.map((r) => r.stderr).join());
  const noJoin = cli('mac-a', ['pool', 'join']);
  check('pool: join without --capabilities is refused (exit 2)', noJoin.status === 2 && /--capabilities is required/.test(noJoin.stderr), noJoin.stderr);

  const gateOnly = cli('mac-a', ['deploy-target', 'set', 'shop', 'gate-box']);
  const ghost = cli('mac-a', ['deploy-target', 'set', 'shop', 'mac-ghost']);
  check('deploy-target: a device without the deploy capability, or not in the pool, cannot be a target (exit 2)', gateOnly.status === 2 && /lacks the deploy capability/.test(gateOnly.stderr) && ghost.status === 2 && /not in the pool/.test(ghost.stderr), `${gateOnly.stderr} ${ghost.stderr}`);
  const set = cli('mac-a', ['deploy-target', 'set', 'shop', 'cloud-runner', 'mac-b', '--reason', 'runner first']);
  const s1 = snap('mac-a', 'shop').projects[0];
  const h1 = snap().history.at(-1);
  check('deploy-target: set records an ordered list, the first is the primary, and the change is audited', set.status === 0 && s1.rule === 'list' && s1.devices.join() === 'cloud-runner,mac-b' && s1.primary === 'cloud-runner' && h1.action === 'target-set' && h1.subject === 'shop' && h1.host === 'mac-a' && h1.reason === 'runner first', JSON.stringify({ s1, h1 }) + set.stderr);

  fs.rmSync(mark, { force: true });
  const refused = role('mac-a', ['claim', 'deployer:shop']);
  check('deploy-target: a device not in the list cannot claim deployer:<project> (exit 7), runs no preflight, writes nothing', refused.status === 7 && /not a deploy target for shop/.test(refused.stderr) && !fs.existsSync(mark) && !rec('deployer:shop'), `${refused.status} ${refused.stderr}`);
  const tk = role('mac-a', ['take', 'deployer:shop', '--reason', 'try anyway']);
  check('deploy-target: ...nor take it (exit 7)', tk.status === 7 && !rec('deployer:shop'), `${tk.status} ${tk.stderr}`);
  const runner = role('cloud-runner', ['claim', 'deployer:shop']);
  check('deploy-target: a listed device claims it (a cloud runner like any other)', runner.status === 0 && rec('deployer:shop')?.holder.host === 'cloud-runner' && fs.existsSync(mark), runner.stdout + runner.stderr);
  const ho = role('cloud-runner', ['handover', 'deployer:shop', '--to', 'mac-a']);
  check('deploy-target: a handover cannot be offered to a device outside the list (exit 7)', ho.status === 7 && !rec('deployer:shop').offer, `${ho.status} ${ho.stderr}`);
  const busy = role('mac-b', ['claim', 'deployer:shop']);
  check('deploy-target: a second listed device still waits for the live holder (exit 3): the lease prevents two deploys', busy.status === 3, `${busy.status} ${busy.stderr}`);

  // The user moves the project to mac-b while cloud-runner holds the role mid-deploy.
  const move = cli('mac-b', ['deploy-target', 'set', 'shop', 'mac-b', '--reason', 'runner is down']);
  check('deploy-target: changing the target says the dropped holder will stop at its check', move.status === 0 && /cloud-runner holds deployer:shop at epoch 1 and is no longer a target/.test(move.stdout), move.stdout + move.stderr);
  const fenced = role('cloud-runner', ['check', 'deployer:shop', '--epoch', '1']);
  check('deploy-target: the dropped holder\'s `role check` fails (exit 4) before its irreversible step', fenced.status === 4 && /deploy target changed/.test(fenced.stderr), `${fenced.status} ${fenced.stderr}`);
  const noRenew = role('cloud-runner', ['renew', 'deployer:shop']);
  check('deploy-target: ...and it cannot renew (exit 7)', noRenew.status === 7, `${noRenew.status} ${noRenew.stderr}`);
  const moved = role('mac-b', ['claim', 'deployer:shop']);
  const r2 = rec('deployer:shop');
  check('deploy-target: the new target claims from the dropped live holder at a new epoch, audited', moved.status === 0 && r2.epoch === 2 && r2.holder.host === 'mac-b' && r2.history.at(-1).previous?.host === 'cloud-runner' && /no longer lists cloud-runner/.test(r2.history.at(-1).reason), JSON.stringify(r2.history.at(-1)) + moved.stderr);
  const sh = snap('mac-a', 'shop').projects[0];
  check('deploy-target: show names the holder now, its epoch, and whether this device may deploy', sh.holder?.host === 'mac-b' && sh.holder.epoch === 2 && sh.holder.live && sh.holder.allowed && sh.thisDevice.ok === false, JSON.stringify(sh));

  // "any" and the "*" default.
  cli('mac-a', ['deploy-target', 'set', '*', 'any']);
  const anyOk = role('mac-a', ['claim', 'deployer:blog']);
  const anyGate = role('gate-box', ['claim', 'deployer:docs']);
  const anyStranger = role('mac-z', ['claim', 'deployer:docs']);
  check('deploy-target "*" any: a deploy-capable device may claim a project with no entry of its own; a gate-only or unknown device may not (exit 7)', anyOk.status === 0 && anyGate.status === 7 && anyStranger.status === 7 && /from "\*"/.test(anyStranger.stderr), `${anyOk.status} ${anyGate.status} ${anyStranger.status} ${anyStranger.stderr}`);
  const clr = cli('mac-a', ['deploy-target', 'clear', '*']);
  const free = role('mac-z', ['claim', 'deployer:docs']);
  const gateBox = role('gate-box', ['claim', 'deployer:wiki']);
  check('deploy-target clear: with no target an unknown device keeps today\'s behaviour, but a device recorded without "deploy" is refused', clr.status === 0 && free.status === 0 && gateBox.status === 7 && /without the deploy capability/.test(gateBox.stderr), `${clr.status} ${free.status} ${gateBox.status} ${gateBox.stderr}`);

  const rm = cli('mac-a', ['pool', 'device', 'remove', 'mac-b']);
  const strip = cli('mac-a', ['pool', 'device', 'set', 'mac-b', '--capabilities', 'gate']);
  check('pool: a device a target lists cannot be removed or lose "deploy" (exit 2)', rm.status === 2 && strip.status === 2 && /deploy target for shop/.test(rm.stderr), `${rm.stderr} ${strip.stderr}`);
  const at = role('mac-a', ['status', '@pool']);
  check('pool: "@pool" is reserved, not a role', at.status === 2 && /reserved/.test(at.stderr), at.stderr);

  // Two devices change the pool at the same moment: both changes land (CAS, re-read, re-apply).
  const delay = { TRACEGATE_ROLE_TEST_DELAY_MS: '400' };
  const run2 = (host, args) => new Promise((resolve) => { const p = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: host, ...delay }, stdio: 'ignore' }); p.on('exit', resolve); });
  const codes = await Promise.all([run2('mac-a', ['deploy-target', 'set', 'p1', 'mac-a']), run2('mac-b', ['deploy-target', 'set', 'p2', 'mac-b'])]);
  const both = snap();
  check('pool race: two simultaneous changes both land; neither overwrites the other', codes.join() === '0,0' && both.projects.some((p) => p.project === 'p1') && both.projects.some((p) => p.project === 'p2'), `${codes} ${both.projects.map((p) => p.project)}`);

  // MCP: read always; set only with --allow-write.
  const mcpCall = async (args, calls) => {
    const p = spawn(process.execPath, [CLI, 'mcp', ...args], { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: 'mac-a' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const answers = []; let buf = '';
    p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { answers.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
    calls.forEach(([method, params], i) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method, params }) + '\n'));
    for (let i = 0; i < 100 && answers.length < calls.length; i++) await sleep(100);
    p.stdin.end();
    return (id) => answers.find((a) => a.id === id);
  };
  const ro = await mcpCall([], [['tools/list', {}], ['tools/call', { name: 'deploy_targets', arguments: { project: 'shop' } }]]);
  const roNames = ro(1)?.result?.tools?.map((t) => t.name) ?? [];
  check('MCP: deploy_targets is a read tool; deploy_target_set is not listed without --allow-write', roNames.includes('deploy_targets') && !roNames.includes('deploy_target_set') && ro(2)?.result?.structuredContent?.projects?.[0]?.holder?.host === 'mac-b', JSON.stringify(ro(2)));
  const rw = await mcpCall(['--allow-write'], [['tools/call', { name: 'deploy_target_set', arguments: { project: 'shop', devices: ['mac-a', 'mac-b'], reason: 'from an agent' } }]]);
  const after = snap('mac-a', 'shop').projects[0];
  check('MCP: deploy_target_set changes the target with --allow-write, audited', !rw(1)?.result?.isError && after.devices.join() === 'mac-a,mac-b' && snap().history.at(-1).reason === 'from an agent', JSON.stringify(rw(1)));
}

// ── pool listen: presence, the spool, one per machine; pool who ─────────────
{
  const bus = path.join(tmp, 'listen-bus');
  const pstate = (h) => path.join(tmp, `pool-state-${h}`);
  const env = (h) => ({ TRACEGATE_BUS: bus, TRACEGATE_POOL_STATE: pstate(h), TRACEGATE_DEPLOY_CONFIG: path.join(tmp, 'no-deploy.json') });
  const pl = (h, args) => spawnSync(process.execPath, [CLI, 'pool', ...args], { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: h, ...env(h) }, encoding: 'utf8', timeout: 30000 });
  const first = pl('laptop-1', ['listen', '--once']);
  const pres = JSON.parse(fs.readFileSync(path.join(bus, 'presence', 'laptop-1.json'), 'utf8'));
  check('pool listen: writes this machine\'s presence (schema, pid, interval, version) and ends cleanly with --once', first.status === 0 && pres.schema === 'tracegate.presence/v1' && pres.host === 'laptop-1' && pres.stoppedAt && typeof pres.version === 'string', `${first.status} ${first.stderr}`);
  spawnSync(process.execPath, [CLI, 'bus', 'note', '--text', 'hello laptop-1', '--to', 'laptop-1'], { cwd: repo, env: { ...baseEnv, TRACEGATE_HOST: 'laptop-2', TRACEGATE_BUS: bus }, encoding: 'utf8' });
  pl('laptop-1', ['listen', '--once']);
  const spool = fs.readFileSync(path.join(pstate('laptop-1'), 'bus-spool.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  check('pool listen: new bus events land in the local spool, one JSON line each, with the event name', spool.length === 1 && spool[0].text === 'hello laptop-1' && spool[0].name.endsWith('.json'), JSON.stringify(spool));
  pl('laptop-1', ['listen', '--once']);
  check('pool listen: an event is spooled once', fs.readFileSync(path.join(pstate('laptop-1'), 'bus-spool.jsonl'), 'utf8').trim().split('\n').length === 1);
  // one per machine: a live lock holder (another process) makes a second copy exit 0 at once
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(pstate('laptop-1'), 'listen.lock'), JSON.stringify({ pid: holder.pid, startedAt: new Date().toISOString() }));
  const t0 = fs.statSync(path.join(bus, 'presence', 'laptop-1.json')).mtimeMs;
  const second = pl('laptop-1', ['listen', '--once']);
  check('pool listen: a second copy on the same machine exits 0 and writes nothing', second.status === 0 && /already running on this machine \(pid \d+\)/.test(second.stdout) && fs.statSync(path.join(bus, 'presence', 'laptop-1.json')).mtimeMs === t0, second.stdout + second.stderr);
  holder.kill();
  await sleep(200);
  const third = pl('laptop-1', ['listen', '--once']);
  check('pool listen: a lock whose process is gone is taken over', third.status === 0 && !/already running/.test(third.stdout) && !fs.existsSync(path.join(pstate('laptop-1'), 'listen.lock')), third.stdout + third.stderr);
  const { instanceLock } = await import('../src/instance-lock.mjs');
  const lf = path.join(tmp, 'il', 'x.lock');
  const a = instanceLock(lf, { pid: 101, alive: () => true });
  const b = instanceLock(lf, { pid: 202, alive: () => true });
  const c = instanceLock(lf, { pid: 303, alive: () => false });
  check('instance lock: held → refused with the holder; dead holder → taken; only the owner releases', a.ok && !b.ok && b.holder.pid === 101 && c.ok && (a.release(), fs.existsSync(lf)) && (c.release(), !fs.existsSync(lf)));
  // pool who: presence beside the pool record
  pl('laptop-2', ['listen', '--once']);
  const w = JSON.parse(pl('laptop-1', ['who', '--json']).stdout || '{}');
  const d1 = w.devices?.find((d) => d.name === 'laptop-1');
  check('pool who: lists every machine seen on the bus with its state and last-seen age', w.devices?.length >= 2 && d1?.state === 'stopped' && Number.isInteger(d1.lastSeenS), JSON.stringify(w));
  const { whoRows } = await import('../src/role/pool-listen.mjs');
  const rows = whoRows([{ host: 'laptop-1', online: true, ageS: 3, version: '1' }, { host: 'laptop-3', online: false, ageS: 999 }], { devices: { 'Laptop-1': { capabilities: ['deploy'] }, 'build-box': { capabilities: ['gate'] } } });
  check('pool who: joins presence to the pool record by name (any case); registered but silent is "never seen"', rows[0].name === 'laptop-1' && rows[0].state === 'online' && rows[0].capabilities.join() === 'deploy' && rows.find((r) => r.name === 'build-box')?.state === 'never seen' && rows.find((r) => r.name === 'laptop-3')?.state === 'stale' && !rows.find((r) => r.name === 'laptop-3').registered, JSON.stringify(rows));
}

// ── pool listen --install: macOS, Linux and Windows, planned as data ─────────
{
  const S = await import('../src/role/pool-service.mjs');
  const L = await import('../src/role/pool-listen.mjs');
  const env = { TRACEGATE_BUS: 'gs://example-bus/bus', TRACEGATE_HOST: 'laptop-1', PATH: '/opt/node 22/bin:/usr/bin' }; // leak-check: allow (an example bucket)
  // macOS
  const mac = S.servicePlan({ platform: 'darwin', home: '/Users/you', uid: 501, node: '/opt/node 22/bin/node', cli: '/opt/tg & co/src/cli.mjs', env, stateDir: '/Users/you/.local/state/tracegate/pool', stopSec: 30 });
  const pl = mac.files[0].content;
  let lint = 'skipped';
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/plutil')) { const f = path.join(tmp, 'agent.plist'); fs.writeFileSync(f, pl); lint = spawnSync('/usr/bin/plutil', ['-lint', f], { encoding: 'utf8' }).status === 0 ? 'ok' : 'bad'; }
  check('install (macOS): a LaunchAgent that starts at login, restarts at most once a minute, with the paths escaped', mac.file === '/Users/you/Library/LaunchAgents/dev.tracegate.pool-listen.plist' && /<key>RunAtLoad<\/key><true\/>/.test(pl) && /<key>KeepAlive<\/key><true\/>/.test(pl) && /<key>ThrottleInterval<\/key><integer>60<\/integer>/.test(pl) && pl.includes('<string>/opt/tg &amp; co/src/cli.mjs</string>') && pl.includes('<key>TRACEGATE_BUS</key>') && lint !== 'bad', `${lint}\n${pl}`);
  check('install (macOS): loaded with launchctl bootstrap gui/<uid>, removed with bootout', mac.install.map((c) => c.argv.join(' ')).join(' | ') === 'launchctl bootout gui/501/dev.tracegate.pool-listen | launchctl bootstrap gui/501 /Users/you/Library/LaunchAgents/dev.tracegate.pool-listen.plist' && mac.install[0].mayFail && mac.uninstall[0].argv.join(' ') === 'launchctl bootout gui/501/dev.tracegate.pool-listen');
  // Linux
  const lin = S.servicePlan({ platform: 'linux', home: '/home/you', node: '/opt/node 22/bin/node', cli: '/opt/tg/src/cli.mjs', env: { ...env, TRACEGATE_ROLES_STORE: 'file:///srv/100%/roles' }, stateDir: '/home/you/.local/state/tracegate/pool', stopSec: 9300 });
  const unit = lin.files[0].content;
  check('install (Linux): a systemd user unit, Restart=always every 60 s, arguments quoted and % escaped', lin.file === '/home/you/.config/systemd/user/tracegate-pool-listen.service' && unit.includes('ExecStart="/opt/node 22/bin/node" "/opt/tg/src/cli.mjs" pool listen') && /^Restart=always$/m.test(unit) && /^RestartSec=60$/m.test(unit) && unit.includes('Environment="TRACEGATE_ROLES_STORE=file:///srv/100%%/roles"') && /^TimeoutStopSec=9300$/m.test(unit) && /^WantedBy=default.target$/m.test(unit), unit);
  check('install (Linux): daemon-reload then enable --now, after checking for a user manager; the linger hint is printed', lin.precheck.argv.join(' ') === 'systemctl --user show-environment' && lin.install.map((c) => c.argv.join(' ')).join(' | ') === 'systemctl --user daemon-reload | systemctl --user enable --now tracegate-pool-listen.service' && lin.notes.some((n) => /loginctl enable-linger/.test(n)));
  // Windows: a path with a space and an apostrophe
  const wenv = { TRACEGATE_BUS: 'gs://example-bus/bus', PATH: 'C:\\Program Files\\nodejs;C:\\Windows\\System32' }; // leak-check: allow (an example bucket)
  const win = S.servicePlan({ platform: 'win32', home: "C:\\Users\\o'neil sam", node: 'C:\\Program Files\\nodejs\\node.exe', cli: "C:\\Users\\o'neil sam\\AppData\\Roaming\\npm\\node_modules\\tracegate-ci\\src\\cli.mjs", env: wenv, stateDir: "C:\\Users\\o'neil sam\\AppData\\Local\\tracegate\\pool", appData: "C:\\Users\\o'neil sam\\AppData\\Roaming" });
  const [cmd, vbs] = win.files.map((f) => f.content);
  check('install (Windows): a .cmd loop with quoted paths that stops on the stop file and restarts after 60 s', cmd.includes(`"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\o'neil sam\\AppData\\Roaming\\npm\\node_modules\\tracegate-ci\\src\\cli.mjs" pool listen >> "C:\\Users\\o'neil sam\\AppData\\Local\\tracegate\\pool\\listen.log" 2>&1`) && cmd.includes('set "TRACEGATE_BUS=gs://example-bus/bus"') && /timeout \/t 60/.test(cmd) && (cmd.match(/if exist "[^"]+\\stop" goto end/g) ?? []).length === 2 && cmd.includes('\r\n'), cmd); // leak-check: allow (an example bucket)
  check('install (Windows): a hidden launcher (wscript, window 0, no wait)', vbs.startsWith('CreateObject("WScript.Shell").Run """C:\\Users\\o\'neil sam\\AppData\\Local\\tracegate\\pool\\pool-listen.cmd""", 0, False'), vbs);
  const ps = win.install[0];
  const decoded = Buffer.from(ps.argv.at(-1), 'base64').toString('utf16le');
  check('install (Windows): a per-user logon task through Register-ScheduledTask, with the launcher path quoted for PowerShell', ps.argv.slice(0, 6).join(' ') === 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand' && decoded === ps.script && decoded.includes(`-Argument '"C:\\Users\\o''neil sam\\AppData\\Local\\tracegate\\pool\\pool-listen.vbs"'`) && /-AtLogOn -User \$me/.test(decoded) && /-RunLevel Limited/.test(decoded) && /-RestartCount 999/.test(decoded) && decoded.includes("-TaskName 'tracegate pool listen'"), decoded);
  check('install (Windows): a % in a value is doubled for cmd.exe, and a quote is refused', S.windowsLoop({ node: 'n', cli: 'c', env: { X: '50%' }, logFile: 'l', stopFile: 's' }).includes('set "X=50%%"') && (() => { try { S.windowsLoop({ node: 'n"', cli: 'c', env: {}, logFile: 'l', stopFile: 's' }); return false; } catch { return true; } })());
  // carrying it out, with fake runners
  const fake = (fails = []) => { const d = { ran: [], wrote: {}, removed: [], lines: [], stopped: 0 }; Object.assign(d, { run: (argv) => { d.ran.push(argv[0] === 'powershell.exe' ? 'powershell' : argv.join(' ')); return { status: fails.some((f) => argv.join(' ').startsWith(f)) ? 1 : 0, stdout: '', stderr: 'Access is denied.' }; }, write: (f, c) => { d.wrote[f] = c; }, remove: (f) => { d.removed.push(f); }, exists: (f) => f in d.wrote || f.endsWith('.plist'), print: (l) => d.lines.push(l), stopRunning: () => { d.stopped++; } }); return d; };
  const dm = fake();
  const code = S.carryOut('install', mac, dm);
  check('install: writes the file, then runs the commands in order, and prints both', code === 0 && Object.keys(dm.wrote).join() === mac.file && dm.ran.join(' | ') === mac.install.map((c) => c.argv.join(' ')).join(' | ') && dm.lines.some((l) => l.startsWith(`wrote ${mac.file}`)) && dm.lines.some((l) => l.startsWith('$ launchctl bootstrap')), dm.lines.join('\n'));
  const dd = fake();
  S.carryOut('install', win, dd, { dryRun: true });
  check('install --dry-run: prints every file and command (the PowerShell too), writes and runs nothing', !Object.keys(dd.wrote).length && !dd.ran.length && dd.lines.some((l) => l.startsWith('would write') && l.endsWith('pool-listen.cmd:')) && dd.lines.some((l) => l.includes('Register-ScheduledTask')), dd.lines.join('\n'));
  const dw = fake(['powershell.exe']);
  const wcode = S.carryOut('install', win, dw);
  check('install (Windows): a task that cannot be registered falls back to the Startup folder', wcode === 0 && win.startup in dw.wrote && dw.ran.at(-1).startsWith('wscript.exe ') && dw.removed.includes(win.stopFile) && win.startup.endsWith('\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\tracegate-pool-listen.vbs'), JSON.stringify(dw));
  const dl = fake(['systemctl --user show-environment']);
  check('install (Linux): no systemd user manager → nothing written, exit 1, and what to do instead', S.carryOut('install', lin, dl) === 1 && !Object.keys(dl.wrote).length && dl.lines.some((l) => /@reboot/.test(l)), dl.lines.join('\n'));
  const du = fake(); du.wrote[win.cmdFile ?? win.files[0].path] = 'x'; du.wrote[win.startup] = 'x';
  S.carryOut('uninstall', win, du);
  check('uninstall (Windows): leaves the stop file first, unregisters the task, stops the running listener, removes the files', du.wrote[win.stopFile] === 'stop\n' && du.ran[0] === 'powershell' && du.stopped === 1 && du.removed.includes(win.startup) && du.removed.includes(win.files[0].path));
  const dmu = fake(); S.carryOut('uninstall', mac, dmu);
  check('uninstall (macOS): bootout, then the plist is removed', dmu.ran[0] === 'launchctl bootout gui/501/dev.tracegate.pool-listen' && dmu.removed.includes(mac.file));
  // the environment the service gets
  let refused = ''; try { L.serviceEnv({ bus: null, s: { host: 'h', url: null } }); } catch (e) { refused = e.message; }
  const se = L.serviceEnv({ env: { PATH: '/opt/gc/bin:/usr/bin' }, platform: 'linux', exists: (f) => f === '/opt/gc/bin/gcloud', node: '/opt/node/bin/node', bus: 'file:///srv/bus', s: { host: 'laptop-1', url: 'file:///srv/roles' } });
  const sw = L.serviceEnv({ env: { Path: 'C:\\Program Files\\nodejs;C:\\sdk\\bin', PATHEXT: '.EXE;.CMD', SystemRoot: 'C:\\Windows' }, platform: 'win32', exists: (f) => f === 'C:\\sdk\\bin\\gcloud.cmd', node: 'C:\\Program Files\\nodejs\\node.exe', bus: 'file:///srv/bus', s: { host: 'pc-1', url: null } });
  check('install: the service gets the bus, role store and host resolved now, and a PATH with node and gcloud; no bus is refused', /no bus to listen on/.test(refused) && se.TRACEGATE_BUS === 'file:///srv/bus' && se.TRACEGATE_ROLES_STORE === 'file:///srv/roles' && se.TRACEGATE_HOST === 'laptop-1' && se.PATH.split(':').slice(0, 2).join() === '/opt/node/bin,/opt/gc/bin' && sw.PATH.startsWith('C:\\Program Files\\nodejs;C:\\sdk\\bin;C:\\Windows\\System32'), JSON.stringify({ se, sw }));
  check('install: the stop timeout covers the longest deploy (install + run + grace, plus 5 min)', L.stopSecFor(null) === 30 && L.stopSecFor({ projects: { a: { installMaxMin: 30, maxMin: 90, stopGraceMin: 30 }, b: { installMaxMin: 10, maxMin: 200, stopGraceMin: 10 } } }) === 220 * 60 + 300);
  const poolDirs = [L.poolStateDir({ env: {}, home: '/home/you', platform: 'linux' }), L.poolStateDir({ env: { LOCALAPPDATA: 'C:\\Users\\sam\\AppData\\Local' }, home: 'C:\\Users\\sam', platform: 'win32' }), L.poolStateDir({ env: { TRACEGATE_POOL_STATE: '/x' }, home: '/h', platform: 'darwin' })];
  check('pool state dir: per user, per platform, or TRACEGATE_POOL_STATE', poolDirs.join(' | ') === '/home/you/.local/state/tracegate/pool | C:\\Users\\sam\\AppData\\Local\\tracegate\\pool | /x', poolDirs.join(' | '));
}

stopBroker();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n== role tests: ${fail} FAILED, ${pass} passed ==` : `\n== role tests: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
