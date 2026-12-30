// Loaded with `--import` by the plain-Node runner (src/node-runner.mjs) when TRACEGATE_RECORD is
// set: it records the footprint of the one test file this process runs (process.argv[1]).
//
// The footprint is taken when the process is about to end: on 'beforeExit' (the event loop
// emptied), or on process.exit(), which this file wraps because 'exit' handlers cannot wait for
// the coverage take. A wrapped exit keeps the code the test asked for. Code a test runs after
// calling process.exit() (rare) may still run before the process ends; that can only ADD to the
// footprint, never hide a dependency.
import { laneTarget, resetContext } from './config.mjs';
import { recorderState, takeFootprint } from './recorder.mjs';

if (process.env.TRACEGATE_RECORD && process.argv[1]) {
  const st = await recorderState({ ...laneTarget(), nativeSrc: true });
  st.reads.clear(); st.keyReads.clear(); if (st.git) { st.git.used = false; st.git.subprocess = false; }
  // The test sees no Tracegate settings: they configure the run around it (recorder, lane, root,
  // ledger, host…), and a test that runs Tracegate itself must not inherit this run's.
  for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE_')) delete process.env[k];
  // laneTarget() cached the repository's context; a test that points Tracegate elsewhere reads its own.
  resetContext();
  // The recorder is one per process (globalThis.__tracegate). Hand the slot back, so a test that
  // starts a recorder of its own (Tracegate's own tests) gets a fresh one, not this run's. Two
  // recorders share V8's coverage counters, so such a file's footprint is not trusted: it is marked
  // as starting a subprocess, which the predictor always runs.
  delete globalThis.__tracegate;
  const testPath = process.argv[1];
  const realExit = process.exit.bind(process);
  let taking = null;
  const untrusted = () => { if (globalThis.__tracegate && globalThis.__tracegate !== st) { if (st.git) st.git.subprocess = true; else st.git = { used: false, subprocess: true }; } };
  const take = () => (taking ??= (untrusted(), takeFootprint(st, testPath)).catch((e) => { process.stderr.write(`tracegate: footprint not recorded: ${e.message}\n`); }));
  process.exit = (code) => {
    if (code !== undefined) process.exitCode = code;
    take().finally(() => realExit(process.exitCode));
    return undefined;
  };
  process.once('beforeExit', () => { take(); });
}
