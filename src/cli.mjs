#!/usr/bin/env node
// Tracegate CLI. See docs/guide.md.
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DIR, ctx, lane, resolveHost } from './config.mjs';
import { effectiveMode, fullDone, fullRed, head, ingest, modeDecision, printSavings, report, select, status, triage } from './predictor.mjs';
import { replay } from './replay.mjs';
import { runLane } from './run.mjs';
import { sync } from './sync.mjs';

const USAGE = `usage: tracegate <command> [options]

  init    [--write] [--mcp]            propose lanes from the repo's Vitest configs; --write
                                       writes tracegate.config.json and wires the recorder
  doctor  [--lane <l>] [--canary]      check Node, Vitest, the recorder and the ledger;
                                       --canary records one test file to check the seam
  run     --lane <l> [--mode m] [--run <dir>] [--audit r] [--base <ref>] [--boot-digest d] -- <vitest args>
                                       select → vitest (recorded) → report → ingest
  pr      [--base <ref>] [--head <ref>] [--post-status] [--repo <owner/name>] [--sha <sha>]
          [--dry-run] [--json] [--fail-fast] [--tokens n] [--no-lease]
                                       the per-PR bar for base...head: the PR's changed tests,
                                       the must-run set and "pr.alwaysRun", then "pr.commands";
                                       --post-status sets the GitHub status local/pr-bar on
                                       HEAD (clean tree only). Exit 0 green, 1 red, 3 refused,
                                       4 green but not posted
  mode    --lane <l> [--why]           print the effective mode (off|shadow|enforce)
  select  --lane <l> --run <dir> [--mode m] [--audit r] [--boot-digest d]
                                       write <dir>/selected.txt and <dir>/predict.json;
                                       --boot-digest: the boot outcome at this tree, for
                                       the start-up split (a lane's "startup" block)
  report  --lane <l> --run <dir>       prediction vs <dir>/results.json; log misses
  ingest  --lane <l> --run <dir> [--expect-head <sha>] [--budget-s n]
                                       record footprints of green files
  triage  --lane <l> --file <path> --verdict flake|hole [--head <sha12>]
  replay  --lane <l> --head <commit> --at <iso> [--drop <regex>] [--ignore-lock] [--node <v>] [--out <json>]
  full-done --lane <l> [--packet <id>] record a complete whole-lane run: green, or (with the
                                       run's red packet) red only on files that passed alone
                                       on a quiet machine; otherwise logged red, exit 1
  prune   [--dry-run] [--json] [--keep-hours h] [--max-mb n] [--grace-min m] [--budget-s s] [--auto]
                                       remove footprints past the reuse window (and, over the
                                       size cap, the oldest) and blobs no footprint names;
                                       never the logs or packets. --dry-run reports only
  red     list | show <id> | write --lane <l> --run <dir> [--base ref] | score
          | annotate <id> --verdict real|flake-suspect|infra|unclear --escalate true|false
                     --confidence 0..1 --reasons "…"
          | verdict <id> | verdict --head <ref> [--train <id>] [--lane l] [--json]
                                       Red Reader: packets for red runs, and escalate-only
                                       opinions on them (an agent writes these over MCP);
                                       verdict: bisect or do-not-bisect for a red run
  deps    list | show <id> | score | bar [--lane l]
          | annotate <id> --affected all|none|<file,file…> --confidence 0..1 --reasons "…"
                                       dependency rule (Phase 3) and its oracle in shadow:
                                       packets for lockfile runs, predictions scored vs the full run
  conductor train --lane <l> --pr <id>=<ref> … [--base ref]
          | outcome --id <advice> [--red a,b] [--combination] | score
                                       fail-first order score, and train-composition advice
  train   add --pr <id>=<ref> [--target main] [--allow-large "<why>"] | drop --pr <id> | status [--json]
          | run [--target main] [--lane l] [--gate "<cmd>"] [--tokens n] [--no-lease] [--push]
                [--remote origin] [--remote-gate] [--no-verdict] [--json] [--quiet]
                                       local merge train: each batch is gated as its exact
                                       merge commit, red batches are bisected, green ones land
                                       by compare-and-swap; pushing is opt-in; --remote-gate
                                       gates on the remote worker first, locally on a fallback
  remote  run [--repo d] [--base sha] [--base-ref ref] [--max-min n] [--accept-out f] [--json]
          | job <name> <file>… (a small configured job; never a gate)
          | status [--id i] | fetch --id i [--out dir] | cancel --id i | payload [--out f.tgz]
          | worker | runner <id> | recover [--config worker.json] | install-worker --config f
          | provision-gce [--project p] [--zone z] [--instance i] [--client-key f.pub] [--yes]
                                       gate a clean commit on a Linux worker over SSH (pinned
                                       host key, forced command); the result is validated here
                                       and never imported into the ledger. run: exit 0 green,
                                       1 red, 3 fallback (gate locally) (docs/remote-gate.md)
  land-all run [--plan] [--once] [--to <step>] [--exclude n,m] [--no-deploy] [--skip-certify]
          | resume [--batch b] [--from <step>] [--rerun-full] [--plan] | status [--batch b] [--json]
          | plan [--batch b] | abandon --batch b
                                       land EVERY open PR as one batch: one integration branch,
                                       one gate, one PR (merged by --match-head-commit), one
                                       deploy, then the next batch. Resumable; stops only for a
                                       CODE conflict, an unfixable real red or a failed deploy,
                                       each with \`next:\`. Exit 0 done, 1 stopped, 3 refused
                                       (docs/land-all.md)
  drafts  [--json] [--owner <o>] [--repo <owner/name>] [--include-ready]
                                       read-only report on open drafts: one next action each
                                       (ask the owner, close, waiting on, merge main, run checks,
                                       ready for review) and the blockers ranked by the drafts
                                       each frees. Only suggests; never merges, marks ready,
                                       closes or pushes. Exit 0 complete, 2 when any part is
                                       unknown (docs/drafts.md)
  daemon  tick [--dry-run] [--lane l] [--gate "<cmd>"] [--no-lease] | status [--json]
          | install [--every 20] [--print] [--no-load] | uninstall [--no-load]
                                       work for an idle machine: the nightly full lane, and
                                       pre-gating PRs queued for the train, each in a
                                       throwaway worktree under a preemptible broker lease
  silence check [--lane l] [--base ref] [--json] | allow --file <f> [--kind k] --by <name>
                                       tests the change skipped, focused or deleted; allow is
                                       a person's decision (the Claude Code hook blocks agents)
  attest  [--commit c] [--lane l] [--sign | --no-sign] [--key k] [--status]
                                       sign what the green runs at a commit tested, as a
                                       git note (refs/notes/tracegate); --status also sets a
                                       GitHub commit status
  verify  [<commit>] [--allowed-signers f] [--allow-unsigned] [--json]
                                       check a commit's attestation: signature, commit, tree
  status                               ledger, entry bar and mode per lane
  version                              print the installed version (also --version, -v)
  savings [--lane l] [--json]          what reuse would have saved so far (from the shadow
                                       log, so it shows value before the entry bar is met)
  report-card [--lane l] [--json] [--redact] [--out file]
                                       miss rate with a 95% interval, hole exposure, audit
                                       cost, Red Reader and Conductor scores, from the logs
  sync    [--remote <[user@]host:/abs/ledger>]
  bus     status [--json] | claim --kind gate|train|deploy|release [--lane l] [--pr a,b] [--lease-min m]
          | release <id> [--result r] | note --text t [--to session|host|*] | warn | doctor [--json]
                                       the release bus: what OTHER machines are gating or
                                       deploying, from a shared store ("bus": "gs://…" or a
                                       directory). Advisory: it warns, never waits or refuses

  role    status [<role>] | claim <role> [--ttl 30m] [--hold] | renew <role> [--epoch N]
          | release <role> | handover <role> --to <host> | take <role> --reason "…" [--skip-preflight]
          | check <role> --epoch N
                                       a cross-machine lease with fencing ("which machine
                                       deploys"), in "roles": {"store": "gs://…" | "git+<remote>"
                                       | "file:///dir"}. Exit 3 held, 4 fenced, 5 preflight, 6 store,
                                       7 not a deploy target. Holding a role is never an approval
                                       (docs/design/roles.md)
  deploy  run <project> [--sha s] [--wait-min n] [--json] [-- <allowed args>]
          | listen [--once] [--catch-up] [--print-unit] | doctor [<project>] [--json]
          | request <project> --to <device> | approvals [--json]
          | policy show [<project>] | policy set <project> auto|ask|off [--key f] [--reason r] | policy cosign <project>
          | approve <project> <sha> [--ttl 2h] [--key f] | signers show [--json] | signers pin <login>…|--all
                                       deploy ON this machine (a deploy device, never a gate
                                       worker): the fetched tip of the project's base, its
                                       configured command and allowed args only, holding
                                       deployer:<project>. Policy off (default) | ask | auto;
                                       policy and approvals are signed by a person's SSH key (a
                                       security key unless the device allows software keys) and
                                       verified on the device, against its own signer lists (key
                                       files, or "github:<login>": their GitHub signing keys, pinned
                                       on first use; a new key needs \`signers pin\`). A bus
                                       request is never an approval (docs/design/deploy-device.md)
  deploy-target show [<project>] [--json] | set <project> <device…>|any [--reason r]
          | clear <project>            which devices may deploy each project, in the role store
                                       ("*" is the default). Only a listed device can claim
                                       deployer:<project>; a holder dropped from the list fails
                                       its next \`role check\`. Shows who holds each role now
  pool    show [--json] | join --capabilities gate,deploy [--kind k] [--note n] [--skip-github] [--no-doctor]
          | approve <device> [--key k] (a person: signs a pending device's admission)
          | device set <name> --capabilities gate,deploy|none | device remove <name>
                                       the devices in the pool (laptops, Linux boxes, cloud
                                       runners) and what each may do: gate, deploy

Broker (one queue for the machine's CI work; see docs/design/broker.md):
  lease   [--class c] [--tokens n] [--min-tokens m] [--mem-per-token MB] [--exclusive]
          [--est seconds] [--label l] [--deadline-min m] [--requeue] [--jobserver] [--on-demand]
          [--role r] [--quiet] -- <command…>
                                       run a command when the broker grants capacity;
                                       --min-tokens makes it elastic (granted m..n workers);
                                       --jobserver exports a make jobserver with the grant;
                                       --on-demand: a person asked for it now (a deploy): ahead
                                       of the queue, preemptible work yields; never stops a gate;
                                       --role r: only on the role's holder, with its epoch in
                                       TRACEGATE_ROLE_EPOCH (combines with --on-demand)
  observe --class c [--tokens n] [--label l] [--exclusive] [--yield] --watch-pid P [--quiet]
                                       register work coordinated elsewhere, never waiting;
                                       the broker records whether it WOULD have waited
                                       (adopt the broker beside existing locks, then compare);
                                       --yield: preemptible leases still yield to it (I11)
  observed [--json] [--hours h]        what observe recorded: would-have-waited grants,
                                       behind whom, and time over capacity
  machine [--json]                     this host's hardware, the latest load/memory sample,
                                       and the cpu/memory budgets the broker hands out now
  queue   [--json]                     running leases, the queue and the reservation
  explain <job id>                     why a job waits, and when it is reserved to start
  history [--n 50]                     recent broker events
  broker  serve | stop                 run the broker in the foreground / stop it
  broker  install [--print] [--no-load] | uninstall [--no-load] | status [--json]
                                       the broker as a per-user service (launchd on macOS,
                                       systemd --user on Linux): starts at login, never
                                       idles out, restarts if it stops. No sudo
  broker release <job id> --force      end a lease its holder cannot (alive but stuck);
                                       logged with who asked and the holder's pid
  mcp     [--allow-write]              Model Context Protocol server (stdio) for agents

Fleet (every project on this machine that uses Tracegate; see docs/fleet.md):
  fleet   add [<path>] [--name n] | remove <name|path> | list [--json]
          | scan [<dir>] [--add] [--json]
                                       the registry (~/.config/tracegate/fleet.json): scan finds
                                       repos with a config, a dependency or a vendored copy
  fleet   status [--json] [--project p] [--bus]
                                       each project's version, lanes (mode, entry bar, savings,
                                       misses), red runs and train queue, this machine's broker,
                                       and the alarms; --json is schema tracegate.fleet/v1.
                                       Read-only; --bus also reads the release bus. Exit 1 on a
                                       critical alarm
  fleet   probe [--bus]                one project's part of the snapshot, as JSON (status runs
                                       it in each project, in its own process)
  floor   [--dir <tracegate-ui clone>] [--port p]
                                       the fleet as a 3D floor in the browser (Tracegate UI, a
                                       separate program: --dir, $TRACEGATE_FLOOR_DIR or on PATH)

--lane may be omitted when the config has exactly one lane.`;

