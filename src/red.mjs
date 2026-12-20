// Red Reader (Phase 1): an escalate-only second opinion on every red run, given
// by an AI agent session (for example Claude Code) that already works in the
// repository. No model is called from here and nothing is sent anywhere: the run
// writes a PACKET into the ledger, an agent reads it through the MCP tools in
// mcp.mjs, and records an OPINION.
//
// The guardrails are structural, not promises:
//   - An opinion is closed-world validated (verdict enum, boolean escalate,
//     confidence 0..1, bounded text) and stored in its own log. Nothing in
//     Tracegate reads opinions when it selects, reports, ingests or triages.
//   - There is no path from an opinion to `triage`, so a model can never mark a
//     miss a flake, lift a suspension, turn a red green or merge anything.
//   - `escalate: true` is the only thing an opinion can do that a person sees
//     first; `red list` sorts escalations to the top.
//   - Phase 1b, the one effect an opinion can have, and only in the strict
//     direction: an escalated `real` opinion on a MISS (confidence ≥
//     red.escalateMinConfidence) writes an `escalations-` row, which the entry
//     bar reads as `hole`. That can SUSPEND enforcement (run more), never lift it
//     (run less). A person's later `triage --verdict flake` still has the last word.
//   - `red score` compares opinions with the triage a person later recorded, so
//     the reader's accuracy is measured before anyone leans on it.
//
// Solo re-checks and the bisect verdict (Phase 1c). A red run re-runs each failing
// file ALONE at the same tree (run.mjs; bounded by red.recheck) and the packet
// records, per file, how that went and a CLASS:
//   real                    fails alone too: the tree is broken, not the machine
//   load                    passes alone, and the failing run was under contention
//                           (classify() below: broker CONTENDED, kernel memory
//                           pressure warn/critical, or load per core over the bar)
//   unexplained-pass-alone  passes alone on a quiet machine. Never called a flake:
//                           it is flagged for a person (a wrong argument whose
//                           assertion depends on timing passes alone too)
//   unchecked               not re-run: the cap or the time budget was hit, or the
//                           re-run timed out
// verdict() turns packets into what a merge train needs before it bisects:
// `bisect`, `do-not-bisect:load`, `do-not-bisect:environment` or
// `do-not-bisect:base`, with a reason.
// The train's base. A gate inside a train that names its base
// (TRACEGATE_TRAIN_BASE) re-runs each `real` file alone at that base too, in a
// throwaway worktree, within what is left of the same red.recheck budget (run.mjs).
// A file is BASE-RED when it failed alone at the base with exactly the same set
// of failing test cases as at the train tree (baseRedOf below): the base
// already holds the failure, so no PR in the train can be its culprit (MEASURED in
// a consumer repo: a date bomb turned main red at midnight and a 12-PR train
// would have bisected for hours). Every failing file base-red → `do-not-bisect:base`;
// some → the verdict is decided by the others and names the base-red ones. No
// evidence, a skipped base re-check, a pass, a timeout or different failing cases
// at the base → nothing changes.
// Cross-packet: two SIBLING gates of one train (disjoint PR sets) that fail on the
// same set of files point at main or the environment, not at either half. A
// verdict never turns a red green; it only says whether bisecting can isolate a
// culprit. Nothing in the predictor reads it.
//
// Files (all under the ledger, per host where a host writes them):
//   red/<id>.json               one packet per red run
//   red-<host>.tsv              index: at, id, lane, head, failed, misses
//   red-opinions-<host>.jsonl   one opinion per line
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { snapshotSync } from './broker/sampler.mjs';
import { ctx, git } from './config.mjs';
import { appendTsv, ledgerDir, readTsv, ESCALATIONS_HEADER } from './ledger.mjs';

