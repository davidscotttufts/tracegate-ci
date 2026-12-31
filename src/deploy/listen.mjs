// `tracegate deploy listen`: the deploy device waits on the release bus for deploy
// requests addressed to it, and runs each through `deploy run` (policy, role, target, tip).
//
// A request is a bus note `deploy-request <project>` sent to this device
// (`tracegate deploy request <project>`). It carries a project name and NOTHING else:
// no commit, no arguments, no policy, no approval. It means "look at <project>'s tip now".
// A note with anything more is ignored. The commit is what this device fetches; the
// arguments are none; the policy and any approval are read and verified here.
//
// Requests already on the bus when the listener starts are not replayed (unless
// --catch-up). The answer goes back to the requester as a `deploy-result` note.
// Run it under systemd: `tracegate deploy listen --print-unit`.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as busApi from '../bus.mjs';
import { settings } from '../role/index.mjs';
import { applyMachineEnv, loadDeployConfig, PROJECT } from './config.mjs';
import { gateCapable, runDeploy } from './run.mjs';

export const REQUEST = /^deploy-request ([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const keyOf = (e) => `${e.at}|${e.host}|${e.text}`;

/** The requests in `events` addressed to `host` (names compare without case), oldest first. */
export function requestsFor(events, host) {
  const me = String(host).toLowerCase();
  return events.filter((e) => e && e.kind === 'note' && String(e.to ?? '').toLowerCase() === me && typeof e.text === 'string' && e.text.startsWith('deploy-request'))
    .map((e) => { const m = REQUEST.exec(e.text); return { event: e, key: keyOf(e), project: m ? m[1] : null }; });
}

function loadSeen(file) { try { return new Set(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return new Set(); } }
function saveSeen(file, seen) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify([...seen].slice(-2000)), { mode: 0o600 });
}

/** One pass: run every new request. Returns the outcomes. */
export async function listenOnce({ cfg, host, seen, log, waitMin = 0, run = runDeploy }) {
  const s = busApi.busStatus({ n: 200 });
  if (!s.ok) { log(`bus: ${s.why === 'off' ? 'no bus configured ("bus" in deploy.json, or TRACEGATE_BUS)' : `unavailable (${s.why})`}`); return []; }
  const outcomes = [];
  for (const r of requestsFor(s.events, host)) {
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    if (!r.project) { log(`ignored a request from ${r.event.host}: a request names one project and nothing else (${JSON.stringify(r.event.text.slice(0, 80))})`); continue; }
    if (!cfg.projects[r.project]) {
      log(`ignored a request from ${r.event.host}: this device has no deploy for ${r.project}`);
      busApi.note({ to: r.event.host, text: `deploy-result ${r.project} - refused: ${host} has no deploy for ${r.project}` });
      continue;
    }
    log(`request from ${r.event.host}: deploy ${r.project}`);
    const o = await run(r.project, { cfg, waitMin, requestedBy: r.event.host, log });
    outcomes.push({ request: r, outcome: o });
    busApi.note({ to: r.event.host, text: `deploy-result ${r.project} ${o.commit ? o.commit.slice(0, 12) : '-'} ${o.verdict} exit ${o.exitCode}${o.why ? `: ${String(o.why).slice(0, 300)}` : ''}` });
  }
  return outcomes;
}

export async function listen(o = {}) {
  const log = (m) => process.stderr.write(`${new Date().toISOString()} tracegate deploy listen: ${m}\n`);
  const cfg = loadDeployConfig();
  applyMachineEnv(cfg);
  const host = settings().host;
  if (gateCapable(host)) { log(`${host} is registered with the gate capability: it never deploys (docs/design/deploy-device.md)`); return 11; }
  const file = path.join(cfg.stateDir, 'listen-seen.json');
  const seen = loadSeen(file);
  if (!o['catch-up']) {
    const s = busApi.busStatus({ n: 200 });
    if (s.ok) for (const r of requestsFor(s.events, host)) seen.add(r.key);
  }
  saveSeen(file, seen);
  log(`listening as ${host} for ${Object.keys(cfg.projects).join(', ')} every ${cfg.pollSec} s`);
  let stop = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { stop = true; });
  const waitMin = o['wait-min'] === undefined || o['wait-min'] === true ? 0 : Number(o['wait-min']);
  for (;;) {
    await listenOnce({ cfg, host, seen, log, waitMin });
    saveSeen(file, seen);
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

/** A systemd unit for the listener. */
export function systemdUnit({ node = process.execPath, cli, user = process.env.USER || 'deploy', config } = {}) {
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
# One deploy at a time; a stop waits for the deploy in flight (its role check fences it anyway).
KillMode=mixed
TimeoutStopSec=600
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
`;
}
