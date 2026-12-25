#!/usr/bin/env node
// The plain-Node runner's driver (src/runners/node.mjs):
//   node node-runner.mjs run [--tg-results=<file>] [--tg-timeout=<ms>] <test files…>
// Runs each file as `node <file>` in its own process, one at a time, from the current directory.
// A file passes when it exits 0. With TRACEGATE_RECORD set, each is started with
// `--import node-setup.mjs`, which records its footprint. --tg-results writes per-file verdicts in
// the shape Vitest's JSON reporter uses, which the predictor already reads. The exit code is 0 when
// every file passed, 124 when one was killed by --tg-timeout (per file), else 1.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SETUP = path.join(path.dirname(fileURLToPath(import.meta.url)), 'node-setup.mjs');
const TIMED_OUT = 124;

const args = process.argv.slice(2).filter((a) => a !== 'run');
const opt = (k) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const results = opt('tg-results');
const timeout = Number(opt('tg-timeout')) || 0;
const files = args.filter((a) => !a.startsWith('--')).map((f) => path.resolve(f));

const testResults = [];
let worst = 0;
for (const file of files) {
  const startTime = Date.now();
  const r = spawnSync(process.execPath, [...(process.env.TRACEGATE_RECORD ? ['--import', SETUP] : []), file], {
    stdio: 'inherit', env: process.env, ...(timeout ? { timeout, killSignal: 'SIGKILL' } : {}),
  });
  const timedOut = r.error?.code === 'ETIMEDOUT';
  const ok = !timedOut && r.status === 0;
  if (!ok) worst = timedOut ? TIMED_OUT : worst || 1;
  testResults.push({ name: file, status: ok ? 'passed' : 'failed', startTime, endTime: Date.now(), message: ok ? '' : timedOut ? `timed out after ${timeout} ms` : `exit ${r.status ?? r.signal}` });
}
if (results) {
  fs.mkdirSync(path.dirname(results), { recursive: true });
  fs.writeFileSync(results, JSON.stringify({ numTotalTestSuites: files.length, numFailedTestSuites: testResults.filter((t) => t.status === 'failed').length, testResults }));
}
process.exit(worst);
