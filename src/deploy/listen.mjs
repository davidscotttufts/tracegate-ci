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
// replayed (unless --catch-up); a restart answers what came while it was down. The answer goes back to each requester as a `deploy-result` note.
// Run it under systemd: `tracegate deploy listen --print-unit`.
import { setTimeout as delay } from 'node:timers/promises';
import * as busApi from '../bus.mjs';
import { settings } from '../role/index.mjs';
import { applyMachineEnv, loadDeployConfig, PROJECT } from './config.mjs';
import { poolAllows, runDeploy } from './run.mjs';
import { seenEvents } from './state.mjs';

export const REQUEST = /^deploy-request ([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

/** Is this event a request addressed to `host`? { project } (null when malformed) or null. */
export function requestFor(e, host) {
  if (!e || e.kind !== 'note' || String(e.to ?? '').toLowerCase() !== String(host).toLowerCase()) return null;
  if (typeof e.text !== 'string' || !e.text.startsWith('deploy-request')) return null;
  const m = REQUEST.exec(e.text);
  return { project: m ? m[1] : null };
}

/** Read what is new on the bus, then deploy each project asked for once. Returns the outcomes. */
export async function listenOnce({ cfg, host, seen, log, waitMin = 0, run = runDeploy, max = 25 }) {
  const s = busApi.eventsSince(seen, { max });
  if (!s.ok) { log(`bus: ${s.why === 'off' ? 'no bus configured ("bus" in deploy.json, or TRACEGATE_BUS)' : `unavailable (${s.why})`}`); return []; }
  const wanted = new Map(); // project → requesters, in order
  for (const { name, data } of s.events) {
    seen.add(name);
    const r = requestFor(data, host);
    if (!r) continue;
    if (!r.project) { log(`ignored a request from ${data.host}: a request names one project and nothing else (${JSON.stringify(data.text.slice(0, 80))})`); continue; }
    if (!cfg.projects[r.project]) {
      log(`ignored a request from ${data.host}: this device has no deploy for ${r.project}`);
      busApi.note({ to: data.host, text: `deploy-result ${r.project} - refused: ${host} has no deploy for ${r.project}` });
      continue;
    }
    if (!wanted.has(r.project)) wanted.set(r.project, []);
    if (!wanted.get(r.project).includes(data.host)) wanted.get(r.project).push(data.host);
  }
  seen.save();
  const outcomes = [];
  for (const [project, from] of wanted) {
    log(`request${from.length > 1 ? 's' : ''} from ${from.join(', ')}: deploy ${project}`);
    const o = await run(project, { cfg, waitMin, requestedBy: from.join(', '), skipUnchanged: true, log });
    outcomes.push({ project, from, outcome: o });
    for (const to of from) busApi.note({ to, text: `deploy-result ${project} ${o.commit ? o.commit.slice(0, 12) : '-'} ${o.verdict} exit ${o.exitCode}${o.why ? `: ${String(o.why).slice(0, 300)}` : ''}` });
  }
  return outcomes;
}

export async function listen(o = {}) {
  const log = (m) => process.stderr.write(`${new Date().toISOString()} tracegate deploy listen: ${m}\n`);
  const cfg = loadDeployConfig();
  applyMachineEnv(cfg);
  const host = settings().host;
  const allowed = poolAllows(host);
  if (!allowed.ok) { log(allowed.why); return 11; }
  const seen = seenEvents(cfg);
  if (seen.first && !o['catch-up']) {
    // The first start on this device: what is on the bus was asked before it existed. Mark
    // it read, unread. A restart keeps its state and answers what came while it was down.
    const s = busApi.eventsSince(seen, { max: 0 });
    if (s.ok) for (const n of s.all) seen.add(n);
  }
  seen.save();
  log(`listening as ${host} for ${Object.keys(cfg.projects).join(', ')} every ${cfg.pollSec} s`);
  let stop = false;
  // A stop while a deploy runs lets that deploy finish (run.mjs); the loop just ends after it.
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stop = true; });
  for (;;) {
    await listenOnce({ cfg, host, seen, log, waitMin: o.waitMin ?? 0 });
    if (o.once || stop) return 0;
    await delay(cfg.pollSec * 1000);
    if (stop) return 0;
  }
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
  const longest = Math.max(90 + 30, ...Object.values(cfg?.projects ?? {}).map((p) => p.maxMin + p.stopGraceMin));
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
# released only after the group has exited. TimeoutStopSec is the longest maxMin +
# stopGraceMin in deploy.json, plus 5 minutes, so systemd's final SIGKILL never comes first.
KillMode=mixed
KillSignal=SIGTERM
TimeoutStopSec=${stopSec}
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
}
