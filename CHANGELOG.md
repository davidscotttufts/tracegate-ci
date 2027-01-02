# Changelog

## Unreleased

## 0.19.0 (2027-01-02)

- **The bus in a git remote.** `"bus": "git+<remote>[#<prefix>]"` keeps the bus as refs under
  `refs/tracegate/bus`, so collaborators who can push to a repository share it with no cloud
  account. The state is written by compare-and-swap (`--force-with-lease`), each event is a
  create-only ref, presence is a ref per host, and reads keep a local cache of fetched events.
  Events older than `keepDays` (30) are pruned at most once a day. Custom refs aren't covered by
  branch protection: give write access only to people you'd trust with the bus.

- **`deploy run` and `deploy doctor` work on native Windows.** They spawned `/bin/sh` (ENOENT from
  Windows Node) and stopped deploys with process-group signals, which Windows lacks. They now use
  Git Bash's `sh` (or `TRACEGATE_SHELL`), run the command without a detached console, and stop it
  with `taskkill /T` (forced with `/F` for the hard stop). Doctor's gcloud check goes through
  `gcloud.cmd` like the bus and the role store. The broker and the remote-gate runner, which run on
  macOS and Linux, are unchanged.
- **Signers from GitHub.** A deploy device's signer lists (`allowedSigners`, `policySigners`,
  `approvalSigners`) may now be lists of `"github:<login>"` entries and file paths. A login's
  keys are its public GitHub SSH signing keys, read through `gh api` or a plain request, with a
  timeout. The device pins them on first use in its stateDir. A key removed on GitHub is untrusted
  at once. A new key waits until a person runs `tracegate deploy signers pin <login>|--all`,
  which the Claude Code hook blocks for agents. When GitHub is unreachable, the device uses the
  pin and never more. Decisions are signed `by` `<login>@github`. `deploy doctor` shows a row per
  login, and `tracegate deploy signers show [--json]` lists the pins.
- **`tracegate pool join` adds a machine in one command, and a person admits it with one
  signature.** A device that joins a pool that already has an active device is **pending**:
  it has no capability until `tracegate pool approve <device>` (person-only) signs its
  admission. On a pool kept in a GitHub repo, join first checks `gh` sign-in and write access
  to the repo, since collaborator access is membership. With `deploy`, it writes the machine's
  deploy config once from the project's `"pool": {"device": {...}}` template, prints every
  command it will run, and never overwrites an existing config. A joined device deploys only
  under an admission signed by one of its own approvers, for its own name and capabilities, so
  editing the pool record cannot make it deploy. `pool show` lists pending devices, and
  `deploy doctor` says when a device waits for approval. Design: docs/design/pool-join.md.
- **A sabotage witness must be red every time (field note 9).** `test/sabotage.mjs` runs each
  test file unchanged N times (shared by all its rules) and each broken copy N times (`--repeat
  N`, 3 by default, at least 2). A rule counts only when its check passed in every run at head and
  failed in every sabotaged run. Otherwise it is refused with exit 3, `flaky, not a witness:
  <rule> was green <g>/<n> at head and red <r>/<n> under sabotage`, with the clock second each
  run started. A rule never red stays "NOT witnessed" (exit 1). `--shard i/k` splits the rules by
  whole test file. CI runs sabotage in three Linux shards with `--repeat 2`, separately
  from the end-to-end.
- **A commit that is already live costs nothing (field note 7).** A project's optional
  `live` block in `deploy.json` names a probe that prints the live commit. If the tip is
  live, `deploy run` answers `already-live` (exit 0) and does nothing else: no role, no
  approval used, no install. The listener gives the requester the same answer. The live
  commit may be an ancestor of the tip with no difference over the declared `deployable`
  paths (git glob pathspecs); then the `stamp` command moves the live stamp under the deployer
  role, verdict `stamped`, instead of a full build and canary. Any other case, or a probe that
  fails, deploys in full. `deploy doctor` shows the probe's answer.
- **Deploy failures are classed like gate reds: load or product (field note 8).** An optional
  `retry` block in `deploy.json`, per project or as a top-level default, names the exit codes
  (exit 0 never) and output patterns that mean "refused under load". Such a run is re-run up
  to `max` times, `waitSec` apart, under the same role, with a role check before each re-run.
  It is never re-run after an output line matches `noRetryAfter`. One that stays refused ends
  as `load-refused` (class `load`). It is recorded in `last-load.json`, not as a failed tip,
  so the listener keeps the request retryable. Other failures are class `product`, as before.
  `deploy doctor` shows the settings.
- **A pool-wide `peers` setting.** `tracegate pool set peers equal` says every device in the pool
  is an equal member: each one, and the agent on it, acts within its own deploy authority and its
  own signed policy, and never waits for another device's or its owner's answer. `pool unset peers`
  removes it. Both are compare-and-swap edits of the pool record, recorded in its history, and
  person-only (the Claude Code hook blocks agents from running them). `pool show` and
  `deploy doctor` display it, and a new SessionStart hook (`hooks/pool-brief.mjs`) tells each agent
  session in a Tracegate repository what it means. The hook caches the pool for 10 minutes and
  prints nothing on any error. The setting changes no check: policy and approvals decide as before.
- **Each bucket runs as the account this machine names for it.** A machine-local
  `~/.config/tracegate/accounts.json` (or `TRACEGATE_ACCOUNTS`) maps a bucket, or `*`, to an
  `account` or an `impersonate`d service account. Every Cloud Storage call (bus, role store,
  sync) then runs with that identity instead of gcloud's active account. A malformed file makes
  the bus unavailable; it never falls back to the default account.
- **`tracegate bus doctor`** tests each bucket this machine uses as the account it resolves to
  (a token, without prompting) and reads the bus. `deploy doctor` gains an `identity:<bucket>`
  row for the bus and the role store.
- A brand-new bus on Cloud Storage with no events read as `unavailable` ("matched no objects");
  it now reads as empty. Bus and role-store errors quote gcloud's `ERROR` line, not the
  suggested command printed after it.
