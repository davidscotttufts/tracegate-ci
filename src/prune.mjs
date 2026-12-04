// `tracegate prune` — keep the ledger's CACHE bounded. It never touches the evidence.
//
// The ledger (src/ledger.mjs) is a cache plus a log. Only the cache is pruned:
//   fp/<lane>/<test>/<commit>.json.gz   a footprint goes when it is older than the reuse
//                                       window (`maxAgeHours`, 72 h: the predictor never
//                                       reuses one older), or was written under another
//                                       FP_VERSION (never reused either), or, past the size
//                                       cap, oldest first.
//   blobs/<sha>.json.gz                 a blob goes when no surviving footprint names it.
//   *.<pid>.tmp under fp/ and blobs/    left by a writer that died between write and rename.
// Nothing else is ever listed for deletion: not the *.tsv / *.jsonl logs, not the red/ and
// deps/ packets, not config, locks, the broker directory or daemon.log. A test checks that
// every other file survives byte for byte (test/prune.mjs).
//
// SAFE WITH CONCURRENT GATES (other worktrees share the ledger):
//   - Nothing younger than `graceMinutes` (default 60) is deleted for any reason: an ingest
//     that is writing now, or that wrote a blob a moment ago and is about to write the
//     footprint naming it, is untouched. The grace is longer than an ingest's whole time
//     budget (ingestBudgetSeconds, 300 s), which is the longest an ingest can hold a blob
//     before the footprint that names it is written.
//   - putBlob refreshes an existing blob's mtime, so a blob an ingest is about to name
//     again counts as fresh, however old its first write.
//   - Each file is stat'ed again just before it is removed; one that changed since the
//     scan (rewritten by an ingest at the same commit, or a blob touched) is kept.
//   - Directories are never removed: an ingest may have just created one and be about to
//     write into it.
//   - Whatever race is left can only remove a cache entry. A footprint whose blob is gone
//     reads as "footprint blob missing" and its test RUNS (predictor.mjs). Pruning can cost
//     a prediction; it can never turn a run into a skip.
//   - One prune at a time per host (prune-<host>.lock, like the daemon's tick lock).
//
// Automatic pruning: `autoPrune` runs from `tracegate run` after ingest (a 5 s budget) and
// from each daemon tick (60 s), at most once per `everyHours` per host
// (prune-<host>.stamp). A prune that runs out of budget before it has scanned every
// footprint deletes only aged footprints it has already seen, and leaves blobs and the
// size cap for a later pass, because it cannot know what the unscanned footprints name.
// TRACEGATE_PRUNE=off turns automatic pruning off; `tracegate prune` still works.
//
// `tracegate sync` merges cache directories as a union, so a remote that has not pruned
// hands pruned files back. They keep their mtimes (rsync -a), so the next prune removes
// them again.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ctx, FP_VERSION } from './config.mjs';
import { ledgerDir } from './ledger.mjs';

export const PRUNE_DEFAULTS = Object.freeze({ auto: true, maxMB: 1024, graceMinutes: 60, everyHours: 6, autoBudgetSeconds: 5 });
// The fields of a footprint that name blobs (predictor.mjs ingest).
const BLOB_FIELDS = ['loaded', 'reads', 'pkgs', 'runnerPkgs', 'keyReads'];

/** The prune settings: defaults, then `"prune": {…}` in the config. `keepHours` defaults to maxAgeHours. */
export function pruneConfig() {
  const c = ctx();
  const p = { ...PRUNE_DEFAULTS, ...(c.prune ?? {}) };
  if (process.env.TRACEGATE_PRUNE === 'off') p.auto = false;
  return { ...p, keepHours: p.keepHours ?? c.maxAgeHours };
}

const num = (v, d) => (v !== undefined && v !== true && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };
const fmtMB = (b) => `${(b / 1048576).toFixed(1)} MB`;
const readFp = (p) => { try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(p)).toString('utf8')); } catch { return null; } };

/** Remove `p` only if it is still the file we scanned (same mtime and size). Returns bytes freed. Exported for the tests. */
export function removeIfUnchanged(p, seen) {
  const now = statOf(p);
  if (!now || now.mtimeMs !== seen.mtimeMs || now.size !== seen.size) return 0;
  try { fs.rmSync(p); return now.size; } catch { return 0; }
}

/**
 * One prune pass. Options: dryRun, keepHours, maxMB (0 = no cap), graceMinutes,
 * budgetSeconds (0 = none), now (ms, for tests). Returns a report; deletes nothing on dryRun.
 */