function parse(argv) {
  const o = {}; const rest = [];
  const dd = argv.indexOf('--');
  const a = dd < 0 ? argv : argv.slice(0, dd);
  if (dd >= 0) rest.push(...argv.slice(dd + 1));
  for (let i = 0; i < a.length; i++) {
    if (!a[i].startsWith('--')) continue;
    const eq = a[i].indexOf('=');
    if (eq > 0) { o[a[i].slice(2, eq)] = a[i].slice(eq + 1); continue; }
    o[a[i].slice(2)] = a[i + 1]?.startsWith('--') || a[i + 1] === undefined ? true : a[++i];
  }
  return { o, rest };
}

function printQueue(s, json) {
  if (json) { delete s.ref; delete s.type; console.log(JSON.stringify(s, null, 2)); return; }
  const row = (j) => `  ${j.id.padEnd(6)} ${j.class.padEnd(8)} ${String(j.tokens).padStart(3)}${j.minTokens ? `(≥${j.minTokens})` : ''}${j.exclusive ? ' excl' : '     '}${j.memMB ? ` ${j.memMB}MB` : ''}${j.contended ? ' CONTENDED' : ''}${j.onDemand ? ' ON-DEMAND' : ''}  ${j.repo ? `[${j.repo}] ` : ''}${j.label}`;
  const lim = s.limit ?? { cpu: s.capacity };
  if (s.scope) console.log(`broker ${s.version ?? ''} (${s.scope} scope, protocol ${s.protocol ?? 1}${s.startedBy?.repo ? `, started by ${s.startedBy.repo}` : ''})`.replace('broker  (', 'broker ('));
  console.log(`capacity ${lim.cpu} of ${s.capacity} token(s)${lim.memMB !== null && lim.memMB !== undefined ? `, memory budget ${lim.memMB} MB` : ''}, in use ${s.used}${s.usedMB ? ` (${s.usedMB} MB reserved)` : ''} (broker pid ${s.pid})`);
  if (lim.why?.length && (lim.cpu < s.capacity || lim.pressure)) console.log(`  reduced: ${lim.why.join('; ')}`);
  if (s.shadowLimit) console.log(`  adaptive (shadow) would allow ${s.shadowLimit.cpu} token(s)${s.shadowLimit.memMB !== null ? `, ${s.shadowLimit.memMB} MB` : ''}: ${s.shadowLimit.why.join('; ')}`);
  console.log(`running (${s.running.length}):`); for (const j of s.running) console.log(`${row(j)}  fence ${j.fence}${j.nested ? ` in ${j.parent}` : ''}`);
  console.log(`queued (${s.queued.length}):`); for (const j of s.queued) console.log(row(j));
  if (s.reservation) console.log(`reservation: ${s.reservation.id} starts ${s.reservation.at ?? 'when a job without an estimate ends'}`);
}