export const RED_HEADER = ['at', 'id', 'lane', 'head', 'failed', 'misses'];
export const VERDICTS = Object.freeze(['real', 'flake-suspect', 'infra', 'unclear']);
export const CLASSES = Object.freeze(['real', 'load', 'unexplained-pass-alone', 'unchecked']);
export const BISECT = Object.freeze(['bisect', 'do-not-bisect:load', 'do-not-bisect:environment', 'do-not-bisect:base']);
const MAX_MSG = 4000; // per failing file, of failure text
const MAX_DIFF = 40_000; // per packet, of unified diff
const MAX_FAILED = 50; // files described in full; the rest are listed by name

const redDir = () => path.join(ledgerDir(), 'red');
const opinionsFile = () => path.join(ledgerDir(), `red-opinions-${ctx().host}.jsonl`);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n… [${s.length - n} more characters clipped]` : s);
// Terminal colour codes carry no meaning for a reader and cost tokens.
const plain = (s) => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '');

/** Failing files of a vitest JSON report, with their failure text. Pure over the parsed JSON. */
export function failuresOf(json, root) {
  const out = [];
  for (const r of json?.testResults ?? []) {
    const failedCases = (r.assertionResults ?? []).filter((a) => a.status === 'failed');
    if (r.status !== 'failed' && !failedCases.length) continue;
    let name = r.name; try { name = fs.realpathSync.native(name); } catch { /* as reported */ }
    const file = path.relative(root, name).split(path.sep).join('/');
    const parts = [];
    if (r.message) parts.push(plain(r.message));
    for (const a of failedCases) parts.push(`✗ ${a.fullName ?? a.title}\n${(a.failureMessages ?? []).map(plain).join('\n')}`);
    const ms = Number.isFinite(r.endTime) && Number.isFinite(r.startTime) ? Math.max(0, r.endTime - r.startTime) : null;
    out.push({ file, cases: failedCases.map((a) => a.fullName ?? a.title), text: clip(parts.join('\n\n'), MAX_MSG), ms });
  }
  return out;
}

/**
 * Was the machine contended when the run failed? Pure over a snapshot (see
 * sampler.snapshotSync) and the thresholds in red.contention. The signals are the
 * ones the broker already trusts: its own CONTENDED start, the kernel's memory
 * pressure level (macOS) or PSI (Linux) at warn or above, and load per core over
 * `loadPerCore`. Free swap counts only where the OS gives no pressure level:
 * macOS grows swap on demand and parks idle pages, so low free swap there is
 * normal on a healthy machine (MEASURED: 682 MB free with pressure `normal`).
 */
export function contentionOf(m, { envContended = false, loadPerCore = 1.5, swapFreeMinMB = 1024 } = {}) {
  const why = [];
  if (envContended) why.push('the broker started this run CONTENDED (past its starvation limit)');
  if (m?.pressure === 'warn' || m?.pressure === 'critical') why.push(`memory pressure ${m.pressure}`);
  if (Number.isFinite(m?.loadPerCore) && m.loadPerCore >= loadPerCore) why.push(`load ${m.load1} on ${m.cores} cores (${m.loadPerCore} per core ≥ ${loadPerCore})`);
  if ((m?.pressure ?? null) === null && Number.isFinite(m?.swapFreeMB) && m.swapTotalMB > 0 && m.swapFreeMB < swapFreeMinMB) why.push(`no pressure level; ${m.swapFreeMB} MB swap free < ${swapFreeMinMB}`);
  return { contended: why.length > 0, why };
}

/** The class of one failing file from its solo re-run and the run's contention. Pure. */
export function classify(recheck, contended) {
  if (recheck === 'failed') return 'real';
  if (recheck === 'passed') return contended ? 'load' : 'unexplained-pass-alone';
  return 'unchecked';
}

/**
 * Re-run failing files alone, bounded. `exec(file, timeoutMs)` runs one file and
 * returns { rc, ms, timedOut, cases? } (`cases`: names of the failing test cases).
 * Misses come first and are always re-run (their result feeds triage, as
 * before); the other files fill up to `maxFiles`, while
 * the total stays under `budgetS`. Returns { results: { file: { result, ms, cases? } },
 * cap: { maxFiles, timeoutS, budgetS, ran, skipped, capHit, why } }.
 */
export function recheckAlone({ files, misses = [], exec, maxFiles = 10, timeoutS = 300, budgetS = 900, now = Date.now }) {
  const results = {}; const skipped = []; const why = new Set();
  const t0 = now(); let ordinary = 0;
  const order = [...misses.filter((f) => files.includes(f)), ...files.filter((f) => !misses.includes(f))];
  for (const f of order) {
    const miss = misses.includes(f);
    if (!miss && ordinary >= maxFiles) { skipped.push(f); why.add(`more than ${maxFiles} failing files`); continue; }
    const left = budgetS * 1000 - (now() - t0);
    if (!miss && left <= 0) { skipped.push(f); why.add(`the ${budgetS} s re-check budget ran out`); continue; }
    if (!miss) ordinary++;
    const r = exec(f, Math.max(1000, Math.min(timeoutS * 1000, miss ? timeoutS * 1000 : left)));
    results[f] = { result: r.timedOut ? 'timeout' : r.rc === 0 ? 'passed' : 'failed', ms: r.ms, ...(Array.isArray(r.cases) ? { cases: r.cases } : {}) };
    if (r.timedOut) why.add('a re-run timed out');
  }
  return { results, cap: { maxFiles, timeoutS, budgetS, ran: Object.keys(results).length, skipped, capHit: skipped.length > 0, why: [...why] } };
}

/**
 * Is this failing file red on the train's base too? Pure over one `failed` entry
 * of a packet. True only when it fails alone at this tree (`real`), its re-run
 * alone at the base FAILED (not a timeout), and the SET of failing test cases is
 * the same in both, and not empty. One shared case is not enough: the base's date
 * bomb can fail case X while a PR breaks case Y in the same file, and a broken
 * base worktree fails every case, so any case the train breaks is "shared". A
 * strict superset or subset either way, other cases, or a suite that failed with
 * no case names is not evidence, and the file is left to the class rules (bisect).
 */
export function baseRedOf(f) {
  if (f?.class !== 'real' || f.base?.result !== 'failed') return false;
  const here = new Set(f.cases ?? []); const there = new Set(f.base.cases ?? []);
  return here.size > 0 && here.size === there.size && [...here].every((c) => there.has(c));
}

/**
 * Build and store the packet for a red run. `rechecks` maps a missed file to
 * 'passed' | 'failed' (the runner re-runs each miss alone). `baseRun` is the
 * re-check at the train's base (run.mjs): { ref, results: { file: { result, ms,
 * cases } }, cap, skipped }. Returns the packet.
 */
export function writePacket({ lane: laneName, run, base, rechecks = {}, solo = null, baseRun = null, machine = null, note = null, silenced = null }) {
  const c = ctx();
  let pred = null; try { pred = JSON.parse(fs.readFileSync(path.join(run, 'predict.json'), 'utf8')); } catch { /* no prediction: a plain run */ }
  let json = null; try { json = JSON.parse(fs.readFileSync(path.join(run, 'results.json'), 'utf8')); } catch { /* no report */ }
  let missed = []; try { missed = fs.readFileSync(path.join(run, 'misses.txt'), 'utf8').split('\n').filter(Boolean); } catch { /* none */ }
  const head = pred?.head ?? git('rev-parse', 'HEAD').trim();
  const failures = json ? failuresOf(json, c.root) : [];
  const triage = readTsv('triage-'); const misses = readTsv('misses-');
  // The machine when the run failed (run.mjs takes it before any re-run), and
  // whether that counts as contention by red.contention's thresholds.
  const m = machine ?? snapshotSync();
  const envContended = process.env.TRACEGATE_CONTENDED === '1';
  const contention = contentionOf(m, { envContended, ...c.red.contention });
  const soloOf = (f) => solo?.results?.[f] ?? (rechecks[f] ? { result: rechecks[f], ms: null } : null);
  const failed = failures.slice(0, MAX_FAILED).map((f) => ({
    ...f,
    prediction: pred?.decisions?.[f.file] ? { run: !!pred.decisions[f.file].run, audit: !!pred.decisions[f.file].audit, reason: pred.decisions[f.file].reason } : null,
    miss: missed.includes(f.file),
    recheckAlone: soloOf(f.file)?.result ?? null,
    solo: soloOf(f.file),
    class: classify(soloOf(f.file)?.result ?? null, contention.contended),
    // Its re-run alone at the train's base: { result, ms, cases }, or null.
    base: baseRun?.results?.[f.file] ?? null,
    history: {
      misses: misses.filter((m) => m.file === f.file).length,
      triaged: triage.filter((t) => t.file === f.file).map((t) => ({ at: t.at, head: t.head, verdict: t.verdict })).slice(-5),
    },
  }));
  // What changed: against --base when given, else against the first parent.
  const baseRef = base && base !== true ? base : `${head}^`;
  const tryGit = (...a) => { try { return git(...a); } catch { return ''; } };
  const names = tryGit('diff', '--name-status', baseRef, head).trim();
  const diff = tryGit('diff', '--unified=3', '--no-color', baseRef, head);
  const at = new Date().toISOString();
  // Milliseconds plus a random suffix: two packets from one process within the same
  // second must not share an id (MEASURED: they did, and the second overwrote the first).
  const id = `${laneName}-${head.slice(0, 12)}-${at.replace(/[-:.TZ]/g, '').slice(0, 17)}-${crypto.randomBytes(3).toString('hex')}`;
  // A gate inside a merge train says which train and which PRs (train.mjs sets
  // these; another train script can too). It is what makes two packets siblings.
  const trainId = process.env.TRACEGATE_TRAIN_ID || null;
  const train = trainId ? { id: trainId, label: process.env.TRACEGATE_TRAIN || null, prs: (process.env.TRACEGATE_TRAIN_PRS ?? '').split(',').filter(Boolean), base: baseRun?.ref ?? (process.env.TRACEGATE_TRAIN_BASE || null) } : null;
  const packet = {
    v: 2, id, at, host: c.host, lane: laneName, head, base: baseRef, mode: pred?.mode ?? null,
    contended: envContended,
    machine: m, contention,
    recheck: solo?.cap ?? null,
    // The re-check at the train's base: { ref, cap, skipped (why it did not run) }, or null.
    baseRecheck: baseRun ? { ref: baseRun.ref ?? null, cap: baseRun.cap ?? null, skipped: baseRun.skipped ?? null } : null,
    train,
    failedCount: failures.length, failed,
    // Past MAX_FAILED, files are listed by name with their class only.
    moreFailed: failures.slice(MAX_FAILED).map((f) => f.file),
    moreClasses: Object.fromEntries(failures.slice(MAX_FAILED).map((f) => [f.file, classify(soloOf(f.file)?.result ?? null, contention.contended)])),
    changed: names ? names.split('\n') : [], diff: clip(diff, MAX_DIFF), note,
    // Tests the change skipped, focused or deleted (silence.mjs): read them as part of the red.
    silenced,
  };
  fs.mkdirSync(redDir(), { recursive: true });
  fs.writeFileSync(path.join(redDir(), `${id}.json`), JSON.stringify(packet, null, 1));
  appendTsv('red-', RED_HEADER, [at, id, laneName, head.slice(0, 12), failures.length, missed.length]);
  return packet;
}

export function readPacket(id) {
  if (!/^[A-Za-z0-9_.-]+$/.test(String(id))) throw new Error(`bad packet id ${JSON.stringify(id)}`);
  return JSON.parse(fs.readFileSync(path.join(redDir(), `${id}.json`), 'utf8'));
}

export function opinions() {
  let lines = [];
  for (const f of (() => { try { return fs.readdirSync(ledgerDir()).filter((n) => n.startsWith('red-opinions-') && n.endsWith('.jsonl')); } catch { return []; } })()) {
    lines = lines.concat(fs.readFileSync(path.join(ledgerDir(), f), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean));
  }
  return lines;
}

/** Recent packets, newest first, each with its latest opinion (if any). */
export function listRed(n = 20) {
  const ops = opinions();
  return readTsv('red-').filter((r) => r.id).slice(-n).reverse().map((r) => {
    const mine = ops.filter((o) => o.id === r.id);
    const last = mine[mine.length - 1] ?? null;
    return { ...r, opinion: last && { verdict: last.verdict, escalate: last.escalate, confidence: last.confidence, by: last.by, at: last.at } };
  }).sort((a, b) => Number(!!b.opinion?.escalate) - Number(!!a.opinion?.escalate));
}

/**
 * Validate and store an opinion. Closed world: anything else is refused with a
 * reason, and nothing is stored. Returns the stored opinion.
 */
export function annotate(o) {
  const errors = [];
  const known = new Set(['id', 'verdict', 'escalate', 'confidence', 'reasons', 'files', 'owner', 'by']);
  for (const k of Object.keys(o)) if (!known.has(k)) errors.push(`unknown field ${k}`);
  if (!VERDICTS.includes(o.verdict)) errors.push(`verdict must be one of ${VERDICTS.join(', ')}`);
  if (typeof o.escalate !== 'boolean') errors.push('escalate must be true or false');
  if (!(typeof o.confidence === 'number' && o.confidence >= 0 && o.confidence <= 1)) errors.push('confidence must be a number from 0 to 1');
  if (typeof o.reasons !== 'string' || !o.reasons.trim() || o.reasons.length > 4000) errors.push('reasons must be 1–4000 characters');
  if (o.files !== undefined && !(Array.isArray(o.files) && o.files.every((f) => typeof f === 'string') && o.files.length <= 200)) errors.push('files must be a list of paths');
  if (o.owner !== undefined && (typeof o.owner !== 'string' || o.owner.length > 200)) errors.push('owner must be a short string');
  let packet = null;
  try { packet = readPacket(o.id); } catch { errors.push(`no packet ${o.id}`); }
  if (packet && o.files) for (const f of o.files) if (!packet.failed.some((x) => x.file === f) && !packet.moreFailed.includes(f)) errors.push(`file ${f} did not fail in ${o.id}`);
  if (errors.length) throw new Error(`opinion refused: ${errors.join('; ')}`);
  const rec = { at: new Date().toISOString(), id: o.id, lane: packet.lane, head: packet.head, by: String(o.by ?? 'agent').slice(0, 100),
    verdict: o.verdict, escalate: o.escalate, confidence: o.confidence, reasons: o.reasons, files: o.files ?? packet.failed.map((f) => f.file), owner: o.owner ?? null };
  fs.mkdirSync(ledgerDir(), { recursive: true });
  fs.appendFileSync(opinionsFile(), JSON.stringify(rec) + '\n');
  rec.escalated = escalate(rec, packet);
  return rec;
}

/**
 * Phase 1b: the stricter verdict wins. Only an escalated `real` opinion, at or
 * above the configured confidence, and only for files that were a MISS in the
 * packet, is recorded, as `hole`. Returns the files it escalated.
 */
function escalate(rec, packet) {
  const cfg = ctx().red;
  if (!cfg.escalate || rec.verdict !== 'real' || rec.escalate !== true || !(rec.confidence >= cfg.escalateMinConfidence)) return [];
  const files = rec.files.filter((f) => packet.failed.some((x) => x.file === f && x.miss));
  for (const f of files) appendTsv('escalations-', ESCALATIONS_HEADER, [rec.at, packet.lane, f, packet.head.slice(0, 12), 'hole', rec.by, packet.id, rec.confidence]);
  return files;
}

/**
 * How well opinions agreed with what a person later decided. A `triage` row for
 * the same file and head is the ground truth for misses: `hole` = real, `flake` =
 * flake-suspect. Opinions with no matching triage are counted as unscored.
 */
export function score() {
  const triage = readTsv('triage-');
  const out = { opinions: 0, scored: 0, agree: 0, disagree: [], unscored: 0, escalations: 0, raised: 0, overridden: 0 };
  // Phase 1b: how many escalations raised a miss to `hole`, and how many a person
  // later overrode with `flake` (each override is a false escalation).
  for (const e of readTsv('escalations-')) {
    out.raised++;
    if (triage.some((t) => t.lane === e.lane && t.file === e.file && t.head === e.head && t.verdict === 'flake' && t.at > e.at)) out.overridden++;
  }
  for (const o of opinions()) {
    out.opinions++; if (o.escalate) out.escalations++;
    const truth = o.files.map((f) => triage.filter((t) => t.file === f && o.head.startsWith(t.head)).pop()).filter(Boolean);
    if (!truth.length || !['real', 'flake-suspect'].includes(o.verdict)) { out.unscored++; continue; }
    out.scored++;
    const want = truth.some((t) => t.verdict === 'hole') ? 'real' : 'flake-suspect';
    if (want === o.verdict) out.agree++; else out.disagree.push({ id: o.id, said: o.verdict, triaged: want });
  }
  return out;
}

/** Every packet in the ledger (all hosts), parsed; unreadable ones are skipped. `tracegate land-all` reads its gate's classes here. */
export function allPackets() {
  let names = []; try { names = fs.readdirSync(redDir()).filter((n) => n.endsWith('.json')); } catch { return []; }
  return names.map((n) => { try { return JSON.parse(fs.readFileSync(path.join(redDir(), n), 'utf8')); } catch { return null; } }).filter(Boolean);
}
const failingSet = (p) => [...(p.failed ?? []).map((f) => f.file), ...(p.moreFailed ?? [])].sort();
const classesOf = (p) => [...(p.failed ?? []).map((f) => f.class ?? 'unchecked'), ...(p.moreFailed ?? []).map((f) => p.moreClasses?.[f] ?? 'unchecked')];

/**
 * May a RED whole-lane run still count as a complete full run (predictor.mjs
 * fullDone)? Only when every failing file was re-run alone at the same tree and
 * PASSED, on a machine shown to be quiet: every class is `unexplained-pass-alone`.
 * A `real` file (fails alone too), an `unchecked` one (cap, budget or timeout), a
 * contended machine (`load`: the run itself is not trusted evidence), a red with no
 * failing file recorded (a crash) and a change the silence guard flagged never
 * count. Counting does not call anything a flake and does not turn the run green:
 * it says only that the miss sweep over every reusable verdict happened. The files
 * that failed lose their footprints, so they run in every later gate until green.
 * Pure. Returns { ok, why, files }.
 */
export function fullRunCounts(packet) {
  const files = failingSet(packet);
  const classes = classesOf(packet);
  const no = (why) => ({ ok: false, why, files });
  if (!files.length) return no('red with no failing test file recorded (a crash, or a gate with no report), so nothing shows the rest of the lane ran');
  if (packet.silenced?.length) return no('the silence guard flagged skipped, focused or deleted tests in this change');
  if (packet.contention?.contended) return no(`the machine was contended (${(packet.contention.why ?? []).join('; ')}), so this run is not evidence`);
  const byFile = [...(packet.failed ?? []).map((f) => [f.file, f.class ?? 'unchecked']), ...(packet.moreFailed ?? []).map((f) => [f, packet.moreClasses?.[f] ?? 'unchecked'])];
  const bad = byFile.filter(([, k]) => k !== 'unexplained-pass-alone');
  if (bad.length || classes.length !== files.length) return no(`${bad.length} failing file(s) did not pass alone on a quiet machine: ${bad.slice(0, 5).map(([f, k]) => `${f} (${k})`).join(', ')}`);
  return { ok: true, why: `every failing file (${files.length}) passed alone at the same tree on a quiet machine`, files };
}

/**
 * Should a train bisect this red? Pure over the packet and the other packets of
 * its train. Returns { id, red: true, verdict, reason, escalate, classes, siblings,
 * baseRed }. `baseRed` lists the failing files that are red on the train's base too
 * (baseRedOf); when only some are, the class rules decide on the others.
 * `red` is always true: the verdict says how to look for a culprit, never that
 * the run passed.
 */
export function verdict(packet, others = []) {
  const files = failingSet(packet);
  const classes = Object.fromEntries(CLASSES.map((k) => [k, 0]));
  for (const k of classesOf(packet)) classes[k] = (classes[k] ?? 0) + 1;
  const baseRed = (packet.failed ?? []).filter(baseRedOf).map((f) => f.file).sort();
  const out = (v, reason, extra = {}) => ({ id: packet.id, head: packet.head, lane: packet.lane, red: true, verdict: v, reason, escalate: false, classes, siblings: [], baseRed, ...extra });
  if (!files.length) return out('bisect', 'no failing test file was recorded (a crash, the silence guard, or a gate with no report), so there is nothing to classify');
  // The base before siblings: a gate red only where the train's base is red holds
  // no culprit, and two halves red only there are not evidence of an environment
  // fault (MEASURED in test/train.mjs: without this order the sibling rule stopped
  // a train whose other half still held a red PR).
  const baseRef = (packet.baseRecheck?.ref ?? packet.train?.base ?? '').slice(0, 12) || 'the base';
  if (baseRed.length === files.length) return out('do-not-bisect:base', `every failing file (${files.length}) also fails alone, on the same test case(s), at the train's base ${baseRef}; the base is red, so no PR in this train is the culprit: ${baseRed.join(', ')}`);
  // Cross-packet: a sibling sub-train (same train, no PR in common) red on exactly
  // the same files. Neither half can hold the culprit for both, so main or the
  // environment does.
  const mine = new Set(packet.train?.prs ?? []);
  if (packet.train?.id && mine.size) {
    const key = files.join('\n');
    const sib = others.filter((o) => o.id !== packet.id && o.train?.id === packet.train.id && o.lane === packet.lane
      && (o.train.prs ?? []).length && !(o.train.prs).some((pr) => mine.has(pr)) && failingSet(o).join('\n') === key);
    if (sib.length) return out('do-not-bisect:environment', `sibling sub-train${sib.length > 1 ? 's' : ''} ${sib.map((o) => `${o.train.prs.join('+')} (${o.id})`).join(', ')} failed on the same ${files.length} file(s) with no PR in common; the cause is on main or in the environment, not in either half`, { siblings: sib.map((o) => o.id) });
  }
  // Base-red files say nothing about the PRs: decide on the others.
  const rest = { ...classes, real: classes.real - baseRed.length };
  const n = files.length - baseRed.length;
  const also = baseRed.length ? `; ${baseRed.length} other(s) also fail at the train's base ${baseRef} and point at no PR: ${baseRed.join(', ')}` : '';
  if (rest.real) return out('bisect', `${rest.real} of ${files.length} failing file(s) fail alone at this tree too${baseRed.length ? ' and not at the base' : ''}${also}`);
  if (rest.unchecked) return out('bisect', `${rest.unchecked} of ${files.length} failing file(s) were not re-run alone${packet.recheck?.why?.length ? ` (${packet.recheck.why.join('; ')})` : ''}, so load cannot be shown${also}`);
  if (rest['unexplained-pass-alone']) return out('bisect', `${rest['unexplained-pass-alone']} failing file(s) pass alone on a machine that was NOT contended: unexplained, not a flake. A person should read them${also}`, { escalate: true });
  return out('do-not-bisect:load', `every failing file (${n}) passes alone at this tree, and the run was contended: ${(packet.contention?.why ?? []).join('; ')}${also}`);
}

