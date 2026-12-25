// The runner of a lane: `"runner": "vitest"` (the default), `"jest"` or `"node"` in tracegate.config.json.
import * as jest from './jest.mjs';
import * as node from './node.mjs';
import * as vitest from './vitest.mjs';

const RUNNERS = { vitest, jest, node };
export function runnerOf(ln) {
  const r = RUNNERS[ln.runner ?? 'vitest'];
  if (!r) throw new Error(`lane ${ln.name}: unknown runner "${ln.runner}" (known: ${Object.keys(RUNNERS).join(', ')})`);
  return r;
}