function printMachine(m, json) {
  delete m.ref; delete m.type;
  if (json) { console.log(JSON.stringify(m, null, 2)); return; }
  const h = m.hw; const x = m.sample;
  console.log(`${m.host}: ${h.cores} cores${h.perfCores ? ` (${h.perfCores} performance)` : ''}, ${h.totalMB} MB, ${h.platform}/${h.arch}${h.cgroup ? `, container limits ${JSON.stringify(h.cgroup)}` : ''}`);
  if (x) console.log(`now: load ${x.load1?.toFixed?.(2) ?? '?'}, ${x.availMB ?? '?'} MB available, pressure ${x.pressure ?? 'unknown'}${Number.isFinite(x.swapMBps) ? `, swap-in ${x.swapMBps.toFixed(1)} MB/s` : ''}${Number.isFinite(x.cpuSpeedLimit) ? `, CPU limit ${x.cpuSpeedLimit}%` : ''}${x.errors?.length ? ` (unread: ${x.errors.join(', ')})` : ''}`);
  console.log(`adaptive ${m.mode}: ${m.limit.cpu} token(s)${m.limit.memMB !== null ? `, ${m.limit.memMB} MB` : ''}${m.limit.why?.length ? ` — ${m.limit.why.join('; ')}` : ''}`);
  console.log(`defaults here: ${m.policy.defaultTokenMB} MB per token, ${m.policy.headroomMB} MB kept free`);
  for (const l of m.leases) console.log(`  ${l.id}: pid ${l.pid}, ${l.currentMB ?? '?'} MB now, peak ${l.peakMB} MB, reserved ${l.reservedMB} MB`);
}