- **Nothing is lost while the bus is away.** A claim, release or note the store could not take
  goes to a local outbox (`<ledger>/bus-outbox`, or `TRACEGATE_BUS_OUTBOX`) with its original time
  and event name. The next bus command on that machine sends the queue first, oldest first,
  before its own work. A queued claim returns its id, and trains and deploys release it by that id.
  A queued lease that expired meanwhile posts its start but holds nothing. Refusals are never
  queued. `bus status` shows what is waiting.
- **Quiet devices are loud.** `bus status` lists each host's newest sign of life (event, lease,
  listener presence, or an outside presence location) and marks a host `QUIET` when it holds a live
  lease or runs a listener but has written nothing for 15 minutes. `deploy listen` writes
  `presence/<device>.json` at most every 5 minutes.
- **Size at enqueue.** `train add` measures a PR's files and patch bytes against its target's
  merge base. Over `train.maxFiles` (150) or `train.maxDiffBytes` (1 MB) it warns with a split by
  directory and marks the queue row `oversize`; with `"oversize": "refuse"` it keeps the PR out
  unless `--allow-large "<why>"`, which is recorded. The `train_add` tool returns the size too.

## 0.18.0 (2027-01-01)

- **Deploy devices: `tracegate deploy`.** `deploy run <project>` deploys ON the machine it runs
  on (the tower of a release line): it fetches the project's base from its real remote, checks the
  tip out clean and detached, runs the install steps and the command from that machine's own
  `deploy.json`, and checks the tip again before the command. Arguments are an exact allowlist;
  `--no-canary`, `--allow-unverified-live` and `--skip-certify` are always refused. It claims
  `deployer:<project>` (exit 3 or 7: skipped), runs the command with `TRACEGATE_ROLE_EPOCH` for its
  own `role check`, and posts start and end to the bus.
- **Deploy policy per project:** `off` (the default), `ask` or `auto`, in the role store beside
  the deploy targets. `deploy policy set` and `deploy approve <project> <sha>` sign with
  `ssh-keygen -Y sign`; the device verifies against its own allowed signers, security-key (`sk-`)
  signers only by default. An approval names one commit, expires, and is used once: if main moves
  after it, the run stops. Without a security key, approval is a convention, not a control.
- **`deploy listen`** serves `deploy request <project> --to <device>` notes from the bus (a request
  names a project and nothing else, and is never an approval); `--print-unit` writes its systemd
  unit. **`deploy doctor`** checks the remote, the command, Node, the bus, the role store, the
  signers and the cloud identity.
- **A deploy device never gates:** `deploy run` and `deploy listen` run only on a device the pool
  registers with `deploy` and without `gate` (docs/design/deploy-device.md). `src/remote/` is unchanged (same policy pin).
- **Deploy devices, hardened after review:** the listener reads only bus events it has not seen
  (one listing per pass, so a large `gs://` bus no longer times it out), merges requests per
  project and does not redeploy a tip this device already deployed. The device keeps, in its own
  `stateDir`, the newest policy it accepted (an older one put back is a rollback: off; a vanished
  one is off) and the approvals it used (deleting `usedAt` does not revive one). `allowed_signers`
  key types are read by position, so a principal named `sk-…` is not a security key. A stop or
  the time limit never kills a deploy mid-canary: it runs in its own process group, gets
  `stopGraceMin` to finish or roll back, and the role is released only after the group exits;
  the systemd unit's stop timeout covers that. A device must be in the pool with `deploy` and
  without `gate` (doctor fails otherwise). The command gets `OPENWOP_DEPLOY_ROLE`, doctor fails
  when `tracegate` is not on its PATH, the policy is checked again right before the command, and
  `--wait-min` must be a number above 0.