export function prune(o = {}) {
  const cfg = pruneConfig();
  const L = ledgerDir();
  const now = o.now ?? Date.now();
  const keepMs = num(o.keepHours, cfg.keepHours) * 3_600_000;
  const graceMs = num(o.graceMinutes, cfg.graceMinutes) * 60_000;
  const capBytes = num(o.maxMB, cfg.maxMB) * 1048576;
  const budgetMs = num(o.budgetSeconds, 0) * 1000;
  const t0 = Date.now();
  const over = () => budgetMs > 0 && Date.now() - t0 > budgetMs;
  const dry = !!o.dryRun;
  const r = {
    dryRun: dry, complete: true, keepHours: keepMs / 3_600_000, maxMB: capBytes / 1048576,
    footprints: { scanned: 0, aged: 0, version: 0, cap: 0, bytes: 0 },
    blobs: { scanned: 0, removed: 0, bytes: 0 }, tmp: { removed: 0, bytes: 0 },
    kept: { footprints: 0, blobs: 0, bytes: 0 },
  };
  const young = (st) => now - st.mtimeMs < graceMs;
  const drop = (p, st) => (dry ? st.size : removeIfUnchanged(p, st));
  const tmpFile = (n) => /\.\d+\.tmp$/.test(n);

  // ── footprints: age and version ────────────────────────────────────────────
  const survivors = []; // { p, st, refs:[hash], t }
  const fpRoot = path.join(L, 'fp');
  let lanes = []; try { lanes = fs.readdirSync(fpRoot); } catch { /* no footprints yet */ }
  scan: for (const ln of lanes) {
    let tests = []; try { tests = fs.readdirSync(path.join(fpRoot, ln)); } catch { continue; }
    for (const t of tests) {
      const d = path.join(fpRoot, ln, t);
      let names = []; try { names = fs.readdirSync(d); } catch { continue; }
      for (const n of names) {
        if (over()) { r.complete = false; break scan; }
        const p = path.join(d, n);
        let st = statOf(p);
        if (!st?.isFile()) continue;
        if (tmpFile(n)) { if (!young(st)) { const b = drop(p, st); if (b || dry) { r.tmp.removed++; r.tmp.bytes += b; } } continue; }
        if (!n.endsWith('.json.gz')) continue;
        r.footprints.scanned++;
        let fp = readFp(p);
        // The mtime is when it was written here; recordedAt is when it was recorded (a
        // synced footprint can arrive later than that). Old only when both say old.
        let rec = Date.parse(fp?.recordedAt ?? '');
        const aged = !young(st) && now - st.mtimeMs > keepMs && (!Number.isFinite(rec) || now - rec > keepMs);
        const otherVersion = !young(st) && fp && fp.v !== FP_VERSION;
        const unreadable = !young(st) && !fp;
        if (aged || otherVersion || unreadable) {
          const b = drop(p, st);
          if (b || dry) { r.footprints[aged || unreadable ? 'aged' : 'version']++; r.footprints.bytes += b; continue; }
          // Not removed: gone already (another prune, keepPerTest), or rewritten by an
          // ingest since the scan. A rewritten one is fresh; read what it names now.
          st = statOf(p);
          if (!st) continue;
          fp = readFp(p); rec = Date.parse(fp?.recordedAt ?? '');
        }
        survivors.push({ p, st, refs: fp ? BLOB_FIELDS.map((k) => fp[k]).filter((h) => typeof h === 'string') : [], t: Number.isFinite(rec) ? Math.min(rec, st.mtimeMs) : st.mtimeMs });
      }
    }
  }
  if (!r.complete) { r.seconds = (Date.now() - t0) / 1000; return r; }

  // ── blobs: reference counts over the surviving footprints ──────────────────
  const refs = new Map();
  for (const s of survivors) for (const h of s.refs) refs.set(h, (refs.get(h) ?? 0) + 1);
  const blobs = new Map(); // hash → { p, st }
  const blobRoot = path.join(L, 'blobs');
  let bnames = []; try { bnames = fs.readdirSync(blobRoot); } catch { /* none */ }
  for (const n of bnames) {
    const p = path.join(blobRoot, n);
    const st = statOf(p);
    if (!st?.isFile()) continue;
    if (tmpFile(n)) { if (!young(st)) { const b = drop(p, st); if (b || dry) { r.tmp.removed++; r.tmp.bytes += b; } } continue; }
    if (!n.endsWith('.json.gz')) continue;
    r.blobs.scanned++;
    blobs.set(n.slice(0, -'.json.gz'.length), { p, st });
  }

  // ── the size cap: drop the oldest footprints (never a young one) until the cache fits ──
  if (capBytes > 0) {
    let total = survivors.reduce((a, s) => a + s.st.size, 0);
    for (const [h, b] of blobs) if (refs.get(h) || young(b.st)) total += b.st.size;
    const oldest = survivors.filter((s) => !young(s.st)).sort((a, b) => a.t - b.t);
    const gone = new Set();
    for (const s of oldest) {
      if (total <= capBytes) break;
      gone.add(s); total -= s.st.size;
      for (const h of s.refs) {
        const left = (refs.get(h) ?? 1) - 1; refs.set(h, left);
        const b = blobs.get(h);
        if (!left && b && !young(b.st)) total -= b.st.size;
      }
    }
    for (const s of gone) {
      const b = drop(s.p, s.st);
      if (b || dry) { r.footprints.cap++; r.footprints.bytes += b; }
      else for (const h of s.refs) refs.set(h, (refs.get(h) ?? 0) + 1); // it changed under us: it stays, so do its blobs
    }
    for (const s of survivors) if (!gone.has(s)) { r.kept.footprints++; r.kept.bytes += s.st.size; }
  } else for (const s of survivors) { r.kept.footprints++; r.kept.bytes += s.st.size; }

  // ── unreferenced blobs, past the grace period ──────────────────────────────
  for (const [h, b] of blobs) {
    if (refs.get(h) || young(b.st)) { r.kept.blobs++; r.kept.bytes += b.st.size; continue; }
    const freed = drop(b.p, b.st);
    if (freed || dry) { r.blobs.removed++; r.blobs.bytes += freed; } else { r.kept.blobs++; r.kept.bytes += b.st.size; }
  }
  r.seconds = (Date.now() - t0) / 1000;
  return r;
}

