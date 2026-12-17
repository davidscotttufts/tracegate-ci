// The start-up split: pure helpers shared by the predictor and the tests.
//
// An app test usually starts the app (or imports modules that register things as they
// evaluate) before it tests anything. Today's rule counts every function start-up ran
// as the test's own dependence, so a change to start-up code runs every test that
// started the app. The split records, per test file, which functions, reads and
// ENTRIES happened only during start-up (recorder.mjs, installWindows), and a second
// selection rule (predictor.mjs decideStartup) judges a test by what it depended on
// AFTER start-up:
//   - a change the test saw only through start-up is ABSORBED, but only when the boot
//     digest at the tree under test equals the recorded one (`select --boot-digest`).
//     Without a digest, or with another one, it runs: an unrecorded dependence must
//     never turn into a skip;
//   - keyed app code outside src (a lane's `startup.keyed`) is judged per function;
//   - an entry-level data file (`startup.entries`) is judged by the entries the test
//     read after start-up (`globalThis.__tracegateEntry(source, key)`);
//   - a test that read any other entry source after start-up runs on any absorbed change;
//   - whole-app tests (`startup.kit`, matched on the test's source) keep today's rule.
// It earns enforcement on its own bar (predictor.mjs startupBar), never the lane's.

/** startup-shadow-<host>.tsv: one row per run that computed the split's decisions. */
export const STARTUP_SHADOW_HEADER = ['at', 'lane', 'mode', 'rule', 'head', 'files', 'must_run_today', 'must_run_startup', 'phased', 'run_time_pct_today', 'run_time_pct_startup', 'misses', 'missed_files'];
/** startup-misses-<host>.tsv: a file the split skipped, or would have, that failed. */
export const STARTUP_MISSES_HEADER = ['at', 'lane', 'head', 'file', 'reason'];

/**
 * Keys of `obj[section]` whose value differs between two JSON texts, plus '*' when
 * anything outside that section changed; null when either side is unreadable. A
 * missing side (null) is an empty object. Pure.
 */
export function jsonEntryDiff(before, after, section) {
  let a, b;
  try { a = before === null ? {} : JSON.parse(before); b = after === null ? {} : JSON.parse(after); } catch { return null; }
  if (!a || typeof a !== 'object' || !b || typeof b !== 'object') return null;
  const out = new Set();
  const sa = a[section] ?? {}, sb = b[section] ?? {};
  if (typeof sa !== 'object' || typeof sb !== 'object') return null;
  for (const k of new Set([...Object.keys(sa), ...Object.keys(sb)])) if (JSON.stringify(sa[k]) !== JSON.stringify(sb[k])) out.add(k);
  const rest = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).filter(([k]) => k !== section).sort(([x], [y]) => (x < y ? -1 : 1))));
  if (rest(a) !== rest(b)) out.add('*');
  return out;
}

/**
 * The entries of one configured entry source that a change touches: the keys of its
 * section whose value changed, plus, when the entry stands for a directory of files
 * (`files: "packs/"`), the first path segment under it of every changed path (a change
 * to `packs/a/x.mjs` touches entry `a`). null when the source cannot be read. Pure.
 */
export function entryChanges(ent, before, after, changedPaths) {
  const keys = jsonEntryDiff(before, after, ent.section);
  if (keys === null) return null;
  if (ent.files) for (const p of changedPaths) if (p.startsWith(ent.files)) { const k = p.slice(ent.files.length).split('/')[0]; if (k) keys.add(k); }
  return keys;
}
