// `tracegate remote …`: gate a commit on a remote Linux worker over SSH
// (docs/remote-gate.md).
//
// Controller side (the machine that submits):
//   run     [--repo d] [--base sha] [--base-ref ref] [--max-min n] [--accept-out f] [--json]
//           snapshot the clean candidate, gate it remotely, validate the result locally.
//           Prints one JSON outcome; exit 0 green, 1 red, 3 fallback ("gate locally").
//   job     <name> <file>… [--repo d] [--max-min n] [--detach] [--json]
//           run one of the config's small jobs (remote.jobs) on the listed files of the
//           clean candidate. Exit 0 passed, 1 failed, 3 fallback. Never a gate: the
//           verdict is not "green" and no acceptance record is written.
//           --detach: submit, start, print the request id and return (exit 0); a
//           detached waiter writes the result when the worker finishes. A busy
//           worker is a fallback with "busy": true (exit 3): skip, do not retry.
//   state   --id <request id> [--json]   a detached request's state: queued, running,
//           passed, failed or unknown (exit 0 passed, 1 failed, 3 unknown, 4 queued/running)
//   wait    --id <request id>            the detached waiter (started by --detach)
//   status  [--id <request id>]   without --id: the requests this machine sent; with it:
//                                 the worker's journal state for that request
//   fetch   --id <request id> [--out dir]   bring a finished job's gate log home
//   cancel  --id <request id>     ask the worker to cancel (the supervisor stops it)
//   payload [--out file.tgz]      print this installation's policy pin; --out writes the payload
// Worker side (the Linux host):
//   worker | runner <id> | recover [--config worker.json]   the installed entry points
//   install-worker --config <file> [--force]   provision this Linux host (root)
// GCE (the "gce" provider):
//   provision-gce [--project p] [--zone z] [--instance i] [--client-key f.pub] [--yes]
//           write the worker's configuration into an existing instance's metadata and
//           restart it; prints the change and does nothing without --yes
//
// A remote GREEN is never imported into the local ledger: a footprint recorded on a
// Linux worker is not a footprint of this machine. It only answers "did this exact
// tree pass the project's gate over there".
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = () => path.join(process.env.TRACEGATE_REMOTE_CACHE || path.join(os.homedir(), '.cache', 'tracegate', 'remote'));
function privateDir(p) { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); fs.chmodSync(p, 0o700); return p; }
const requestsDir = () => privateDir(path.join(cacheDir(), 'requests'));
const detachedDir = () => privateDir(path.join(cacheDir(), 'detached'));
const KEEP_REQUESTS = 50;

function saveRequest(bytes) {
  const id = JSON.parse(bytes.toString('utf8')).id;
  const dir = requestsDir();
  fs.writeFileSync(path.join(dir, `${id}.json`), bytes, { mode: 0o600 });
  const old = fs.readdirSync(dir).filter((n) => /^[a-f0-9]{32}\.json$/.test(n))
    .map((n) => [n, fs.statSync(path.join(dir, n)).mtimeMs]).sort((a, b) => b[1] - a[1]).slice(KEEP_REQUESTS);
  for (const [n] of old) fs.rmSync(path.join(dir, n), { force: true });
}
function loadRequest(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('give --id <32-hex request id> (see `tracegate remote status`)');
  const p = path.join(requestsDir(), `${id}.json`);
  if (!fs.existsSync(p)) throw new Error(`no request ${id} was sent from this machine`);
  return fs.readFileSync(p);
}

async function config(o) {
  const { ctx } = await import('./config.mjs');
  const { remoteConfig } = await import('./remote-config.mjs');
  const c = ctx();
  const cfg = remoteConfig({ repo: c.remote, root: c.root });
  if (!cfg.enabled) throw Object.assign(new Error(cfg.why), { exitCode: 3 });
  return { c, cfg };
}

/** Reach the host through the provider and return a connector for control calls. */
async function reachHost(cfg, work, log, { start = true } = {}) {
  const { loadProvider } = await import('./remote-config.mjs');
  const { pinnedHostKey, remoteGateSshPlan } = await import('./remote/ssh.mjs');
  const { sshConnector } = await import('./remote/controller.mjs');
  const { reachBoundMs } = await import('./remote/static.mjs');
  const provider = await loadProvider(cfg);
  const bound = provider.boundMs ?? reachBoundMs();
  const began = performance.now();
  const ctxp = { config: cfg, log, left: () => bound - (performance.now() - began) };
  const off = await provider.disabled?.(ctxp);
  if (off) throw new Error(`remote gate disabled (${off})`);
  // A read of a detached job never boots a stopped host: a host that is down has
  // nothing running, and the read is unknown until it is up again.
  if (start) await provider.start?.(ctxp);
  const at = await provider.reach(ctxp);
  if (!at || at.fallback) throw new Error(at?.fallback ?? 'remote gate host unreachable');
  const trust = { runnerId: cfg.runnerId, policySha256: cfg.policySha256, publicHostKey: cfg.publicHostKey,
    hostKey: pinnedHostKey(cfg.publicHostKey), identityFile: cfg.identityFile, user: at.user ?? cfg.user, host: at.host, port: at.port };
  remoteGateSshPlan(trust, '/dev/null');
  return { connect: sshConnector({ trust, privateDir: work }), close: () => at.close?.() };
}

function workDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-remote-'));
  fs.chmodSync(d, 0o700);
  return d;
}

export async function run(o, { log = (m) => console.error(`tracegate remote: ${m}`) } = {}) {
  // No usable config is a fallback, not an error: a train then gates locally.
  let c, cfg;
  try { ({ c, cfg } = await config(o)); } catch (e) { return { verdict: 'fallback', reason: e.message }; }
  const { payloadSha256 } = await import('./remote/payload.mjs');
  const { loadProvider, loadEvidenceValidator } = await import('./remote-config.mjs');
  const { reachBoundMs, runRemoteGateOnHost } = await import('./remote/static.mjs');
  const fallback = (reason) => ({ verdict: 'fallback', reason, runner: cfg.runnerId });
  // The controller and the worker must be the same reviewed code: refuse to submit
  // from a tracegate-ci whose payload is not the pinned policy.
  const mine = payloadSha256();
  if (mine !== cfg.policySha256) return fallback(`this tracegate-ci's payload ${mine.slice(0, 12)} is not the pinned policy ${cfg.policySha256.slice(0, 12)} (run \`tracegate remote payload\` here and on the worker)`);
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
  const repo = o.repo && o.repo !== true ? path.resolve(o.repo) : c.root;
  const baseRef = o['base-ref'] && o['base-ref'] !== true ? o['base-ref'] : cfg.baseRef;
  let commit, base;
  try {
    commit = git('-C', repo, 'rev-parse', 'HEAD');
    base = o.base && o.base !== true ? git('-C', repo, 'rev-parse', '--verify', `${o.base}^{commit}`) : git('-C', repo, 'rev-parse', '--verify', `${baseRef}^{commit}`);
  } catch (e) { return fallback(`candidate unreadable: ${e.message.split('\n')[0]}`); }
  const maxMin = Number(o['max-min'] ?? (o.train ? cfg.trainMaxMin : cfg.maxMin));
  if (!(maxMin > 0)) throw new Error('remote run: --max-min must be a positive number');
  let provider, validateEvidence;
  try { provider = await loadProvider(cfg); validateEvidence = await loadEvidenceValidator(cfg); }
  catch (e) { return fallback(`remote provider/validator: ${e.message}`); }
  const work = workDir();
  try {
    const home = fs.mkdtempSync(path.join(work, 'home-'));
    const logDir = privateDir(path.join(cacheDir(), 'logs'));
    const outcome = await runRemoteGateOnHost({ config: cfg, provider, reachMs: reachBoundMs(), log,
      repo, home, commit, base, baseRef, workRoot: work, logDir, gate: cfg.gate, requireNode: cfg.requireNode,
      validateEvidence, job: o.job ?? null, detach: Boolean(o.detach && o.job),
      onRequest: saveRequest, pollMs: cfg.pollSec * 1000, maxMs: Math.round(maxMin * 60_000) });
    if (outcome.verdict === 'green' && o['accept-out'] && o['accept-out'] !== true) {
      const a = outcome.accepted;
      fs.writeFileSync(o['accept-out'], JSON.stringify({ version: 1, requestId: a.requestId, commit: a.commit, tree: a.tree, base,
        runnerId: a.runnerId, policySha256: cfg.policySha256, gateDurationMs: a.gateDurationMs, acceptedAt: new Date().toISOString() }) + '\n',
      { flag: 'wx', mode: 0o600 });
    }
    return outcome.verdict === 'detached' ? { ...outcome, runner: outcome.runner ?? cfg.runnerId, maxMin } : outcome;
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

export const exitFor = (outcome) => (['green', 'passed'].includes(outcome.verdict) ? 0 : ['red', 'failed'].includes(outcome.verdict) ? 1 : 3);

async function control(o, operation) {
  const { cfg } = await config(o);
  const requestBytes = loadRequest(o.id);
  const { remoteGateControl } = await import('./remote/controller.mjs');
  const work = workDir();
  let host;
  try {
    host = await reachHost(cfg, work, (m) => console.error(`tracegate remote: ${m}`));
    const got = await remoteGateControl({ connect: host.connect, requestBytes, operation, spoolRoot: work });
    if (got.code !== 0) throw new Error(`worker answered ${got.reason}`);
    try {
      if (operation === 'log') {
        const out = privateDir(o.out && o.out !== true ? path.resolve(o.out) : path.join(cacheDir(), 'logs'));
        const dest = path.join(out, `${o.id}.log.gz`);
        fs.copyFileSync(got.frame.paths['gate.log.gz'], dest);
        return { id: o.id, log: dest };
      }
      return JSON.parse(fs.readFileSync(got.frame.paths['status.json'], 'utf8'));
    } finally { fs.rmSync(got.frame.work, { recursive: true, force: true }); }
  } finally { host?.close(); fs.rmSync(work, { recursive: true, force: true }); }
}

// ---- detached small jobs (remote job --detach) ----------------------------------
// The worker's journal already outlives the submitter, so a detached request needs no
// new protocol. The submitter returns after `start`; a waiter started in its own
// session polls the journal and writes <id>.result.json when the job ends. Any later
// `remote state` read that finds the job ended writes the same file (remote-detach.mjs).

function loadDetachedMeta(id) {
  loadRequest(id); // the id check, and "sent from this machine"
  const p = path.join(detachedDir(), `${id}.json`);
  if (!fs.existsSync(p)) throw new Error(`request ${id} was not submitted with --detach`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

async function submitDetached(o, job) {
  const outcome = await run({ ...o, job, detach: true });
  if (outcome.verdict !== 'detached') return outcome.reason === 'worker busy' ? { ...outcome, busy: true } : outcome;
  const { c } = await config(o);
  const repo = o.repo && o.repo !== true ? path.resolve(o.repo) : c.root;
  const meta = { version: 1, id: outcome.id, job, repo, head: outcome.commit, maxMin: outcome.maxMin, submittedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(detachedDir(), `${outcome.id}.json`), JSON.stringify(meta) + '\n', { mode: 0o600 });
  const { spawnDetachedWaiter } = await import('./remote-detach.mjs');
  let waiter = null;
  try {
    waiter = spawnDetachedWaiter({ argv: [path.join(HERE, 'cli.mjs'), 'remote', 'wait', '--id', outcome.id], cwd: c.root,
      logFile: path.join(detachedDir(), `${outcome.id}.log`) });
  } catch (e) { console.error(`tracegate remote: no waiter started (${e.message}); read it with \`tracegate remote state --id ${outcome.id}\``); }
  return { verdict: 'detached', id: outcome.id, state: outcome.state === 'running' ? 'running' : 'queued', head: outcome.commit,
    job: job.name, files: job.files, runner: outcome.runner, waiter };
}

/** One read of the worker for a detached request (never boots a stopped host). */
async function readDetachedOnce(o, meta) {
  const { readDetached } = await import('./remote-detach.mjs');
  const requestBytes = loadRequest(meta.id);
  let cfg;
  try { ({ cfg } = await config(o)); } catch (e) { return { id: meta.id, head: meta.head, state: 'unknown', final: false, reason: e.message }; }
  const { loadEvidenceValidator } = await import('./remote-config.mjs');
  const work = workDir();
  let host;
  try {
    host = await reachHost(cfg, work, () => {}, { start: false });
    const trust = { runnerId: cfg.runnerId, policySha256: cfg.policySha256, hostKey: (await import('./remote/ssh.mjs')).pinnedHostKey(cfg.publicHostKey) };
    return await readDetached({ connect: host.connect, requestBytes, spoolRoot: work, repo: meta.repo, home: fs.mkdtempSync(path.join(work, 'home-')),
      trust, gate: cfg.gate, job: meta.job, requireNode: cfg.requireNode, validateEvidence: await loadEvidenceValidator(cfg),
      logDir: privateDir(path.join(cacheDir(), 'logs')) });
  } catch (e) {
    return { id: meta.id, head: meta.head, job: meta.job?.name ?? null, state: 'unknown', final: false, reason: `worker unreachable: ${e.message}` };
  } finally { host?.close(); fs.rmSync(work, { recursive: true, force: true }); }
}

async function detachedStateCli(o) {
  const { detachedState } = await import('./remote-detach.mjs');
  const meta = loadDetachedMeta(o.id);
  return detachedState({ dir: detachedDir(), id: meta.id, read: () => readDetachedOnce(o, meta) });
}

async function waitCli(o) {
  const { waitDetached } = await import('./remote-detach.mjs');
  const meta = loadDetachedMeta(o.id);
  let pollMs = 30_000;
  try { pollMs = (await config(o)).cfg.pollSec * 1000; } catch { /* the reads say why */ }
  // The job's own bound plus the time a queued job may wait to be started.
  const maxMs = Math.round(((Number(meta.maxMin) || 60) + 30) * 60_000);
  const last = await waitDetached({ dir: detachedDir(), id: meta.id, read: () => readDetachedOnce(o, meta), pollMs, maxMs,
    log: (m) => console.error(`${new Date().toISOString()} tracegate remote wait: ${m}`) });
  return last.final ? 0 : 3;
}

/** Arguments that are neither a flag nor the value of one of `valued`. */
function positionals(argv, valued) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) out.push(argv[i]);
    else if (valued.includes(argv[i].slice(2))) i++;
  }
  return out;
}

export async function remote(sub, o, argv) {
  if (['worker', 'runner', 'recover'].includes(sub)) return (await import('./remote/main.mjs')).workerMain(argv);
  if (sub === 'payload') {
    const { buildPayloadFromDir, payloadFiles, payloadSha256 } = await import('./remote/payload.mjs');
    if (o.out && o.out !== true) fs.writeFileSync(o.out, buildPayloadFromDir());
    console.log(o.json ? JSON.stringify({ policySha256: payloadSha256(), files: payloadFiles() }) : payloadSha256());
    return 0;
  }
  if (sub === 'install-worker') {
    if (!o.config || o.config === true) throw new Error('install-worker: --config <file> (see docs/remote-gate.md)');
    const args = [path.join(HERE, 'remote-provision.sh'), path.resolve(o.config), ...(o.force ? ['--force'] : [])];
    return spawnSync('bash', args, { stdio: 'inherit', env: { ...process.env, TRACEGATE_REMOTE_PAYLOAD_DIR: path.join(HERE, 'remote'), TRACEGATE_NODE: process.execPath } }).status ?? 1;
  }
  if (sub === 'provision-gce') return (await import('./remote/providers/gce-provision.mjs')).provisionGce(o);
  if (sub === 'run' || sub === 'job') {
    let job = null;
    if (sub === 'job') {
      if (o['accept-out']) throw new Error('remote job: a small job is not a gate, so it has no --accept-out');
      const [name, ...files] = positionals(argv.slice(1), ['repo', 'base', 'base-ref', 'max-min']);
      if (!name || !files.length) throw new Error('remote job: give a job name and at least one file: tracegate remote job <name> <file>…');
      job = { name, files };
    }
    if (sub === 'job' && o.detach) {
      const outcome = await submitDetached(o, job);
      console.log(o.json ? JSON.stringify(outcome, null, 2) : outcome.verdict === 'detached' ? outcome.id : JSON.stringify(outcome));
      return outcome.verdict === 'detached' ? 0 : 3;
    }
    if (o.detach) throw new Error('remote run: --detach is for small jobs only (remote job <name> <file>… --detach)');
    const outcome = await run({ ...o, job });
    console.log(o.json ? JSON.stringify(outcome, null, 2) : JSON.stringify(outcome));
    return exitFor(outcome);
  }
  if (sub === 'state') {
    const out = await detachedStateCli(o);
    console.log(JSON.stringify(out, null, o.json ? 2 : 0));
    return (await import('./remote-detach.mjs')).stateExit(out.state);
  }
  if (sub === 'wait') return waitCli(o);
  if (sub === 'status' && (!o.id || o.id === true)) {
    const dir = requestsDir();
    const rows = fs.readdirSync(dir).filter((n) => /^[a-f0-9]{32}\.json$/.test(n)).map((n) => {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      return { id: r.id, createdAt: r.createdAt, commit: r.commit, runnerId: r.runnerId };
    }).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    if (o.json) console.log(JSON.stringify(rows, null, 2));
    else for (const r of rows) console.log(`${r.id}  ${r.createdAt}  ${r.commit.slice(0, 12)}  ${r.runnerId}`);
    return 0;
  }
  if (sub === 'status' || sub === 'cancel' || sub === 'fetch') {
    const out = await control(o, { status: 'status', cancel: 'cancel', fetch: 'log' }[sub]);
    console.log(JSON.stringify(out, null, o.json ? 2 : 0));
    return 0;
  }
  throw new Error('remote: run | job <name> <file>… [--detach] | state --id i | status [--id i] | fetch --id i | cancel --id i | payload | worker | runner <id> | recover | install-worker --config f | provision-gce [--yes]');
}