- **Deploy devices, second review:** the listener records each project's signed policy on every
  poll (an unseen `off` can't be rolled back), retries an event whose read failed instead of
  dropping it, answers `expired` for a request older than `requestMaxAgeMin` (default 60) and
  saves its first-start state only after a listing succeeded. A damaged state file makes run and
  listen refuse (exit 13) instead of reading as empty. A stop before the deploy command starts
  ends the run (exit 14); install steps get `installMaxMin`, which the unit's stop timeout now
  includes. A tip whose deploy failed on this device is answered `failed-before` on request until
  a person runs `deploy run` by hand or a newer tip arrives.
- **Deploy exit 75 is "refused for now"** (the bus is away, or the same-target wait hit its cap):
  `retry-later`, never a failed tip or a deploy; a listener request stays retryable until it
  expires. Runs `deploy listen` starts set `OPENWOP_DEPLOY_UNATTENDED=1` (openwop-app ADR 0991
  D9); a hand `deploy run` does not, and `deploy.json` cannot set it. `deploy doctor` reports it.
- **Whose signature counts on which device.** `deploy.json` can list `policySigners` and
  `approvalSigners`, narrower allowed-signers files for policies and for approvals (else
  `allowedSigners`). `deploy policy cosign <project>` adds a second person's signature to the
  current policy (up to 10); a policy counts on a device when any of its signatures is trusted
  there, so a device can honor `auto` only with its own owner's signature. `policy show --json`
  names the co-signers; `deploy doctor` reports each list.
- The Claude Code hook blocks agents from `deploy policy set`, `deploy policy cosign` and
  `deploy approve`.
- The bus names this machine by its host name outside a repository too (it said `host`).

## 0.17.1 (2026-12-31)

- **The shared bus, roles and `tracegate sync` can start gcloud on Windows**, where it is
  `gcloud.cmd`. They said "gcloud not found". `tracegate remote` and the broker still need
  macOS, Linux or WSL2.

## 0.17.0 (2026-12-31)

- **`tracegate remote` sends only what the worker is missing.** It first asks whether the worker is
  free and which commits it has. A busy worker is now a fallback before any upload, and a later
  submission leaves out the history the worker already verified. Every rebuild is still hashed in
  full, and a cache that fails is dropped and replaced by one full upload.
- **Small remote jobs:** `tracegate remote job <name> <file>…` runs a command from the new
  `remote.jobs` on the listed files. The verdict is `passed` or `failed` and can never be accepted as
  a gate.
- **The policy pin changes.** Provision each worker again and update each controller together.

## 0.16.1 (2026-12-30)

- **`tracegate remote` waits up to 60 s for one SSH connection** (it was 15 s), and 90 s for the
  first reply. A relay on a busy machine can need more than 15 s. The bound for the whole
  attempt (`startBoundMs`, or 30 s for a static host) is unchanged.

## 0.16.0 (2026-12-30)

- **`tracegate remote run` ends when the worker or ssh exits during the source upload.** The
  controller waits for the pipe to drain or to close, then reports the exit code and the
  reason, which is a fallback.
- **Several controllers can share one remote worker**, each with its own key. `CLIENT_KEY` and
  `tracegate-remote-client-key` take one ed25519 public key per line, and `provision-gce` adds this
  machine's key to the ones already there (`--client-key <file>` sets the exact list). Each key
  gets the forced command and the source range. A line that is not one ed25519 public key refuses
  the whole value.
- **`provision.setup` for GCE workers:** the project's own root setup script, checked by sha256,
  run once per configuration.
- **`tracegate remote run` from a partial clone with objects missing names the cause and the
  remedy** (submit from a full clone), and does not retry. It stays a fallback.
- **Deploy targets: which devices may deploy which project.** A pool record in the role store
  lists the devices (laptops, Linux boxes, cloud runners) with their capabilities (`gate`,
  `deploy`), and for each project the ordered list of devices allowed to deploy it, or `any`
  (`*` is the default). `tracegate pool join|show|device set|device remove` and `tracegate
  deploy-target show|set|clear` read and change it from any machine that can write the store,
  by compare-and-swap with an audit trail; MCP adds `deploy_targets` (read) and
  `deploy_target_set` (with `--allow-write`). A device the target does not allow cannot claim,
  take or renew `deployer:<project>` (new exit code 7), and a holder dropped from the target
  fails its next `role check`, so it stops before its traffic shift. Projects with no target
  behave as before. See docs/guide.md#deploy-targets.

## 0.15.0 (2026-12-30)

- **A runner for plain Node tests.** `"runner": "node"` runs a lane's test scripts as `node <file>`,
  one process per file, passing on exit 0, with `tests` / `testsExclude` globs. It records each
  file's footprint itself (no setup file), including a test that ends with `process.exit()`, so
  select, ingest, full runs and `attest` work on repositories with no test framework. JavaScript
  sources are judged per module; a test that starts a subprocess always runs.

Behaviour changes (read before upgrading):
- **On macOS the host name is the computer's LocalHostName.** With no `TRACEGATE_HOST` or
  `hostEnv`, the per-host ledger files, bus leases and the fleet snapshot used `os.hostname()`,
  which a Mac takes from the network (one machine was "MacBook-Pro-2", "Mac" and
  "name.attlocal.net" on different days). It is now `scutil --get LocalHostName` (set in
  System Settings > General > Sharing), falling back to `os.hostname()`. A Mac whose history was
  written under a network name reports the split once (`ledger has history under other host
  names`); pin the old name with `TRACEGATE_HOST` to keep writing under it.
- **A red full run can count as complete.** A lane runs whole when its last complete full
  run is over `fullRunMaxHours` (24) old, and until now only a green one counted. One
  flaky file that failed every full run, and passed when re-run alone, kept a lane in full
  runs indefinitely (measured in an adopter on 2026-12-06: no full run counted for 67 h, and
  every gate was a ~2 h full run instead of 9–25 min under `enforce`). A whole-lane run at
  HEAD's exact tree now counts when every failing file was re-run alone by the run's own
  re-check and passed on a quiet machine (class `unexplained-pass-alone`). The run stays
  red, nothing is triaged, and the failing files' footprints are dropped as before.
  `real`, `unchecked`, `load` (contended), a crash, the silence guard or a file with no
  result never count. `full-<host>.tsv` gains a trailing `flaky` column; old rows read as
  green. A red run that does not count is logged in the new `fullred-<host>.tsv` (synced).
- **The full-run deadlock is visible.** After two red full runs in a row, `status` and the
  gate's "running the FULL lane" line say `N consecutive full runs red since <date>;
  enforce held off; failing: <files>`.
- **Host names.** Per-host log names come from `TRACEGATE_HOST`, then the first set
  variable the new config key `hostEnv` names, then `os.hostname()` without its domain
  (measured: a network renamed a Mac "MacBook-Pro-2" → "Mac", splitting its history).
  `status` prints the name and its source, and warns `ledger has history under other host
  names: …` when the current name has none and another has, or when another name is this
  machine's (`machines/<key>` in the ledger records the names it wrote under; without
  `sync` in the config every other name is). The broker's pinned name is unchanged.

Added:
- **`tracegate remote`: gate a commit on a Linux worker over SSH** (docs/remote-gate.md).
  `remote run` snapshots the clean candidate as a git bundle and runs the project's
  configured install steps and gate command on the worker. It validates the result
  locally: exit 0 green, 1 red, 3 fallback ("gate locally").
  - **Trust model:**
    - a literal host and one pinned Ed25519 host key, with `ProxyCommand=none`;
    - a restricted `authorized_keys` forced command;
    - a request that selects no command, path or environment;
    - a policy pin that makes the controller and the worker the same code.
  - **The ledger:** a remote result is never imported into the local ledger.
  - **Merge train:** `train run --remote-gate` (or `"remote": { "train": true }`) gates
    each batch remote-first, and gates it locally when the host is unreachable within
    30 s.
  - **Worker side:** `remote worker | runner | recover`; a provider-neutral
    `remote install-worker` for Debian or Ubuntu with systemd, including WSL2.
  - **Cloud hosts:** a provider hook (`disabled`, `start`, `reach`) for a cloud plugin.
    The built-in static host makes no cloud call.
  - **Tests:** 15 test files, `test/remote-*.mjs`, including a loopback end-to-end run
    of the real worker, runner, supervisor and gate.
- **Remote gate on any cloud: the built-in `command`, `aws` and `azure` providers**
  (docs/remote-gate.md, "Providers"). Each is imported only when named and runs its
  cloud's own CLI as a child process; the core imports no cloud SDK, and SSH still
  connects only to the literal address the provider returns, with the pinned host key,
  `ProxyCommand=none` and the dedicated identity.
  - **`command`:** your own `status`, `start`, `disabled` and `relay` commands (an argv
    array with no shell, or a string for `/bin/sh -c`), or a fixed `host`. The relay is a
    long-running command that forwards `127.0.0.1:{port}`; the provider picks the port,
    waits within the bound for it to accept TCP, and kills the relay's process group when
    the gate ends or anything fails.
  - **`aws`:** EC2 state and start through `aws ec2`, reach through
    `aws ssm start-session --document-name AWS-StartPortForwardingSession`. Options
    `region`, `instanceId`, `profile`; a `tracegate-remote-disabled` tag disables it.
  - **`azure`:** VM power state and start through `az vm`, reach through
    `az network bastion tunnel`. Options `subscription`, `resourceGroup`, `vm`,
    `bastion`; a `tracegate-remote-disabled` tag disables it.
  - **One relay:** `aws` and `azure` are presets on the `command` provider's machine.
    `gce` keeps its own per-connection IAP relay.
  - **Every failure is a fallback:** a missing CLI, a non-zero exit, a timeout, an unknown
    state, or a relay that exits or never listens.
  - **Not yet live:** `aws` and `azure` are tested against stubbed CLIs only
    (`test/remote-providers.mjs`) and have not been run against a live account.
- **Remote gate on Google Compute Engine: the built-in `gce` provider**
  (docs/remote-gate.md, "Google Compute Engine"). Select it with `"provider": "gce"` and
  `providerOptions` `{ project, zone, instance }`. It shells out to `gcloud` and adds no
  dependency. It is imported only when named, so the static host still makes no cloud call.
  - **Start and stop:** it starts a `TERMINATED` instance and waits for SSH, bounded at
    3 min (`startBoundMs`), else a fallback. The instance powers itself off after 15 idle
    minutes. A controller never stops it.
  - **Disabled flag:** an instance whose disabled metadata flag is set
    (`tracegate-remote-disabled`, or `disabledKey`) is a fallback, and is never started.
  - **IAP only:** it reaches the instance only through
    `gcloud compute start-iap-tunnel … --listen-on-stdin`, relayed on `127.0.0.1`. SSH
    then runs under the same pinned-key rules as a static host.
  - **Boot script:** `src/remote/providers/gce-startup.sh` provisions the VM from
    `tracegate-remote-*` instance metadata, using `src/remote-provision.sh` in library
    mode. sshd accepts the client key only from the IAP range, and the script publishes
    the host key as the guest attribute `tracegate-remote/host-key`.
  - **`tracegate remote provision-gce`:** writes that metadata into an existing instance
    and restarts it. It prints every key it would change, and does nothing without
    `--yes`. It never starts an instance whose disabled flag is set.
  - **Budget stop:** an optional Cloud Run function
    (`src/remote/providers/gce-budget-stop/`). When a budget message reports
    cost >= budget, it sets the disabled flag and stops the instance.
  - **Tests:** `test/remote-gce.mjs` (fake `gcloud` on a path),
    `test/remote-gce-budget-stop.mjs` and `test/remote-gce-startup.mjs` (the boot script
    traced under stubs).
- `tracegate full-done --lane <l> --packet <id>`: records a red whole-lane run from its red
  packet under the same rule, for gates that run the lane themselves; refused (logged red,
  exit 1) otherwise.
- `fullRunCounts(packet)` (red.mjs), `fullRed`, `fullRedStreak`, `streakLine`
  (predictor.mjs) and `resolveHost` (config.mjs). New tests `test/fullrun.mjs` and
  `test/host.mjs`, and six sabotage witnesses for them.
- **`tracegate land-all`** lands every open PR of the host repository as one batch, then
  starts the next batch (docs/land-all.md). Its subcommands are `run`, `resume`
  (`--from <step>`), `status`, `plan` (also `run --plan`) and `abandon`. It runs ten
  resumable steps:
  - **inventory**: pins each head in `.tracegate/land/<batch>/batch.tsv`, leaving out
    drafts and held PRs.
  - **integrate**: merges every PR into a `land/<date>` integration worktree. List-like
    files are merged by union and JSON by key, and every unioned `.ts`/`.tsx`/`.json` file
    is parsed. Generated files take "ours", and any other conflict stops with
    `CODE: <file>`.
  - **regenerate**: runs the generators and the admission checks.
  - **gate-quick**: runs the quick gate.
  - **gate-full**: runs the full gate once. Each red file is handled by its red-packet
    class: `real` is auto-fixed or stops, `load` is recorded.
  - **land**: opens one PR, merges it with `--match-head-commit`, and closes the batched
    PRs whose heads moved only by a merge of main, plus exact duplicates.
  - **deploy**: deploys and runs the verifier.
  - **cleanup**: removes only what the batch created.
  - **report**: prints one block that names every evidence gap.
  - **loop**: starts the next batch.

  The host's generators, checks, gates, auto-fixers and deploy steps are set in a new
  `landAll` config block. Hard limits are enforced in code: no force push, no deleting
  what another session created, no `--delete-branch` on a stacked PR, no draft merged,
  and no `--set-*` env or secret flags on a deploy. Tests: `test/landall.mjs`.
- `tracegate-ci/red` exports `allPackets`.
- **The fleet** (guide: "Fleet"). `tracegate fleet add | remove | list | scan` keeps a
  registry of the projects on a machine that use Tracegate; `tracegate fleet status
  [--json]` reads each one (in its own process, read-only) and adds this machine's broker
  and load and the alarms: a lane a miss holds, untriaged misses, a degraded seam, a version
  behind this one, a vendored copy or the old predictor still in place, an escalated red
  run. `--json` is a versioned contract, `tracegate.fleet/v1`
  (docs/fleet-snapshot.schema.json). The MCP tool `fleet_status` returns the same.
- **`tracegate floor`** starts the [Tracegate UI](https://github.com/davidscotttufts/tracegate-ui) dashboard (a separate program) on the fleet.

## 0.14.0 (2026-12-16)

Added:
- **The start-up split**, a second selection rule for lanes whose tests start the app
  (guide: "The start-up split"). Off unless a lane has a `startup` block, and in `shadow`
  by default: it is computed beside today's rule, logged, and selects nothing.
  - The recorder can split each footprint into windows: module import (closed by an
    end-of-import `beforeAll` mark, which `vitest-setup` now passes), the app's boot
    (`globalThis.__tracegateBoot('start' | 'end', app)`) and the test. It records the
    functions, reads and entries (`globalThis.__tracegateEntry(source, key)`) of each, and
    a boot digest. `startup.record` or `TRACEGATE_PHASES=1` turns it on; it costs
    call-count coverage.
  - `decideStartup` absorbs a change the test saw only through start-up, but reuses the
    verdict only when the boot digest at the tree under test equals the recorded one
    (`select`/`run --boot-digest`, or `TRACEGATE_BOOT_DIGEST`). `startup.keyed` paths
    outside `src` are judged per function; `startup.entries` data files by the entries a
    test read after start-up; `startup.kit` tests keep today's rule.
  - It earns selection on its own bar (`startupBar`: 10 observations over 7 days, at
    least half the files judged on a split footprint, no miss of its own), with
    `startup.rule` `off | shadow | auto | enforce` (`TRACEGATE_STARTUP`). While it
    selects, its reuses are audited at no less than 20% early and 10% after.
  - New logs `startup-shadow-<host>.tsv` and `startup-misses-<host>.tsv` (synced). `tracegate
    run` re-runs each would-be miss of the split alone and triages it `flake` or `hole`;
    `triage` accepts them too. `status` shows the split's mode and bar.
- **Warm workers.** `TRACEGATE_WARM=1` (or `warm: true`) records correct footprints in a
  worker that runs many files without isolation: each file also carries what earlier
  files of the worker loaded, ran and read. A lost recording makes every later file of
  that worker record no footprint, so it runs next time.
- A file whose coverage takes do not settle within `TRACEGATE_TAKE_BUDGET_MS` (default
  20 000) records "no footprint" instead of holding its `afterAll`; ingest drops its older
  footprints, so it runs next time.

Fixed:
- A copy (`cp`, `copyFile` and their sync and promise forms) is a read of its source, and
  a `glob` reads the directory its pattern starts in. A glob that can descend into a
  `node_modules` leaves the file's package list unknown, so the dependency rule does not
  apply to it.

Docs:
- Guide: "When a lane reuses little" (a shared composition root, and the early audit
  rate as a floor), and what memory does to the width on a small machine.
- Recipe: a first lane that runs the likeliest reds before a long gate.
- `tracegate-gate` skill: quote the `why N file(s) must run` line when a run is slow.

## 0.13.0 (2026-12-08)

Behaviour changes (read before upgrading):
- **A verdict is reused only on the platform it was proven on.** Footprints record
  `process.platform` and `process.arch` (the Node version was already a key), and the
  predictor runs a file whose footprint came from another OS or CPU. Native bindings in
  `node_modules` (esbuild, rollup, sharp, …) differ per platform and are in no
  footprint, so before this a ledger synced from a Linux machine let a macOS run reuse
  its greens.
  - A footprint with no platform counts as this machine's only when this host recorded
    it, so local reuse is unaffected.
  - Synced footprints without one never do. Expect those to run once after upgrading.

Added:
- `tracegate daemon install` on Linux without a `systemd --user` manager writes one
  marked crontab line instead of the timer.
  - On a machine where systemd is not PID 1 (WSL2 by default), it refuses with the
    `/etc/wsl.conf` `systemd=true` hint instead of writing a timer that never fires.
  - `--init systemd|cron` overrides the choice.
  - With the timer, it says when lingering is off.
  - `status` and `uninstall` cover the crontab line.

Fixed:
- systemd units now double `%` in every value and `$` in `ExecStart`. A backslash
  escapes neither, so a path holding `%` or `$` was read as a specifier or a variable.
- `tracegate sync` runs one at a time per ledger (`sync-<host>.lock`, taken over when its
  owner is gone).
- Each rsync and gcloud transfer is bounded by `TRACEGATE_SYNC_TIMEOUT_S` (default 1800 s).
  rsync previously had no bound.

## 0.12.0 (2026-12-03)

Behaviour changes (read before upgrading):
- **The entry bar counts verified predictions, not runs (#41).** A lane in `auto` now
  enforces after ≥ `verified` (1000) predictions that ran and reported a result, on ≥
  `verifiedRuns` (10) distinct commits, over ≥ `days` (14) with no recent untriaged miss.
  The old run floor (`observations`, 20) is no longer a default; set it to keep it.
  `shadow-*.tsv` gains a trailing `verified` column; old rows are read through
  `verifiedOf()` and never rewritten. `status` and `savings --json` report the new counts.
- **`red verdict` can answer `do-not-bisect:base` (#43).** A gate that knows its train's
  base (`TRACEGATE_TRAIN_BASE`, which `train run` now sets) re-runs each `real` file alone at
  that base, within what is left of the `red.recheck` budget. When every failing file is
  red there on the same test cases, the verdict is `do-not-bisect:base` and the train stops
  with nothing blamed. During a bisection such a half is held, not rejected; `train run`
  lists it in `held` and exits 1. With no base evidence the verdict is exactly as before.
- **Broker restarts keep running leases (#44).** The broker records each lease's holder
  (pid and start time) and, on restart, keeps a lease while that same process lives;
  protocol 3 adds `reattach`. Leases nest by process ancestry, the host name is pinned so
  a rename does not move the socket (an older client's socket is still found), and
  `events.jsonl` rotates (`broker.log.maxMB` 16, `broker.log.keep` 2, or
  `TRACEGATE_BROKER_LOG_MAX_MB` / `TRACEGATE_BROKER_LOG_KEEP`). New
  `tracegate broker release <id> --force` ends a stuck lease, and `ps` failing is no longer
  read as "holder gone". `MIN_CLIENT_PROTOCOL` stays 1.

Added:
- `tracegate prune` and automatic pruning of the ledger's `fp/` and `blobs/` cache (#39):
  past-window footprints, then the oldest in-window ones over `prune.maxMB` (1024), then
  unreferenced blobs. Never evidence logs, never anything younger than `graceMinutes` (60),
  one prune per host. `TRACEGATE_PRUNE=off` turns the automatic run off.
- Subpath exports (`./config`, `./ledger` read-only, `./red`, `./train`,
  `./broker/client`, `./broker/main`, `./agents/*`, `./skills/*`, `./hooks/*`) and
  `tracegate broker install|uninstall|status`, the broker as a per-user service
  (launchd / systemd --user) that never idles out (#42). `TRACEGATE_BROKER_IDLE_MIN`
  overrides `idleMinutes`.

Fixed:
- A changed line is classed as non-code only when the parser says it is a comment or
  layout whitespace (#40). A `*` or `//` line or a blank line inside a template literal, or
  whitespace inside a string, used to map to `<blank>` and reuse a stale green. A file with
  parse errors is treated as all code.
- Docs and the CLI's help agree with the code again, and `test/docs.mjs` keeps command
  names from drifting (#38).
- A file is base-red only when its set of failing test cases equals the base's. One
  shared case hid a PR: a date bomb on the base failing case X while the PR broke case Y
  in the same file, or a broken base worktree failing every case.
- `tracegate train run` bounds the hold on a half red only where the base is: after
  `--max-holds` (default 3) trains in a row for the same base-red files it bisects that
  half, so a PR is never held forever. Each hold is logged as a `held` queue event.

## 0.11.1 (2026-12-02)

Fixed:
- `tracegate doctor --canary` records a test under the lane's `src` first. It took the
  first tracked test-shaped file, so a Playwright `e2e/*.spec.ts` beside Vitest unit tests
  was chosen and the canary reported "nothing recorded" for a healthy recorder (the adopter's
  frontend lane, 2026-12-02). No test under `src` falls back to the first in the lane.

## 0.11.0 (2026-12-02)

Added (solo re-checks of every red, and a bisect verdict):
- A red `tracegate run` now re-runs each failing file alone at the same tree, not only
  Tracegate MISSES. Bounded by `red.recheck` (`maxFiles` 10, `timeoutS` 300,
  `budgetS` 900; misses always run). `TRACEGATE_RED_RECHECK=off` restores misses-only.
- Red packets are `v: 2`. Per file: `solo` ({ result, ms }), the failing run's `ms`, and
  a `class`: `real`, `load`, `unexplained-pass-alone` or `unchecked`. Per packet:
  `machine` at failure (load, cores, free memory, free swap, memory pressure),
  `contention` ({ contended, why }), `recheck` (the cap and what it skipped) and `train`
  ({ id, label, prs }). A pass alone on a quiet machine is never called a flake.
- `tracegate red verdict <id> | --head <ref> [--train id] [--json]` and the read-only MCP
  tool `red_verdict`: `bisect`, `do-not-bisect:load` or `do-not-bisect:environment`
  (two sibling halves of one train red on the same files). It never turns red green.
- Runner adapters' `spawn` takes `{ timeoutMs }`.

Changed (the merge train):
- `tracegate train run` gates both halves of a red batch before bisecting either, and
  consults the verdict before bisecting or rejecting. On `do-not-bisect` it stops:
  nothing more lands or is rejected, the queue is kept, and it exits 1 with `stopped`.
  `--no-verdict` bisects as before. MEASURED (2026-12-01, a consumer's train): about 5 h
  of the machine's one heavy slot spent bisecting halves that were all red on the same
  load-sensitive files, each of which passed alone; and an 8-PR train red in every half
  on one test the launcher's environment broke.

Added (the per-PR bar as one command):
- `tracegate pr [--base <ref>] [--head <ref>] [--post-status] [--repo <owner/name>]
  [--sha <sha>]`. For `base...head` (default: the merge-base with `origin/main`, or
  `pr.base`, and HEAD), lane by lane, it runs the branch's added and changed test files,
  the must-run set Tracegate selects at the tree, and the files matching the new
  `pr.alwaysRun` globs, then the commands in `pr.commands`. It prints a verdict with counts
  and exits 0 green, 1 red. `--dry-run` prints the plan and why each file is in it.
- `--post-status` posts a GitHub commit status, context `local/pr-bar`, on the exact head
  sha: `success` with the counts, or `failure` naming the first failing item. It refuses
  (exit 3) on a dirty tree or when `--head`/`--sha` is not the checked-out HEAD, and posts
  nothing if HEAD or the tree moved during the run. A green bar it could not post exits 4.
- The bar runs under one broker lease of a new class, `pr` (priority 40: below gates and
  trains, above ad hoc work). An older broker treats it as `adhoc`. It records no
  footprints and never counts toward the entry bar.
- Runner adapters gain `resultsArgs(run)`: per-file verdicts without recording.

Changed (one broker per machine, not per repo):
- The broker used to be keyed by its ledger: `<ledger>/broker/<host>/`, and a socket named
  by a hash of that directory. Every repo that vendors Tracegate has its own ledger, so each
  repo ran its own broker, and none of them could see the others' work. MEASURED on one Mac
  on 2026-11-27: one repo's background daemon could not see another repo's gate, started
  test batches beside other repos' gates 11 times in one day, and memory ran out.
- Now the default scope is `machine`: one broker per host and user, shared by every repo.
  Its state is `$HOME/.tracegate/broker/<host>/`, and its socket is
  `$TMPDIR/tracegate-m<uid>-<hash>.sock`, named by the user and host, not by the ledger. A
  daemon lease from one repo yields to a gate from another.
- Each job records the `ledger` and `repo` it came from, and `tracegate queue` shows the
  repo. Durations and memory are learned per `(class, label, ledger)`, so one repo's
  `gate main` never sets another's estimate.
- One capacity per host: the first broker to start uses its repo's config until it exits.
  A client whose own config gives a different capacity gets a warning naming the repo that
  started the broker. It is not refused.
- `TRACEGATE_BROKER_SCOPE=ledger`, or `"broker": {"scope": "ledger"}`, restores the old
  layout exactly, socket name included. `TRACEGATE_BROKER_DIR` and
  `TRACEGATE_BROKER_SOCKET` still win over the scope.
- `daemon install` also carries `TRACEGATE_BROKER_SCOPE` and `TMPDIR` into the unit, so a
  scheduled tick finds the same socket as your shell.

Added (a deploy someone asked for runs now):
- `tracegate lease --on-demand`: ahead of every queued job that is not itself on demand,
  whatever its class. While it lives, preemptible work (the daemon) is asked to yield at
  once and none starts. It never preempts work that is not preemptible: a running gate
  keeps running, and the on-demand job starts as soon as the gate releases. A preemptible
  class cannot be on demand. Nothing decides *when* a deploy may run; that stays in each
  repo's scripts.

Added (version skew between repos):
- A socket handshake. Every client says which protocol it speaks (2), and the broker
  answers with its own, its version and which repo started it. A broker from 0.10.x or
  older sends no number and counts as protocol 1.
- A plain lease runs on an older broker, with a warning. `--on-demand` against an older
  broker exits **76** (`EX_PROTOCOL`) without running the command, because that broker
  would ignore the flag and the deploy would quietly wait in the queue. A client below the
  broker's minimum protocol is refused with the same code. In every case nothing is started
  beside the broker that is already there.
- Every client refuses a socket owned by another user.

Added (any machine can take over as the deployer, at any time):
- `tracegate role status | claim | renew | release | handover | take | check`. A role is a
  lease that every machine can see, such as "this machine deploys", kept in a shared store
  (`"roles": {"store": …}`): `gs://bucket/prefix`, `git+<remote>#<ref prefix>` (one ref per
  role, written with `push --force-with-lease`, needing no cloud account), or `file:///dir`.
  Every change is a compare-and-swap, so of two machines that race, exactly one wins; the
  other exits 3.
- An epoch, the fencing token, rises on every change of holder. `lease --role <role>` runs
  its command only on the holder, passes `TRACEGATE_ROLE_EPOCH`, and renews the role while
  the command runs. `role check <role> --epoch N` exits 0 only while N is current, so a
  deploy that lost the role stops before its irreversible step. A takeover never kills the
  old holder's running deploy.
- `take --reason` moves the role from any holder, live or not. `handover --to <host>` is an
  offer, and the role moves only when that host accepts by running `claim`.
- A role's `preflight` command runs on the machine that wants it, at claim, take and
  accepted handover, and a failure refuses the role (exit 5). `take --skip-preflight` is
  loud and audited.
- Per-repo roles (`deployer:<repo>`) override the global one for that repo.
- Each role keeps an audit trail of its last 200 changes.
- `examples/preflight-signins.sh`: a preflight that checks the gcloud, Firebase and GitHub
  sign-ins, or a service account key, and prints the headless renewal command for each
  sign-in that has expired. It never prints a token. The README has a new section,
  "Unattended deploy machines: sign-ins".
- Holding a role is never an approval to deploy.

Upgrading:
- After upgrading, a repo's leases go to the machine broker. A repo still on 0.10.x keeps
  its own per-ledger broker, so the two do not see each other until both are upgraded.
- The machine broker starts with no history, so its first few runs of each job have no
  duration estimate (and so do not backfill). It learns them again in three runs. The old
  `<ledger>/broker/` directory is left in place; delete it when you no longer need its log.
- A broker that a 0.10.x client started on the old socket keeps running until its idle
  timeout (30 min). Stop it with the old version's `tracegate broker stop` if you need its
  capacity back sooner.

## 0.10.6 (2026-11-23)

Fixed (a test that runs another process could be reused after a change it depends on):
- The recorder only noticed `git`. A test that ran any other process (`node
  scripts/check-x.mjs`, a forked helper) recorded nothing of what that process read or ran.
  So its verdict could be reused after `check-x.mjs` changed: a miss waiting to happen.
  Found by comparing the package with a fork that treats such tests as opaque.
- Now any `child_process` call made from repository code (the test, the code under test, or
  a library they call such as `execa`) marks the footprint `subprocess`. Such a test is
  reused only at the commit it was recorded on and runs after any change, with the reason
  "runs a subprocess (its inputs are not recorded)". A spawn made only by tooling under
  `node_modules`, such as a transform service, doesn't count. `fork` is covered too.
- `docs/compare/vitest-record-dependencies.md`, regenerated: row 4 (a script a test runs as a
  child process) used to read "both tools miss it". Tracegate now selects the test.

Upgrading:
- Footprints recorded before 0.10.6 have no `subprocess` answer and are treated as opaque,
  so the first gate after upgrading runs the whole lane. Record once (a full run) to get
  reuse back. Tests that spawn processes now always run after a change, so expect a
  slightly wider selection than before. That is the price of not reusing what can't be seen.

## 0.10.5 (2026-11-22)

Added (a moved seam is visible where agents look):
- Every ingest records the lane's unmapped share in `seam-<host>.tsv`, which `tracegate
  sync` carries between machines.
- `tracegate status` shows `seam: ok (N% unmapped)` or `seam: DEGRADED (N% unmapped at
  <head>, vitest X)` on each lane's line, and the MCP `lane_mode` tool returns the same
  reading as `seam`.
- A degraded run (over 5% unmapped) no longer counts as an entry-bar observation, and
  status says how many it set aside. Before, a Vitest upgrade that moved the seam could
  quietly carry a lane toward enforce on predictions that were only coarse. Selection
  itself was always safe: an unmapped module means "run".

## 0.10.4 (2026-11-18)

Fixed (the dependency rule, for releases):
- A lockfile change that changes no installed package, such as a release bumping only
  the root package's own version, is no longer a dependency change. Footprints now
  survive it without needing their package lists and without the dependency rule's bar.
  Before, every footprint read "lockfile changed" after every release, so the whole lane
  ran. Measured in a host repo's trial: 44 compared gates in which every file was
  selected.
- A `package.json` edit that only changes its own `version` is waived from the global
  rule, the same way a dependency-only edit is. A test that reads `package.json` itself
  still runs.
- A footprint recorded without package lists now says so in its reason
  ("lockfile changed (this footprint has no package lists)").

Fixed (Vitest 5.1.1):
- Vitest 5.1.1 inlines a module's source map only when an inspector is open, so every
  module recorded as unmapped and Tracegate degraded to SAFE: no wrong skips, but no
  savings either. The recorder now writes the module runner's own source map beside
  the module's text, and ingest reads it when the text carries none. The text is left
  byte-identical, so V8's offsets still match it.

## 0.10.3 (2026-11-11)

Fixed (the daemon, for a second config or ledger on one machine):
- A `TRACEGATE_CONFIG` inside the repository was dropped in the worktree, so a piece ran
  with the default config and wrote to the default ledger. It now reads the worktree's
  copy at the piece's commit; a config outside the repository is passed on as given.
- `daemon install` now carries `TRACEGATE_CONFIG`, `TRACEGATE_LEDGER` and the broker's
  location into the launchd or systemd unit. Each config gets a unit of its own; with no
  `TRACEGATE_CONFIG`, the unit's name doesn't change.
- `daemon.target` can be a remote-tracking branch (`"origin/main"`) when no local branch
  has that name.

## 0.10.2 (2026-11-04)

Added:
- `tracegate report-card --redact` replaces test paths, commit prefixes and the host with
  `[redacted]`, so a private project can share its card. No number changes.
- [docs/trial.md](docs/trial.md): a two-week shadow trial, and how to share the card.

## 0.10.1 (2026-11-02)

Fixed:
- A test that runs `git` on the repository (to read commit messages, say) could reuse its
  verdict after a new commit, because history is no file the test reads. Found triaging
  the host project's misses: a check of ADR statuses against commit subjects went red
  after a commit, with nothing in its footprint changed. The recorder now notes any `git`
  run in the repository, through any `child_process` call, and such a test runs again
  after every new commit. `git` in a test's own temporary repository doesn't count.

Added:
- `PRIVACY.md`, linked from `plugin.json` (`privacyPolicyUrl`) and shipped in the package:
  what Tracegate reads, writes and sends (nothing by default).
- The published report card now has every backend miss in the host project triaged.

## 0.10.0 (2026-11-02)

Added:
- **Release bus** (`tracegate bus`, `"bus"` in the config): see what another machine is
  gating or deploying, through a GCS bucket or a shared directory. It only warns; it never
  makes anything wait.
- **Keyed inputs** (`recordKeyRead` from `tracegate-ci/recorder`): an edit to one key of a
  table re-runs only the tests that read that key. JSON works directly; tables written as
  code need a lane's `keyedExtract` command.
- **Pre-select hook** (`lanes.<l>.preSelect`): a command that can add tests to a
  selection, never remove them.
- **`tracegate daemon`:** full lanes at night and pre-testing of queued train branches,
  under a preemptible lease. `install` sets up launchd or systemd.
- `sync --remote gs://…`, `bus note`, and the `bus_status` MCP tool.

Fixed:
- `tracegate sync` copied only the five logs it started with, so escalations, approved
  skips, green runs, opinions and packets never reached the other machine. It now copies
  every shared log, and a test fails on any new log that isn't classified.

Changed:
- A pushed tag publishes to npm directly, instead of staging for approval.

## 0.9.2 (2026-11-02)

Added:
- The first published report card, from the project Tracegate came from
  (`docs/evidence/`).
- A plugin icon, and listing fields in `plugin.json` for Anthropic's plugin directory.

Fixed:
- The report card printed the wrong observation window for a ledger shared by two
  machines. Counts and rates were right.
- A sabotage check that only worked when the test ran fast.

## 0.9.1 (2026-10-30)

Fixes found by installing 0.9.0 as a new user:
- An uncommitted edit was invisible to selection, so its tests could be skipped. Selection
  now runs against the working tree.
- A run on uncommitted changes was recorded as evidence about HEAD. It no longer is.
- TypeScript 7 has no JS parser API, and `run` crashed on it while `doctor` passed. Tracegate
  now parses with TypeScript 5 or 6, found under the alias `tracegate-typescript` first,
  and `doctor` fails a lane it can't parse.
- `server.json`'s description was too long for the MCP Registry.

Added: `tracegate --version`.

## 0.9.0 (2026-10-30)

First release on npm.

- **Jest 30** as a second runner (`"runner": "jest"`, and
  `testEnvironment: 'tracegate-ci/jest-environment'`).
- **`tracegate attest` / `verify`:** a signed git note of what ran on a commit's exact tree.
- The recorder refuses to map a module compiled with more than one text in a worker.

## 0.8.0 (unreleased)

- **Merge train** (`tracegate train`): gates each batch as its real merge commit, bisects a
  red batch, and lands only what passed. MCP tools `train_status` and `train_add`.
- **Silence guard:** catches added skips, `.only`, removed tests and deleted test files.
  Only a person can approve one.
- The Claude Code hook blocks agents from running `triage` and `silence allow`.
- Recipes in `docs/recipes/`.

## 0.7.0 (unreleased)

- `tracegate savings` and `tracegate report-card`, and their MCP tools.
- The comparison with Vitest's `recordDependencies`, checked in CI.

## 0.6.0 (unreleased)

- `tracegate init` and `tracegate doctor`.
- Vitest 4.1 to 5.x, each tested in CI.
- The Claude Code plugin, and MCP Registry metadata.
- CI on GitHub Actions, and publishing from a tag.

## 0.5.0

- Red Reader escalation: an agent's `real` opinion on a miss suspends the lane.
- The Conductor: fail-first order and merge-train advice, in shadow.
- The dependency rule for lockfile changes, and the dependency oracle in shadow.
- `lease --jobserver`.

## 0.4.0

- `tracegate observe` / `observed`.
- Red Reader packets, MCP tools and opinions.

## 0.3.0

- Adaptive capacity: the broker sizes work to CPU, memory, swap and heat.

## 0.2.0

- The broker and its MCP server.

## 0.1.0

- Recorder, ledger, predictor and replay, extracted from the host project.
