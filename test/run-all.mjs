#!/usr/bin/env node
// `npm test`: run every test file, even after one fails, and end with one table of what passed.
// A `&&` chain stopped at the first red file and skipped the rest, so a run reported one failure and
// hid the others (and a local run without node_modules "passed" nothing at all).
//
//   node test/run-all.mjs                 every file in FILES, in order
//   node test/run-all.mjs fleet docs      only these (with or without .mjs)
//   node test/run-all.mjs --shard 2/3     every third file starting at the second (CI runs shards in parallel)
//
// Files run one at a time, as before: several start brokers, daemons or servers of their own.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
// The order is the old chain's: fast unit files first, the slow end-to-end ones last.
const FILES = ['selftest', 'broker', 'adaptive', 'red', 'recheck', 'fullrun', 'host', 'deps', 'conductor', 'jobserver',
  'onboarding', 'evidence', 'train', 'bus', 'gcloud', 'daemon', 'silence', 'attest', 'jest', 'role', 'pr', 'docs', 'prune', 'exports',
  'broker-service', 'startup', 'landall', 'fleet', 'node-runner',
  'remote-frame', 'remote-job', 'remote-source', 'remote-ssh', 'remote-result', 'remote-accept', 'remote-control',
  'remote-cancel', 'remote-status', 'remote-publish', 'remote-supervisor', 'remote-static', 'remote-e2e', 'remote-detach', 'remote-train',
  'remote-provision', 'remote-gce', 'remote-gce-budget-stop', 'remote-gce-startup', 'remote-providers', 'deploy'];
// Run separately (npm run test:sabotage): it breaks things on purpose and takes long.
const SEPARATE = new Set(['sabotage', 'run-all']);

const args = process.argv.slice(2);
const si = args.indexOf('--shard');
const shard = si >= 0 ? args.splice(si, 2)[1] : process.env.TEST_SHARD || null;
const want = args.map((a) => a.replace(/^test\//, '').replace(/\.mjs$/, ''));
let files = want.length ? want : FILES;
if (shard) {
  const m = /^(\d+)\/(\d+)$/.exec(shard);
  if (!m || +m[1] < 1 || +m[1] > +m[2]) { console.error(`run-all: --shard i/n with 1 <= i <= n, not "${shard}"`); process.exit(2); }
  files = files.filter((_, k) => k % +m[2] === +m[1] - 1);
}

// A test file nobody added to FILES would silently never run.
const strays = readdirSync(DIR).filter((f) => f.endsWith('.mjs')).map((f) => f.slice(0, -4)).filter((f) => !FILES.includes(f) && !SEPARATE.has(f));
// Without dependencies nearly every file fails for the same reason: say it once, up front.
const deps = existsSync(path.join(DIR, '..', 'node_modules', 'typescript'));
if (!deps) console.error('run-all: node_modules/typescript is missing: run `npm ci` first, or most files will fail.\n');

const results = [];
for (const f of files) {
  const file = path.join(DIR, `${f}.mjs`);
  if (!existsSync(file)) { results.push({ f, code: 'missing', s: 0 }); continue; }
  console.log(`\n━━ ${f} ━━`);
  const t = Date.now();
  // A developer's own ~/.config/tracegate/accounts.json must not change which account the fakes see.
  const r = spawnSync(process.execPath, [file], { stdio: 'inherit', env: { ...process.env, TRACEGATE_ACCOUNTS: process.env.TRACEGATE_ACCOUNTS || 'off' } });
  results.push({ f, code: r.status ?? r.signal ?? 'killed', s: (Date.now() - t) / 1000 });
}

const bad = results.filter((r) => r.code !== 0);
const total = results.reduce((a, r) => a + r.s, 0);
console.log(`\n━━ summary${shard ? ` (shard ${shard})` : ''}: ${results.length - bad.length} of ${results.length} files passed in ${Math.round(total)} s ━━`);
for (const r of results) console.log(`  ${r.code === 0 ? 'pass' : 'FAIL'}  ${r.f.padEnd(16)} ${r.s.toFixed(1).padStart(7)} s${r.code === 0 ? '' : `  (exit ${r.code})`}`);
if (strays.length && !want.length) console.log(`\nrun-all: not in FILES, so never run: ${strays.join(', ')}`);
process.exitCode = bad.length || (strays.length && !want.length) ? 1 : 0;
