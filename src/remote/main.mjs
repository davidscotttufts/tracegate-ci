#!/usr/bin/env node
/** Remote gate: the worker host's entry point. Installed with the rest of this
 * directory (the reviewed payload) outside any submitted checkout.
 *
 *   main.mjs worker  [--config <worker.json>]   the ONLY command sshd runs for the gate
 *                                               key (authorized_keys `restrict,command=`).
 *                                               One frame in on stdin, at most one frame
 *                                               out on stdout. Exit WORKER_EXIT (0 ok,
 *                                               65 refused, 75 busy); stderr carries a
 *                                               one-line reason, never request content.
 *   main.mjs runner <job-id> [--config …]       launched by the worker outside the SSH
 *                                               session: supervise one admitted job
 *   main.mjs recover [--config …]               at boot: settle jobs a dead runner left
 *
 * The config path defaults to $TRACEGATE_REMOTE_WORKER_CONFIG, then
 * /etc/tracegate-remote/worker.json. Configuration is installed, never submitted.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizeGateSpec } from './result.mjs';
import { recoverInstalledJobs, remoteGateLauncher, runInstalledJob } from './runner.mjs';
import { handleRemoteGateConnection, WORKER_EXIT } from './worker.mjs';

export const DEFAULT_WORKER_CONFIG = '/etc/tracegate-remote/worker.json';

export async function workerMain(argv, env = process.env) {
  const i = argv.indexOf('--config');
  const configPath = i >= 0 ? argv[i + 1] : env.TRACEGATE_REMOTE_WORKER_CONFIG || DEFAULT_WORKER_CONFIG;
  const [sub, id] = argv.filter((a, k) => a !== '--config' && argv[k - 1] !== '--config');
  if (sub === 'worker') {
    try {
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      normalizeGateSpec(config.gate); // a worker with no valid gate refuses: the submitter falls back
      const launch = remoteGateLauncher(config, fileURLToPath(import.meta.url), configPath);
      const code = await handleRemoteGateConnection(process.stdin, process.stdout, { config, launch });
      if (code === WORKER_EXIT.busy) console.error('busy: another gate is unfinished');
      return code;
    } catch (error) {
      console.error(`refused: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`);
      return WORKER_EXIT.refused;
    }
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  if (sub === 'recover') {
    for (const row of await recoverInstalledJobs({ config })) console.log(JSON.stringify(row));
    return 0;
  }
  if (sub === 'runner' && id) {
    const { job, result } = await runInstalledJob({ config, configPath, id });
    // The journal's details (an exit code, or the closed cleanup reasons) and the
    // supervisor's own verdict reach the host's log, so an `interrupted` gate says
    // why. No request content, paths or secrets.
    console.log(JSON.stringify({ id, state: job.state, details: job.details,
      ...(result ? { exitCode: result.exitCode, owned: result.owned, cleanup: result.cleanup } : {}) }));
    return 0;
  }
  console.error('usage: main.mjs worker | runner <job-id> | recover [--config <worker.json>]');
  return 2;
}

// import.meta.url is realpath-resolved and argv[1] is as typed: compare realpaths,
// or an entry started through a symlink silently does nothing.
const entry = (() => { try { return realpathSync(process.argv[1]); } catch { return null; } })();
if (entry && fileURLToPath(import.meta.url) === entry) {
  process.exitCode = await workerMain(process.argv.slice(2));
}