const cmd = process.argv[2];
const { o, rest } = parse(process.argv.slice(3));
try {
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') console.log(JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'package.json'), 'utf8')).version);
  else if (cmd === 'init') process.exitCode = (await import('./init.mjs')).init(o);
  else if (cmd === 'doctor') process.exitCode = (await import('./init.mjs')).doctor(o);
  else if (cmd === 'mode') { const d = modeDecision(lane(o.lane).name); console.log(effectiveMode(lane(o.lane).name)); if (o.why) console.error(d.why); }
  else if (cmd === 'select') select(o);
  else if (cmd === 'ingest') ingest(o);
  else if (cmd === 'report') report(o);
  else if (cmd === 'status') status();
  else if (cmd === 'savings') printSavings(o);
  else if (cmd === 'report-card') (await import('./evidence.mjs')).printCard(o);
  else if (cmd === 'sync') sync(o);
  else if (cmd === 'bus') { const id = process.argv[4] && !process.argv[4].startsWith('--') ? process.argv[4] : undefined; process.exitCode = (await import('./bus.mjs')).bus(process.argv[3], { ...o, _id: id }); }
  else if (cmd === 'triage') triage(o);
  else if (cmd === 'full-done') {
    // With --packet: a gate that ran the lane itself records a red full run only when
    // its red packet shows every failure passed alone on a quiet machine (red.mjs).
    if (o.packet && o.packet !== true) {
      const { fullRunCounts, readPacket } = await import('./red.mjs');
      const ln = lane(o.lane); const p = readPacket(o.packet); const H = head();
      const v = p.lane !== ln.name ? { ok: false, why: `packet ${p.id} is for lane ${p.lane}`, files: [] }
        : !(p.head === H || H.startsWith(p.head)) ? { ok: false, why: `packet ${p.id} is at ${String(p.head).slice(0, 12)}, HEAD is ${H.slice(0, 12)}`, files: [] }
          : fullRunCounts(p);
      if (v.ok) fullDone({ lane: ln.name, flaky: v.files });
      else { fullRed({ lane: ln.name, failing: v.files, why: v.why }); process.exitCode = 1; }
    } else fullDone(o);
  }
  else if (cmd === 'prune') process.exitCode = (await import('./prune.mjs')).pruneCli(o);
  else if (cmd === 'replay') replay(o);
  else if (cmd === 'red') { const id = process.argv[4] && !process.argv[4].startsWith('--') ? process.argv[4] : undefined; (await import('./red.mjs')).red(process.argv[3], { ...o, _id: id }); }
  else if (cmd === 'deps') { const id = process.argv[4] && !process.argv[4].startsWith('--') ? process.argv[4] : undefined; (await import('./deps.mjs')).deps(process.argv[3], { ...o, _id: id }); }
  else if (cmd === 'silence') process.exitCode = (await import('./silence.mjs')).silence(process.argv[3], o);
  else if (cmd === 'attest') process.exitCode = (await import('./attest.mjs')).attestCli(o);
  else if (cmd === 'verify') { const c = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : undefined; process.exitCode = (await import('./attest.mjs')).verifyCli({ ...o, commit: c }); }
  else if (cmd === 'train') process.exitCode = (await import('./train.mjs')).train(process.argv[3], o);
  else if (cmd === 'remote') process.exitCode = await (await import('./remote-cli.mjs')).remote(process.argv[3], o, process.argv.slice(3));
  else if (cmd === 'land-all') process.exitCode = (await import('./landall.mjs')).landAll(process.argv[3], o);
  else if (cmd === 'drafts') process.exitCode = (await import('./drafts/report.mjs')).draftsCli(o);
  else if (cmd === 'daemon') process.exitCode = (await import('./daemon.mjs')).daemon(process.argv[3], o);
  else if (cmd === 'conductor') (await import('./conductor.mjs')).conductor(process.argv[3], o);
  else if (cmd === 'run') process.exitCode = runLane(o, rest);
  else if (cmd === 'pr') process.exitCode = (await import('./pr.mjs')).prCli(o, process.argv.slice(3));
  else if (cmd === 'deploy') process.exitCode = await (await import('./deploy/cli.mjs')).deployCli(process.argv.slice(3), o, rest);
  else if (cmd === 'deploy-target') process.exitCode = (await import('./role/pool-cli.mjs')).deployTargetCli(process.argv[3], process.argv.slice(3), o);
  else if (cmd === 'pool') process.exitCode = (await import('./role/pool-cmd.mjs')).poolCli(process.argv[3], process.argv.slice(3), o);
  else if (cmd === 'role') { const n = process.argv[4] && !process.argv[4].startsWith('--') ? process.argv[4] : undefined; process.exitCode = await (await import('./role/index.mjs')).roleCli(process.argv[3], n, o); }
  else if (cmd === 'lease') process.exitCode = await (await import('./broker/client.mjs')).lease(o, rest);
  else if (cmd === 'observe') process.exitCode = await (await import('./broker/client.mjs')).observe(o);
  else if (cmd === 'observed') (await import('./broker/observed.mjs')).observed(o);
  else if (cmd === 'machine') printMachine(await (await import('./broker/client.mjs')).call({ op: 'machine' }), o.json);
  else if (cmd === 'queue') printQueue(await (await import('./broker/client.mjs')).call({ op: 'status' }), o.json);
  else if (cmd === 'explain') {
    const id = process.argv[3];
    if (!id || id.startsWith('--')) throw new Error('explain: give a job id, e.g. `tracegate explain j42`');
    console.log((await (await import('./broker/client.mjs')).call({ op: 'explain', id })).text);
  } else if (cmd === 'history') {
    for (const e of (await (await import('./broker/client.mjs')).call({ op: 'history', n: Number(o.n ?? 50) })).events) console.log(JSON.stringify(e));
  } else if (cmd === 'broker' && process.argv[3] === 'serve') await (await import('./broker/server.mjs')).serve();
  else if (cmd === 'broker' && ['install', 'uninstall', 'status'].includes(process.argv[3])) process.exitCode = await (await import('./broker-service.mjs')).brokerService(process.argv[3], o);
  else if (cmd === 'broker' && process.argv[3] === 'stop') {
    const s = await (await import('./broker/client.mjs')).call({ op: 'status' }, { autostart: false }).catch(() => null);
    if (!s) console.log('tracegate broker: not running');
    else { process.kill(s.pid, 'SIGTERM'); console.log(`tracegate broker: stopped pid ${s.pid}`); }
  } else if (cmd === 'broker' && process.argv[3] === 'release') {
    // An operator ends a lease its holder cannot: a holder that is alive but stuck.
    const id = process.argv[4];
    if (!id || id.startsWith('--')) throw new Error('broker release: give a job id, e.g. `tracegate broker release j42 --force`');
    if (o.force !== true) { console.error(`tracegate broker release: this takes ${id} away from a holder that may still be working; pass --force to do it (see \`tracegate queue\`)`); process.exit(2); }
    const os = await import('node:os');
    const by = { user: (() => { try { return os.userInfo().username; } catch { return process.env.USER ?? '?'; } })(), pid: process.pid, host: (() => { try { return ctx().host; } catch { return resolveHost(process.env).host; } })() };
    const r = await (await import('./broker/client.mjs')).call({ op: 'force-release', id, force: true, by }, { autostart: false });
    console.log(`tracegate broker: released ${r.id ?? id} (holder pid ${r.holderPid ?? '?'}), asked by ${by.user}`);
  } else if (cmd === 'fleet') { const id = process.argv[4] && !process.argv[4].startsWith('--') ? process.argv[4] : undefined; process.exitCode = await (await import('./fleet.mjs')).fleet(process.argv[3], o, id); }
  else if (cmd === 'floor') process.exitCode = await (await import('./fleet.mjs')).floorCli(o);
  else if (cmd === 'mcp') await (await import('./mcp.mjs')).mcp(o);
  else { console.error(USAGE); process.exit(cmd === undefined || cmd === 'help' || cmd === '--help' ? 0 : 2); }
} catch (e) {
  console.error(`tracegate ${cmd}: ${e.message}`);
  process.exit(e.exitCode ?? 2); // 76: the broker on the socket cannot serve this client
}
