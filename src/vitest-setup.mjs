// Vitest setup file: `setupFiles: ['tracegate-ci/vitest-setup']`, listed FIRST so
// that modules the other setup files load are recorded too. It does nothing
// unless `TRACEGATE_RECORD=<dir>` is set; add it conditionally to be sure:
//
//   setupFiles: [...(process.env.TRACEGATE_RECORD ? ['tracegate-ci/vitest-setup'] : []), ...yours]
//
// The lane is `TRACEGATE_LANE` when set (`tracegate run` sets it), else the lane
// whose directory is vitest's working directory, else the only lane.
//
// The start-up split (a lane's `startup` block, or TRACEGATE_PHASES=1) needs
// `beforeAll` for its end-of-import mark; it is passed always and used only then. An
// app that marks its own boot or computes a boot digest calls installRecorder itself
// (see src/recorder.mjs) instead of listing this file.
import { afterAll, beforeAll, expect } from 'vitest';
import { laneTarget } from './config.mjs';
import { installRecorder } from './recorder.mjs';

if (process.env.TRACEGATE_RECORD) {
  const t = (globalThis.__tracegateTarget ??= laneTarget());
  await installRecorder({ afterAll, beforeAll, expect, ...t });
}
