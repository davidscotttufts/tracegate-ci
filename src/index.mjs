// Programmatic API.
export { ctx, resetContext, lane, resolveHost, FP_VERSION, DEFAULTS } from './config.mjs';
export { model } from './model.mjs';
export {
  decide, invalidates, ingest, select, report, triage, entryBar, modeDecision, effectiveMode,
  decideStartup, startupBar, startupDecision, isKitTest,
  fullDone, fullRed, fullRedStreak, streakLine, lastFullHours, reasonKey, head, treeUnderTest, lockHash, lockHashAt, loadResults, status, seamOf, SEAM_DEGRADED_PCT,
} from './predictor.mjs';
export { jsonEntryDiff, entryChanges } from './startup.mjs';
export { replay } from './replay.mjs';
export { sync } from './sync.mjs';
export { runLane } from './run.mjs';
export { installRecorder, ModuleMap, recordKeyRead } from './recorder.mjs';
export { initialState, apply, schedule, explain, snapshot, DEFAULT_CLASSES, PREEMPT_GAP } from './broker/core.mjs';