/** The verdict for one packet, against every other packet in the ledger. */
export function packetVerdict(id) { return verdict(readPacket(id), allPackets()); }

/**
 * The verdict for a gate: every packet at `head` (optionally in `trainId`), one
 * per lane. Do-not-bisect only when every lane's packet says so; environment wins
 * over base, and base over load. With no packet, `bisect`: nothing is known.
 * `baseRed` is every lane's base-red files, as `<lane>:<file>` when lanes differ.
 */
export function gateVerdict({ head, trainId = null, lane = null }) {
  const all = allPackets();
  const at = all.filter((p) => p.head && head && (p.head.startsWith(head) || head.startsWith(p.head)) && (!trainId || p.train?.id === trainId) && (!lane || p.lane === lane));
  // The newest packet per lane.
  const byLane = new Map();
  for (const p of at.sort((a, b) => (a.at < b.at ? -1 : 1))) byLane.set(p.lane, p);
  const vs = [...byLane.values()].map((p) => verdict(p, all));
  if (!vs.length) return { head, red: true, verdict: 'bisect', reason: 'no red packet at this head', escalate: false, baseRed: [], packets: [] };
  const go = vs.find((v) => v.verdict === 'bisect');
  const pick = go ?? vs.find((v) => v.verdict === 'do-not-bisect:environment') ?? vs.find((v) => v.verdict === 'do-not-bisect:base') ?? vs[0];
  const baseRed = vs.flatMap((v) => (v.baseRed ?? []).map((f) => (vs.length > 1 ? `${v.lane}:${f}` : f)));
  return { head, red: true, verdict: pick.verdict, reason: vs.length > 1 ? vs.map((v) => `${v.lane}: ${v.verdict} (${v.reason})`).join('; ') : pick.reason, escalate: vs.some((v) => v.escalate), baseRed, packets: vs };
}

