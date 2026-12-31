#!/usr/bin/env node
/** Remote gate: the project's gate, as the supervisor's one command.
 *
 *   gate.mjs <worker.json> <request.json> <checkout> <artifacts-dir>
 *
 * Runs in the rebuilt checkout: the worker config's `gate.install` steps, then its
 * ONE `gate.command`. It writes the three fixed artifacts and exits with the gate's
 * exit code. When `gate.evidenceFile` is set, a missing file is a failure (exit 1),
 * never a quiet pass. Installed beside the worker; never read from the submitted
 * checkout. The environment is the runner's, fixed and closed; the gate spec is
 * the operator's configuration, never request data.
 */
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, createReadStream, createWriteStream, existsSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { gateOnly, jobSpec, sha256 } from './result.mjs';

const [configPath, requestPath, repo, out] = process.argv.slice(2);
if (!configPath || !requestPath || !repo || !out) { console.error('usage: gate.mjs <worker.json> <request.json> <checkout> <artifacts-dir>'); process.exit(2); }
const configured = JSON.parse(readFileSync(configPath, 'utf8')).gate;
const requestBytes = readFileSync(requestPath);
const request = JSON.parse(requestBytes.toString('utf8'));
// A small job runs its own configured steps, with the request's files as arguments.
const job = request.job ?? null;
const spec = job ? jobSpec(configured, job) : gateOnly(configured);
// The log is written plain while the gate runs, then gzipped into the artifact: a
// full gate can log ~250 MB, which outran a relay on fetch.
const logPath = join(out, 'gate.log');
const log = openSync(logPath, 'wx', 0o600);
const say = (text) => { writeFileSync(log, `${new Date().toISOString()} ${text}\n`); };
const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
const clean = () => git(['status', '--porcelain=v1', '--untracked-files=all']) === '';

function step({ run, cwd }, files = []) {
  say(`▶ ${run} (in ${cwd})${files.length ? ` files: ${files.join(' ')}` : ''}`);
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', run, 'sh', ...files], { cwd: join(repo, cwd), stdio: ['ignore', log, log], env: process.env });
    child.once('error', (error) => { say(`spawn failed: ${error.code}`); resolve(127); });
    child.once('exit', (code, signal) => resolve(code ?? 128 + (constants.signals[signal] ?? 0)));
  });
}

const startedAt = new Date().toISOString();
const treeBefore = git(['rev-parse', 'HEAD^{tree}']).trim();
const dirtyBefore = !clean();
say(`remote ${job ? `job ${job.name}` : 'gate'} ${request.id} commit ${request.commit} node ${process.versions.node}`);

let exitCode = 0;
// A test runner given one good name and one bad one passes on the good one alone.
for (const f of job?.files ?? []) {
  if (!existsSync(join(repo, spec.command.cwd, f))) { say(`no such file in this commit: ${f}`); exitCode = 1; }
}
for (const s of spec.install) if (exitCode === 0) exitCode = await step(s);
let gateDurationMs = 0;
if (exitCode === 0) {
  const t0 = performance.now();
  exitCode = await step(spec.command, job?.files);
  gateDurationMs = Math.max(1, Math.floor(performance.now() - t0));
}

// Evidence written by THIS run only: a file older than the start is not it.
const evidencePath = spec.evidenceFile ? join(repo, spec.evidenceFile) : null;
const evidenceOk = evidencePath && existsSync(evidencePath) && statSync(evidencePath).isFile()
  && statSync(evidencePath).mtimeMs >= Date.parse(startedAt) - 1000;
if (evidencePath && !evidenceOk) { say(`missing: evidence file ${spec.evidenceFile}`); if (exitCode === 0) exitCode = 1; }
// Publication accepts only private files; a copy would keep the source's mode.
writeFileSync(join(out, 'evidence.json'), evidenceOk ? readFileSync(evidencePath) : '{}\n', { flag: 'wx', mode: 0o600 });

const finishedAt = new Date().toISOString();
const treeAfter = git(['rev-parse', 'HEAD^{tree}']).trim();
const dirtyAfter = !clean();
say(`gate exit ${exitCode}; tree ${treeAfter === treeBefore ? 'unchanged' : 'CHANGED'}; ${dirtyAfter ? 'DIRTY' : 'clean'}`);
closeSync(log);
await pipeline(createReadStream(logPath), createGzip({ level: 6 }), createWriteStream(join(out, 'gate.log.gz'), { flags: 'wx', mode: 0o600 }));
unlinkSync(logPath);
const digest = (name) => sha256(readFileSync(join(out, name)));
const result = {
  version: 1, id: request.id, requestSha256: sha256(requestBytes),
  ...Object.fromEntries(['runnerId', 'policySha256', 'commit', 'base', 'baseRef', 'refsSha256', 'bundleSha256'].map((k) => [k, request[k]])),
  treeBefore, treeAfter, dirtyBefore, dirtyAfter, exitCode,
  ...(job ? { job } : {}),
  nodeVersion: process.versions.node, gate: spec, gateDurationMs, startedAt, finishedAt,
  artifacts: { gateLog: digest('gate.log.gz'), evidence: digest('evidence.json') },
};
writeFileSync(join(out, 'result.json'), JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
process.exit(exitCode);