/** Run `fn` holding this host's prune lock; null when another live prune holds it. */
function withLock(fn) {
  const L = ledgerDir();
  fs.mkdirSync(L, { recursive: true });
  const lock = path.join(L, `prune-${ctx().host}.lock`);
  let fd; try { fd = fs.openSync(lock, 'wx'); } catch {
    let pid = 0; try { pid = Number(fs.readFileSync(lock, 'utf8')); } catch { /* vanished */ }
    let alive = false; if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch { /* dead */ } }
    if (alive) return null;
    fs.rmSync(lock, { force: true });
    try { fd = fs.openSync(lock, 'wx'); } catch { return null; }
  }
  fs.writeSync(fd, String(process.pid)); fs.closeSync(fd);
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

/**
 * The automatic prune: at most once per `everyHours` per host, within `budgetSeconds`.
 * Never throws (a gate must not go red over its cache). Returns the report, or null when
 * it was not due, is off, or another prune is running.
 */
export function autoPrune({ budgetSeconds, quiet = true } = {}) {
  try {
    const cfg = pruneConfig();
    if (!cfg.auto) return null;
    const stamp = path.join(ledgerDir(), `prune-${ctx().host}.stamp`);
    const last = statOf(stamp)?.mtimeMs ?? 0;
    if (Date.now() - last < cfg.everyHours * 3_600_000) return null;
    const r = withLock(() => prune({ budgetSeconds: budgetSeconds ?? cfg.autoBudgetSeconds }));
    if (!r) return null;
    // A pass cut short by its budget is not stamped, so the next safe point tries again.
    if (r.complete) fs.writeFileSync(stamp, `${new Date().toISOString()}\n`);
    if (!quiet || r.footprints.bytes + r.blobs.bytes > 0) console.log(summary(r));
    return r;
  } catch { return null; }
}

export function summary(r) {
  const f = r.footprints; const nf = f.aged + f.version + f.cap;
  const why = [f.aged && `${f.aged} past ${r.keepHours} h`, f.version && `${f.version} of another footprint version`, f.cap && `${f.cap} over the ${r.maxMB} MB cap`].filter(Boolean).join(', ');
  const verb = r.dryRun ? 'would remove' : 'removed';
  return `tracegate prune: ${verb} ${nf} footprint(s)${why ? ` (${why})` : ''}, ${r.blobs.removed} unreferenced blob(s) and ${r.tmp.removed} stale temp file(s): ${fmtMB(f.bytes + r.blobs.bytes + r.tmp.bytes)}`
    + `; cache ${r.dryRun ? 'would be' : 'now'} ${fmtMB(r.kept.bytes)} (${r.kept.footprints} footprint(s), ${r.kept.blobs} blob(s))${r.complete ? '' : ' — stopped at its time budget before every footprint was scanned; blobs and the size cap were left for a later pass'}. Logs and packets are never pruned.`;
}

/** `tracegate prune [--dry-run] [--json] [--keep-hours h] [--max-mb n] [--grace-min m] [--budget-s s] [--auto]` */
export function pruneCli(o = {}) {
  if (o.auto) { const r = autoPrune({ budgetSeconds: o['budget-s'] !== undefined ? num(o['budget-s'], undefined) : undefined, quiet: !!o.quiet }); if (o.json) console.log(JSON.stringify(r, null, 2)); return 0; }
  const run = () => prune({ dryRun: !!o['dry-run'], keepHours: o['keep-hours'], maxMB: o['max-mb'], graceMinutes: o['grace-min'], budgetSeconds: o['budget-s'] });
  const r = o['dry-run'] ? run() : withLock(run);
  if (!r) { console.log('tracegate prune: another prune is running on this host — nothing done.'); return 0; }
  console.log(o.json ? JSON.stringify(r, null, 2) : summary(r));
  return 0;
}