export function red(sub, o) {
  if (sub === 'list') { for (const r of listRed(Number(o.n ?? 20))) console.log(`${r.opinion?.escalate ? '!' : ' '} ${r.at}  ${r.id}  failed ${r.failed}, misses ${r.misses}${r.opinion ? `  → ${r.opinion.verdict} (${r.opinion.confidence}) by ${r.opinion.by}` : '  (no opinion)'}`); return; }
  if (sub === 'show') { console.log(JSON.stringify(readPacket(o._id), null, 2)); return; }
  if (sub === 'write') { const p = writePacket({ lane: o.lane, run: o.run, base: o.base }); console.log(`tracegate red: packet ${p.id} (${p.failedCount} failed)`); return; }
  if (sub === 'annotate') {
    const rec = annotate({ id: o._id, verdict: o.verdict, escalate: o.escalate === true || o.escalate === 'true' ? true : o.escalate === 'false' ? false : o.escalate,
      confidence: Number(o.confidence), reasons: o.reasons, ...(o.owner ? { owner: o.owner } : {}), by: o.by ?? 'cli' });
    console.log(`tracegate red: opinion on ${rec.id}: ${rec.verdict}${rec.escalate ? ' (ESCALATED)' : ''}`);
    if (rec.escalated.length) console.log(`tracegate red: raised to HOLE (enforcement suspends for the lane until a person triages it): ${rec.escalated.join(', ')}`);
    return;
  }
  if (sub === 'score') { console.log(JSON.stringify(score(), null, 2)); return; }
  if (sub === 'verdict') {
    let v;
    if (o._id) v = packetVerdict(o._id);
    else if (o.head && o.head !== true) v = gateVerdict({ head: git('rev-parse', '--verify', `${o.head}^{commit}`).trim(), trainId: o.train && o.train !== true ? o.train : null, lane: o.lane && o.lane !== true ? o.lane : null });
    else throw new Error('red verdict: <packet-id> | --head <ref> [--train <id>] [--lane l]');
    console.log(o.json ? JSON.stringify(v, null, 2) : `${v.verdict}${v.escalate ? ' (ESCALATE)' : ''}: ${v.reason}. The run is red either way.`);
    return;
  }
  throw new Error('red: list | show <id> | write --lane l --run dir [--base ref] | annotate <id> --verdict v --escalate true|false --confidence 0..1 --reasons "…" | score | verdict <id> | verdict --head <ref> [--train id] [--lane l] [--json]');
}

