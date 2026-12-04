#!/usr/bin/env node
// Prune tests (src/prune.mjs): the ledger's cache is bounded, its evidence never touched.
// Every scenario builds its own throwaway repo and ledger; no real ledger is read.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'src', 'cli.mjs');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-prune-test-')));
const repo = path.join(tmp, 'repo'); const ledger = path.join(tmp, 'ledger');
fs.mkdirSync(repo);
for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];
Object.assign(process.env, { TRACEGATE_ROOT: repo, TRACEGATE_LEDGER: ledger, TRACEGATE_HOST: 'prune' });
execFileSync('git', ['-C', repo, 'init', '-q']);

const C = await import('../src/config.mjs');
const L = await import('../src/ledger.mjs');
const P = await import('../src/prune.mjs');

const H = 3_600_000;
const age = (p, ms) => { const t = new Date(Date.now() - ms); fs.utimesSync(p, t, t); };
const blobFile = (h) => path.join(ledger, 'blobs', `${h}.json.gz`);
// Where ledger.mjs puts a footprint: fp/<lane>/<sha256(test file)[0..32]>/<commit>.json.gz
const fpFile = (lane, testFile, commit) => path.join(ledger, 'fp', lane, crypto.createHash('sha256').update(testFile).digest('hex').slice(0, 32), `${commit}.json.gz`);
let seq = 0;
/** A footprint as ingest writes one: its blobs first, then the footprint. `ageMs` back-dates both its mtime and recordedAt. */
function footprint(lane, testFile, { ageMs = 0, v = C.FP_VERSION, loaded = [`src/${testFile}.ts`, `shared-${lane}.ts`], reads = [], commit = `c${++seq}` } = {}) {
  const fp = { v, lane, testFile, commit, loaded: L.putBlob(loaded), reads: L.putBlob(reads), keys: {}, consts: [], recordedAt: new Date(Date.now() - ageMs).toISOString() };
  L.writeFp(lane, fp);
  const f = fpFile(lane, testFile, commit);
  if (ageMs) { age(f, ageMs); age(blobFile(fp.loaded), ageMs); age(blobFile(fp.reads), ageMs); }
  return { fp, file: f };
}
/** Every file in the ledger except the cache, with its content hash. */
function evidence() {
  const out = {};
  for (const f of fs.readdirSync(ledger, { recursive: true })) {
    const rel = String(f); const p = path.join(ledger, rel);
    if (/^(fp|blobs)([/\\]|$)/.test(rel) || !fs.statSync(p).isFile()) continue;
    out[rel] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  }
  return out;
}
const tree = () => fs.readdirSync(ledger, { recursive: true }).map(String).sort().join('\n');
function resetLedger() { fs.rmSync(ledger, { recursive: true, force: true }); fs.mkdirSync(ledger, { recursive: true }); }
/** The evidence a real ledger holds: logs of every kind, packets, opinions, locks, daemon log. Back-dated, so age alone would condemn them. */
function seedEvidence() {
  L.appendTsv('shadow-', L.SHADOW_HEADER, ['2020-01-01T00:00:00Z', 'app', 'shadow', 'abc', 3, 1, 2, 0, 50, 0, 10, 5]);
  L.appendTsv('misses-', L.MISSES_HEADER, ['2020-01-01T00:00:00Z', 'app', 'abc', 'a.test.ts', 'hole']);
  L.appendTsv('triage-', L.TRIAGE_HEADER, ['2020-01-01T00:00:00Z', 'app', 'a.test.ts', 'abc', 'flake']);
  const extra = {
    'full-other.tsv': 'at\tlane\thead\n', 'red/r1.json': '{"id":"r1"}', 'deps/d1.json': '{"id":"d1"}',
    'red-opinions-prune.jsonl': '{"id":"r1"}\n', 'daemon.log': 'tick\n', 'daemon-prune.tsv': 'at\n', 'trainq-prune.tsv': 'at\n',
    'config.json': '{"sync":"x"}', 'broker/prune/state.json': '{}', 'fp-notes.txt': 'not the cache', 'blobs.tsv': 'neither',
  };
  for (const [rel, text] of Object.entries(extra)) { const p = path.join(ledger, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
  for (const rel of Object.keys(evidence())) age(path.join(ledger, rel), 400 * 24 * H);
}

// ── age and version; dry-run; evidence ───────────────────────────────────────
{
  resetLedger(); C.resetContext(); seedEvidence();
  const old = footprint('app', 'old.test.ts', { ageMs: 100 * H, loaded: ['only-old.ts'] });
  const fresh = footprint('app', 'fresh.test.ts', { ageMs: 2 * H, loaded: ['only-fresh.ts'] });
  // A blob both share: the old footprint goes, the fresh one still names it.
  const sharedOld = footprint('app', 'shared-old.test.ts', { ageMs: 100 * H, loaded: ['both.ts'] });
  const sharedFresh = footprint('app', 'shared-fresh.test.ts', { ageMs: 2 * H, loaded: ['both.ts'] });
  const otherV = footprint('app', 'v0.test.ts', { ageMs: 2 * H, v: C.FP_VERSION + 99, loaded: ['v0.ts'] });
  // Unreferenced blobs: one long orphaned, one just written by an ingest that has not yet written its footprint.
  const orphan = L.putBlob(['orphan.ts']); age(blobFile(orphan), 10 * H);
  const pending = L.putBlob(['pending.ts']);
  // A temp file a dead writer left, and one a live writer is renaming right now.
  const deadTmp = path.join(ledger, 'blobs', 'abc.json.gz.99999.tmp'); fs.writeFileSync(deadTmp, 'x'); age(deadTmp, 10 * H);
  const liveTmp = path.join(ledger, 'blobs', 'def.json.gz.99998.tmp'); fs.writeFileSync(liveTmp, 'x');
  const ev0 = evidence(); const t0 = tree();

  const dry = P.prune({ dryRun: true });
  check('dry-run: deletes nothing at all', tree() === t0 && JSON.stringify(evidence()) === JSON.stringify(ev0));
  check('dry-run: reports what would go and its bytes', dry.footprints.aged === 2 && dry.footprints.version === 1 && dry.blobs.removed >= 3 && dry.footprints.bytes > 0 && dry.blobs.bytes > 0, JSON.stringify(dry));
  check('dry-run: its summary says "would remove" and names the bytes', /would remove 3 footprint\(s\).* MB/.test(P.summary(dry)), P.summary(dry));

  const r = P.prune({});
  check('prune: footprints past the reuse window are removed', !fs.existsSync(old.file) && !fs.existsSync(sharedOld.file), JSON.stringify(r.footprints));
  check('prune: a footprint inside the window is kept, and still reads back', fs.existsSync(fresh.file) && L.readFps('app', 'fresh.test.ts').length === 1);
  check('prune: a footprint of another FP_VERSION (never reused) is removed', !fs.existsSync(otherV.file));
  check('prune: a blob only removed footprints named is removed', !fs.existsSync(blobFile(old.fp.loaded)) && !fs.existsSync(blobFile(otherV.fp.loaded)));
  check('prune: a blob a surviving footprint names is kept, though an old footprint named it too', fs.existsSync(blobFile(sharedFresh.fp.loaded)) && sharedFresh.fp.loaded === sharedOld.fp.loaded);
  check('prune: an old unreferenced blob is removed', !fs.existsSync(blobFile(orphan)));
  check('prune: a just-written unreferenced blob is kept (an ingest may be about to name it)', fs.existsSync(blobFile(pending)));
  check('prune: a dead writer\'s old temp file goes; a live one\'s stays', !fs.existsSync(deadTmp) && fs.existsSync(liveTmp));
  check('prune: what it removed is what the dry run reported', r.footprints.aged === dry.footprints.aged && r.footprints.version === dry.footprints.version && r.blobs.removed === dry.blobs.removed && r.footprints.bytes === dry.footprints.bytes && r.blobs.bytes === dry.blobs.bytes, JSON.stringify({ r: r.footprints, d: dry.footprints }));
  check('prune: every log, packet, opinion, lock, config and daemon file is byte-identical', JSON.stringify(evidence()) === JSON.stringify(ev0), JSON.stringify({ before: Object.keys(ev0), after: Object.keys(evidence()) }));
  check('prune: directories are left in place (an ingest may be writing into one)', fs.existsSync(path.dirname(old.file)));
  const again = P.prune({});
  check('prune: a second pass finds nothing more', again.footprints.aged + again.footprints.version + again.blobs.removed === 0, JSON.stringify(again));
}

// ── a footprint synced in later keeps its recordedAt: old only when both say old ──
{
  resetLedger(); C.resetContext();
  const synced = footprint('app', 'synced.test.ts', { ageMs: 100 * H }); const t = new Date(Date.now() - 2 * H); fs.utimesSync(synced.file, t, t);
  P.prune({});
  check('age: a footprint written here recently is kept, even with an old recordedAt', fs.existsSync(synced.file));
}

// ── the size cap: the oldest go first, never a young one ─────────────────────
{
  resetLedger(); C.resetContext();
  const big = (n) => Array.from({ length: 4000 }, (_, i) => `${n}-${i}-${crypto.randomBytes(8).toString('hex')}`);
  const a = footprint('app', 'a.test.ts', { ageMs: 30 * H, loaded: big('a') });
  const b = footprint('app', 'b.test.ts', { ageMs: 20 * H, loaded: big('b') });
  const c = footprint('app', 'c.test.ts', { ageMs: 10 * H, loaded: big('c') });
  const young = footprint('app', 'young.test.ts', { loaded: big('y') });
  const size = (f) => fs.statSync(f).size;
  const total = [a, b, c, young].reduce((s, x) => s + size(x.file) + size(blobFile(x.fp.loaded)), 0) + size(blobFile(a.fp.reads));
  // A cap that fits about two of the four: a and b must go, oldest first.
  const capMB = (size(blobFile(c.fp.loaded)) + size(blobFile(young.fp.loaded)) + 4096) / 1048576;
  const r = P.prune({ maxMB: capMB });
  check('cap: inside the reuse window, the oldest footprints go first until the cache fits', !fs.existsSync(a.file) && !fs.existsSync(b.file) && fs.existsSync(c.file) && r.footprints.cap === 2, JSON.stringify({ r: r.footprints, total, capMB }));
  check('cap: their blobs go with them', !fs.existsSync(blobFile(a.fp.loaded)) && !fs.existsSync(blobFile(b.fp.loaded)));
  check('cap: a young footprint is never evicted', fs.existsSync(young.file) && fs.existsSync(blobFile(young.fp.loaded)));
  const none = P.prune({ maxMB: 0 });
  check('cap: maxMB 0 turns the cap off', none.footprints.cap === 0 && fs.existsSync(c.file));
}

// ── an ingest naming an old blob again while prune runs ──────────────────────
{
  resetLedger(); C.resetContext();
  // A blob left over from a footprint long gone: unreferenced, and old.
  const list = ['reused-module.ts'];
  const h = L.putBlob(list); age(blobFile(h), 100 * H);
  // An ingest is mid-way: putBlob for the same list (it exists, so it is not rewritten)...
  L.putBlob(list);
  // ...and prune runs before the footprint naming it is written.
  P.prune({});
  L.writeFp('app', { v: C.FP_VERSION, lane: 'app', testFile: 'r.test.ts', commit: 'cr', loaded: h, reads: L.putBlob([]), keys: {}, consts: [], recordedAt: new Date().toISOString() });
  check('race: a blob an ingest is about to name again survives a prune between its putBlob and its footprint', fs.existsSync(blobFile(h)));
  check('race: ...so the new footprint reads its blob', (() => { try { return L.getBlob(h).length === 1; } catch { return false; } })());
}

// ── a concurrent writer in another process, while prune runs again and again ──
{
  resetLedger(); C.resetContext();
  for (let i = 0; i < 30; i++) footprint('app', `stale${i}.test.ts`, { ageMs: 100 * H, loaded: [`stale${i}.ts`] });
  const writer = path.join(tmp, 'writer.mjs');
  fs.writeFileSync(writer, `
    const L = await import(${JSON.stringify(path.join(HERE, '..', 'src', 'ledger.mjs'))});
    const C = await import(${JSON.stringify(path.join(HERE, '..', 'src', 'config.mjs'))});
    const end = Date.now() + 1500; let n = 0;
    while (Date.now() < end) {
      const i = n++;
      // Like ingest: shared blobs (some already on disk), then the footprint naming them.
      const loaded = L.putBlob(['shared.ts', 'mod' + (i % 7) + '.ts']);
      const reads = L.putBlob(['stale' + (i % 30) + '.ts']);
      L.writeFp('app', { v: C.FP_VERSION, lane: 'app', testFile: 'live' + (i % 40) + '.test.ts', commit: 'w' + i, loaded, reads, keys: {}, consts: [], recordedAt: new Date().toISOString() });
    }
    console.log(n);
  `);
  const child = spawn(process.execPath, [writer], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; });
  const done = new Promise((res) => child.on('exit', (code) => res(code)));
  let passes = 0; const stop = Date.now() + 1500;
  while (Date.now() < stop) { P.prune({}); passes++; await new Promise((r) => setTimeout(r, 5)); }
  const code = await done; P.prune({});
  check('concurrent: the writer never failed (no temp file or directory pulled from under it)', code === 0, `exit ${code}`);
  let broken = 0; let fps = 0;
  for (let i = 0; i < 40; i++) for (const fp of L.readFps('app', `live${i}.test.ts`)) { fps++; for (const k of ['loaded', 'reads']) if (!fs.existsSync(blobFile(fp[k]))) broken++; }
  check('concurrent: every footprint a live writer wrote survives, with every blob it names', fps > 0 && broken === 0, JSON.stringify({ written: out.trim(), fps, broken, passes }));
  check('concurrent: ...while the stale footprints went', L.readFps('app', 'stale0.test.ts').length === 0);
}

// ── a file rewritten between the scan and the removal is kept ───────────────
{
  resetLedger(); C.resetContext();
  const f = footprint('app', 'rewritten.test.ts', { ageMs: 100 * H });
  const seen = fs.statSync(f.file);
  // An ingest rewrites it at the same commit after prune stat'ed it.
  L.writeFp('app', { ...f.fp, recordedAt: new Date().toISOString(), consts: ['changed'] });
  check('recheck: a footprint rewritten after the scan is not removed', P.removeIfUnchanged(f.file, seen) === 0 && fs.existsSync(f.file));
  check('recheck: an unchanged one is', P.removeIfUnchanged(f.file, fs.statSync(f.file)) > 0 && !fs.existsSync(f.file));
}

// ── automatic pruning: throttled, off switch, lock ───────────────────────────
{
  resetLedger(); C.resetContext();
  const old = footprint('app', 'auto.test.ts', { ageMs: 100 * H });
  const r1 = P.autoPrune({});
  check('auto: the first safe point prunes', r1?.complete && !fs.existsSync(old.file));
  const old2 = footprint('app', 'auto2.test.ts', { ageMs: 100 * H });
  check('auto: a second within everyHours does nothing', P.autoPrune({}) === null && fs.existsSync(old2.file));
  fs.rmSync(path.join(ledger, 'prune-prune.stamp'));
  process.env.TRACEGATE_PRUNE = 'off';
  check('auto: TRACEGATE_PRUNE=off turns it off', P.autoPrune({}) === null && fs.existsSync(old2.file));
  delete process.env.TRACEGATE_PRUNE;
  fs.writeFileSync(path.join(ledger, 'prune-prune.lock'), String(process.pid));
  check('lock: a prune already running on this host (a live pid) means this one does nothing', P.autoPrune({}) === null && fs.existsSync(old2.file));
  fs.writeFileSync(path.join(ledger, 'prune-prune.lock'), '999999');
  check('lock: a dead holder\'s lock is taken over', P.autoPrune({})?.complete && !fs.existsSync(old2.file) && !fs.existsSync(path.join(ledger, 'prune-prune.lock')));
}

// ── the CLI ──────────────────────────────────────────────────────────────────
{
  resetLedger(); C.resetContext(); seedEvidence();
  const old = footprint('app', 'cli.test.ts', { ageMs: 100 * H });
  const ev0 = evidence();
  const run = (...a) => execFileSync(process.execPath, [CLI, 'prune', ...a], { encoding: 'utf8', env: process.env, cwd: repo });
  const dry = JSON.parse(run('--dry-run', '--json'));
  check('cli: prune --dry-run --json reports and deletes nothing', dry.dryRun && dry.footprints.aged === 1 && fs.existsSync(old.file));
  const text = run();
  check('cli: prune removes it and says the evidence is untouched', !fs.existsSync(old.file) && /removed 1 footprint\(s\).*Logs and packets are never pruned/.test(text) && JSON.stringify(evidence()) === JSON.stringify(ev0), text);
  const kept = footprint('app', 'keep.test.ts', { ageMs: 10 * H });
  run('--keep-hours', '5');
  check('cli: --keep-hours narrows the window', !fs.existsSync(kept.file));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nprune: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
