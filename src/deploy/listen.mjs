// `tracegate deploy listen`: the deploy device waits on the release bus for deploy
// requests addressed to it, and runs each through `deploy run` (policy, role, target, tip).
//
// A request is a bus note `deploy-request <project>` sent to this device
// (`tracegate deploy request <project>`). It carries a project name and NOTHING else:
// no commit, no arguments, no policy, no approval. It means "look at <project>'s tip now".
// A note with anything more is ignored. The commit is what this device fetches; the
// arguments are none; the policy and any approval are read and verified here.
//
// It reads the bus incrementally: one listing of event names per pass, then only the names
// it has not read before (remembered in stateDir), so a bus with thousands of events stays
// one cheap call. Several requests for one project in a pass are one deploy, and a tip this
// device already deployed is not deployed again.
//
// Requests already on the bus the first time a listener starts on a device are not
// replayed (unless --catch-up); a restart answers what came while it was down, but a request
// older than `requestMaxAgeMin` (default 60, by the event's own time) is answered "expired"
// and never run, so a restart after a long outage does not replay a backlog. An event whose
// read failed stays unseen and is tried again next poll. Each poll also records the signed
// policy of every configured project, so an "off" is remembered even if no deploy ran after
// it, and an older "auto" put back later is a rollback. The answer goes back to each requester as a `deploy-result` note.
// Run it under systemd: `tracegate deploy listen --print-unit`.
import { setTimeout as delay } from 'node:timers/promises';
import * as busApi from '../bus.mjs';
import { settings } from '../role/index.mjs';
import { applyMachineEnv, loadDeployConfig, PROJECT } from './config.mjs';
import { poolAllows, runDeploy } from './run.mjs';
import { readPolicy } from './policy.mjs';
import { STATE_EXIT, deviceMode, seenEvents, stateProblem } from './state.mjs';
import path from 'node:path';
import { instanceLock } from '../instance-lock.mjs';

export const REQUEST = /^deploy-request ([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

/** Is this event a request addressed to `host`? { project } (null when malformed) or null. */
export function requestFor(e, host) {
  if (!e || e.kind !== 'note' || String(e.to ?? '').toLowerCase() !== String(host).toLowerCase()) return null;
  if (typeof e.text !== 'string' || !e.text.startsWith('deploy-request')) return null;
  const m = REQUEST.exec(e.text);
  return { project: m ? m[1] : null };
}

/** Read what is new on the bus, then deploy each project asked for once. Returns the outcomes. */
/** Record the current signed policy of every configured project (the rollback guard's memory). */
export function notePolicies(cfg, log) {
  let policy;
  try { policy = readPolicy(); } catch (e) { log(`role store: ${e.message} (policy not recorded this poll)`); return; }
  for (const n of Object.keys(cfg.projects)) deviceMode(cfg, n, policy, { record: true });
}

export async function listenOnce({ cfg, host, seen, log, waitMin = 0, run = runDeploy, max = 25, now = Date.now, cache = null }) {
  const damaged = stateProblem(cfg);
  if (damaged) { log(damaged.message); return [{ refused: STATE_EXIT, why: damaged.message }]; }
  notePolicies(cfg, log);
  const s = busApi.eventsSince(seen, { max, cache });
  if (!s.ok) { log(`bus: ${s.why === 'off' ? 'no bus configured ("bus" in deploy.json, or TRACEGATE_BUS)' : `unavailable (${s.why})`}`); return []; }
  const wanted = new Map(); // project → requesters, in order
  const maxAgeMs = cfg.requestMaxAgeMin * 60_000;
  for (const { name, data, bad, failed } of s.events) {
    if (failed) { log(`bus: could not read ${name} (${String(failed).slice(0, 200)}); trying it again next poll`); continue; }
    seen.add(name);
    if (bad) { log(`bus: ${name} is ${bad}; skipped`); continue; }
    const r = requestFor(data, host);
    if (!r) continue;
    const at = Date.parse(data.at);
    if (r.project && !(Number.isFinite(at) && now() - at <= maxAgeMs)) {
      log(`ignored a request from ${data.host} for ${r.project} sent ${data.at}: older than ${cfg.requestMaxAgeMin} min`);
      busApi.note({ to: data.host, text: `deploy-result ${r.project} - expired: the request was older than ${cfg.requestMaxAgeMin} min when ${host} read it; ask again` });
      continue;
    }
    if (!r.project) { log(`ignored a request from ${data.host}: a request names one project and nothing else (${JSON.stringify(data.text.slice(0, 80))})`); continue; }
    if (!cfg.projects[r.project]) {
      log(`ignored a request from ${data.host}: this device has no deploy for ${r.project}`);
      busApi.note({ to: data.host, text: `deploy-result ${r.project} - refused: ${host} has no deploy for ${r.project}` });
      continue;
    }
    if (!wanted.has(r.project)) wanted.set(r.project, { from: [], names: [] });
    const w = wanted.get(r.project);
    w.names.push(name);
    if (!w.from.includes(data.host)) w.from.push(data.host);
  }
  seen.save();
  const outcomes = [];
  for (const [project, { from, names }] of wanted) {
    log(`request${from.length > 1 ? 's' : ''} from ${from.join(', ')}: deploy ${project}`);
    const o = await run(project, { cfg, waitMin, requestedBy: from.join(', '), skipUnchanged: true, unattended: true, log });
    outcomes.push({ project, from, outcome: o });
    const retry = o.verdict === 'retry-later';
    // Refused for now: the requests stay unseen, so the next poll tries again (until they
    // expire under requestMaxAgeMin). Each requester hears "retry-later" once.
    if (retry) { for (const n of names) seen.delete(n); seen.save(); }
    const quiet = retry && names.every((n) => seen.retryNoted.has(n));
    if (retry) for (const n of names) seen.retryNoted.add(n);
    if (!quiet) for (const to of from) busApi.note({ to, text: `deploy-result ${project} ${o.commit ? o.commit.slice(0, 12) : '-'} ${o.verdict} exit ${o.exitCode}${o.why ? `: ${String(o.why).slice(0, 300)}` : ''}` });
  }
  return outcomes;
}

/** The lock that makes one process per device answer deploy requests: `deploy listen` and
 *  `pool listen` (which hosts the same poller) both take it. */
export const deployLock = (cfg, o) => instanceLock(path.join(cfg.stateDir, 'deploy-listen.lock'), o);

/** The deploy listener's loop body, so `deploy listen` and `pool listen` run the same code.
 *  Throws StateError when the device's memory is damaged. tick() → 0, or STATE_EXIT. */
export function deployPoller({ cfg, host, log, o = {}, cache = null, run }) {
  const seen = seenEvents(cfg);
  const damaged = stateProblem(cfg);
  if (damaged) { const e = new Error(damaged.message); e.exitCode = STATE_EXIT; throw e; }
  // The first start on this device: what is on the bus was asked before it existed. Mark it
  // read, unread. Saved (and `first` cleared) only once a listing succeeded: until then each
  // poll tries again, so a bus that was away never turns its backlog into requests.
  const skipBacklog = () => {
    const s = busApi.eventsSince(seen, { max: 0 });
    if (s.ok) { for (const n of s.all) seen.add(n); seen.save(); return true; }
    log(`bus: ${s.why === 'off' ? 'no bus configured' : `unavailable (${s.why})`}; the backlog is skipped once it can be listed`);
    return false;
  };
  return {
    async tick() {
      if (seen.first && !o['catch-up']) { notePolicies(cfg, log); skipBacklog(); return 0; }
      const r = await listenOnce({ cfg, host, seen, log, waitMin: o.waitMin ?? 0, cache, ...(run ? { run } : {}) });
      return r[0]?.refused === STATE_EXIT ? STATE_EXIT : 0;
    },
  };
}

export async function listen(o = {}) {
  const log = (m) => process.stderr.write(`${new Date().toISOString()} tracegate deploy listen: ${m}\n`);
  const cfg = loadDeployConfig();
  applyMachineEnv(cfg);
  const host = settings().host;
  const allowed = poolAllows(host);
  if (!allowed.ok) { log(allowed.why); return 11; }
  let poller;
  try { poller = deployPoller({ cfg, host, log, o }); } catch (e) { log(e.message); return STATE_EXIT; }
  const lock = deployLock(cfg);
  if (!lock.ok) { log(`deploy requests on this device are already answered by pid ${lock.holder?.pid ?? '?'} (\`deploy listen\` or \`pool listen\`)`); return 0; }
  log(`listening as ${host} for ${Object.keys(cfg.projects).join(', ')} every ${cfg.pollSec} s`);
  let stop = false;
  // A stop while a deploy runs lets that deploy finish (run.mjs); the loop just ends after it.
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stop = true; });
  try {
    for (;;) {
      if (await poller.tick() === STATE_EXIT) return STATE_EXIT;
      if (o.once || stop) return 0;
      await delay(cfg.pollSec * 1000);
      if (stop) return 0;
    }
  } finally { lock.release(); }
}

