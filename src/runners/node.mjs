// The plain-Node adapter: a lane whose tests are scripts run as `node <file>` (no test framework),
// each passing when it exits 0. `"runner": "node"` in tracegate.config.json, with
//   "tests":        globs of its test files, relative to the lane dir (default ["test/**/*.test.mjs"];
//                   `*` stays within a folder, `**/` spans folders)
//   "testsExclude": globs to leave out (helpers, slow suites run separately)
// Files run one at a time, each in its own process, through src/node-runner.mjs; a recorded run
// loads src/node-setup.mjs with --import, which records the file's footprint itself, so the lane
// needs no setup of its own. A test that starts a subprocess is recorded as doing so, and the
// predictor always runs it (what the subprocess read is not seen).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ctx } from '../config.mjs';
import { TIMED_OUT, parseResults as vitestParse } from './vitest.mjs';

const DRIVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node-runner.mjs');
const laneAbs = (ln, root = ctx().root) => path.join(root, ln.dir);

export const name = 'node';
export const setupHint = 'the node runner records by itself: check that the test files are plain Node scripts and that TRACEGATE_RECORD reached them';

/** The driver script; `node <bin> run <files…>` runs those files as the adapter does. */
export const bin = () => DRIVER;

/** A glob (`*` within a folder, `**\/` across folders) as an anchored regular expression. Pure. */
export function globRe(g) {
  let s = '';
  for (let i = 0; i < g.length; i++) {
    if (g.startsWith('**/', i)) { s += '(?:.*/)?'; i += 2; } else if (g.startsWith('**', i)) { s += '.*'; i += 1; } else if (g[i] === '*') s += '[^/]*'; else s += g[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${s}$`);
}

export function list(ln, root) {
  const abs = laneAbs(ln, root);
  const inc = (ln.tests?.length ? ln.tests : ['test/**/*.test.mjs']).map(globRe);
  const exc = (ln.testsExclude ?? []).map(globRe);
  const out = [];
  const walk = (dir, relDir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const r = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.isFile() && inc.some((re) => re.test(r)) && !exc.some((re) => re.test(r))) out.push(path.join(abs, r));
    }
  };
  walk(abs, '');
  return out.sort();
}

export function spawn(ln, args, env, { timeoutMs, root } = {}) {
  // A whole-lane run names no files: run every listed one.
  const named = args.some((a) => !a.startsWith('--'));
  const files = named ? [] : list(ln, root);
  const all = [...args, ...(timeoutMs ? [`--tg-timeout=${timeoutMs}`] : []), ...files];
  const r = spawnSync(process.execPath, [DRIVER, 'run', ...all], { cwd: laneAbs(ln, root), stdio: 'inherit', env: { ...process.env, ...env } });
  return r.status ?? 1;
}

export const recordArgs = (run) => [`--tg-results=${path.join(run, 'results.json')}`];
export const resultsArgs = recordArgs;
export const filesArgs = (files) => files;
// One file at a time: a grant changes nothing, but the argument is accepted.
export const workersArg = (n) => `--tg-workers=${n}`;
export const hasWorkersArg = (args) => args.some((a) => a.startsWith('--tg-workers'));
export const parseResults = vitestParse;
export { TIMED_OUT };