/** Ask a deploy device, over the bus, to look at a project's tip. Never an approval. */
export function request(project, o = {}) {
  if (!PROJECT.test(String(project ?? ''))) throw new Error('deploy request: give a project');
  if (!o.to || o.to === true) throw new Error('deploy request: --to <device> (the deploy device; `tracegate deploy-target show` lists them)');
  const r = busApi.note({ to: String(o.to), text: `deploy-request ${project}` });
  if (!r.ok) throw new Error(`deploy request: bus ${r.why === 'off' ? 'not configured' : `unavailable (${r.why})`}`);
  return r.event;
}

/** A systemd unit for the listener. `cfg` sets the stop timeout: the longest deploy plus
 * its stop grace, so systemd never SIGKILLs a deploy that is finishing its canary. */
export function systemdUnit({ node = process.execPath, cli, user = process.env.USER || 'deploy', config, cfg } = {}) {
  const longest = Math.max(30 + 90 + 30, ...Object.values(cfg?.projects ?? {}).map((p) => p.installMaxMin + p.maxMin + p.stopGraceMin));
  const stopSec = Math.ceil(longest * 60 + 300);
  return `[Unit]
Description=tracegate deploy listener (deploys requested on the release bus)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${user}
${config ? `Environment=TRACEGATE_DEPLOY_CONFIG=${config}\n` : ''}ExecStart=${node} ${cli} deploy listen
Restart=on-failure
RestartSec=30
# Stopping: systemd sends SIGTERM to the listener only (KillMode=mixed). A deploy in flight
# runs in its own process group and is NOT killed: it may finish or roll back its canary.
# Its group is stopped only after the project's stopGraceMin, and the deployer role is
# released only after the group has exited. A stop during the install ends the run before
# the command starts. TimeoutStopSec is the longest installMaxMin + maxMin + stopGraceMin in
# deploy.json, plus 5 minutes, so systemd's final SIGKILL never comes first.
KillMode=mixed
KillSignal=SIGTERM
TimeoutStopSec=${stopSec}
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
}
