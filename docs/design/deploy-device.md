# Design: deploy devices

Status: implemented, in `src/deploy/`. Usage is in the [guide](../guide.md#deploy-devices).

## The problem

Deploys ran from whichever laptop held the [deployer role](roles.md). Laptops run out of
memory, sleep, and have sign-ins that expire. The owner's plan moves each release line's
deploys to one always-on machine (the "tower"). That machine holds deploy credentials: a
cloud identity that can change production. So two questions need firm answers:

- **What may it run?** Only the tip of the project's base branch, with the deploy command
  installed on it, and only arguments that leave every production check on.
- **Who says it may deploy now?** A person, in a way an agent on the same Mac cannot fake.

## The boundary: a deploy device is never a gate worker

A gate runs pull-request code: tests, install scripts, build plugins. Any of it can read
the environment it runs in. A machine that holds deploy credentials and also gates PRs
hands those credentials to every PR. So:

| Rule | Enforced where |
|---|---|
| `tracegate deploy run` and `deploy listen` run only on a device the pool registers with `deploy` and without `gate`; a device missing from the pool is refused too (exit 11) | `src/deploy/run.mjs` `poolAllows`, `src/deploy/listen.mjs` |
| `deploy doctor` fails a device with `gate`, without `deploy`, or not in the pool | `src/deploy/doctor.mjs` |
| The deploy device never builds anything but the fetched tip of `<remote>/<base>` | `src/deploy/run.mjs` |
| The remote gate worker (`tracegate remote`, `src/remote/`) still never deploys | unchanged; its payload and policy pin are untouched |

Give gates and deploys separate machines. A laptop that gates and deploys with the old
`role claim` + `deploy.sh` flow keeps working; it just can't be a `tracegate deploy` device.

## What `deploy run` trusts

| Input | Comes from | Never from |
|---|---|---|
| The commit | `git fetch <remote> <base>` in the device's own checkout, then that tip | a bundle, a ref or a SHA a caller sends (`--sha` only asserts: any other tip is refused) |
| The command, install steps, environment | `deploy.json` on the device (`$TRACEGATE_DEPLOY_CONFIG`) | the project's `tracegate.config.json`, i.e. the commit being deployed |
| The arguments | an exact allowlist per project (default `--preflight-only`, `--backend-only`, `--frontend-only`) | anything else; `--no-canary`, `--allow-unverified-live` and `--skip-certify` can't even be configured |
| Which device deploys | `deployer:<project>` and the project's deploy target | the request |
| Whether it may deploy | the project's policy and, under `ask`, an approval: both signed, verified on the device | the bus, MCP, a store write without a signature |

The tip is checked twice: right after the fetch, and again after the install steps, right
before the command. If `main` moved in between, the run stops (exit 10) and says to run again.
The command runs with `TRACEGATE_ROLE_EPOCH` and `OPENWOP_DEPLOY_ROLE=deployer:<project>`
(the name openwop-app's `scripts/lib/deploy-role.sh` checks), so the deploy's own
`tracegate role check` fences its traffic shift (a takeover or a target change stops it there).
That script only warns when `tracegate` is not on its PATH, so `deploy doctor` fails then.

The policy is read and verified again after the install, right before the command: a project
turned off while the deploy prepared stops there (exit 8) and releases the role.

## Stopping a deploy

A deploy may be mid-canary when it is told to stop. Killing it there leaves a half-shifted
release, so neither a stop signal nor the time limit kills it:

- the command runs in its own process group;
- SIGTERM or SIGINT to `deploy run` (or to `deploy listen`, which systemd sends on a stop), or
  `maxMin` passing, starts a grace period of `stopGraceMin` (default 30, set it to at least
  the canary's length). The deploy may finish or roll back in that time;
- only when the grace runs out is the group stopped (SIGTERM, then SIGKILL); `deploy run`
  exits 124;
- a stop that arrives before the command starts (during the checkout or the install) ends the
  run there: the install's process group is stopped, nothing is live, exit 14. The install
  steps together get `installMaxMin` (default 30);
- the role is released only after every process in the group has exited.

`deploy listen --print-unit` writes `KillMode=mixed` (systemd signals the listener, not the
deploy's group) and a `TimeoutStopSec` of the longest `installMaxMin + maxMin + stopGraceMin`
plus 5 minutes,
so systemd's own SIGKILL never comes first.

## Policy: off, ask, auto

The policy for each project lives in the role store under `@deploy-policy`, beside the pool
(`@pool`), and changes by compare-and-swap with an audit trail.

- **off** (the default for every project with no valid entry): nothing deploys.
- **ask**: a deploy runs only for a commit a person approved with
  `tracegate deploy approve <project> <sha>`. The approval names that exact commit and an
  expiry, and the deploy it allows uses it up. If `main` moved after the approval, the run
  stops and names both commits: an approval of A never deploys B.
- **auto**: a deploy runs once role and target allow it. A request from the bus for a tip
  this device already deployed successfully is answered `unchanged` and deploys nothing.

What the device remembers lives in its own `stateDir` (never the shared store, which other
machines write):

- the newest signed policy time it accepted per project. An older signed entry put back in
  the store is a rollback and counts as off; an entry that vanishes after one was accepted
  is off too;
- each approval signature it used. `usedAt` in the store is outside the signature, so
  deleting it does not make a used approval valid again here;
- the last tip it deployed per project, and the bus events it has read;
- the last tip whose deploy command failed per project. A bus request for that tip is answered
  `failed-before` and deploys nothing, until a person runs `deploy run` by hand (which tries it
  again) or a newer tip arrives.

`deploy listen` records the signed policy of every configured project on every poll, so an
`off` that no deploy ran after is still remembered, and an older `auto` put back later is a
rollback.

A missing state file is empty. Any other problem (unreadable, not JSON, the wrong shape) makes
`deploy run` and `deploy listen` refuse (exit 13) and `deploy doctor` fail: a damaged memory
must never read as "nothing used, nothing failed, nothing seen".

## Why signatures, and what they do and don't prove

Agents run on the same Mac, as the same user, as the person. A `--human` flag, a TTY check or
a Claude Code hook can be bypassed by anything that runs as that user. A FIDO security key
can't: an `ed25519-sk` key signs only after a physical touch.

- `deploy policy set` and `deploy approve` sign a small payload with
  `ssh-keygen -Y sign` (namespaces `tracegate-deploy-policy` and `tracegate-deploy-approval`).
- The deploy device verifies it with `ssh-keygen -Y verify` against **its own**
  `allowed_signers` file (`deployers.allowedSigners` in `deploy.json`).
- By default only `sk-` keys in that file count. A policy or approval that does not verify is
  treated as absent: the project is off, or the commit unapproved.

**Without a security key, approval is a convention, not a control.** With
`"allowSoftwareKeys": true` (or an `sk-` key whose touch requirement was disabled), anything
that can read the private key can sign, and an agent running as the person can. `deploy doctor`
says so when software keys are allowed.

The Claude Code hook (`hooks/lease-guard.mjs`) also blocks agents from running
`deploy policy set` and `deploy approve`, as it does `silence allow`. That catches honest
mistakes early; the signature is the control.

## Whose signature counts on which device

Each device decides who it trusts, in its own `deploy.json`:

- `deployers.allowedSigners`: the default list for both kinds of decision.
- `deployers.policySigners`: who may set a project's mode on this device (optional).
- `deployers.approvalSigners`: whose approvals this device accepts (optional).

A device owned by someone else can keep `auto` and approvals on their machine to themselves,
while a shared tower accepts several people.

One policy entry serves every device. A second person adds their signature to it with
`tracegate deploy policy cosign <project>`. The signature is over the same payload, so it
changes nothing about the entry's mode. The entry counts on a device when its signature or any
co-signature verifies there. Setting a new mode makes a new payload and drops every
co-signature, so a co-signer's trust never carries over to a mode they did not sign. The hook
blocks agents from co-signing, as it does `policy set`.

## Signers from GitHub, and the pin

A signer list can name people by their GitHub login instead of holding their keys. Each list
(`allowedSigners`, `policySigners`, `approvalSigners`) is either an absolute path to an
allowed_signers file, as before, or a list whose entries are `"github:<login>"` or absolute
paths:

```json
"deployers": { "allowedSigners": ["github:octo-dev", "github:octo-ops"], "approvalSigners": ["github:octo-dev"] }
```

A login's keys are its GitHub **SSH signing keys** (Settings, SSH and GPG keys, added as a
*Signing Key*), read from `GET /users/<login>/ssh_signing_keys`. The device uses `gh api` when
gh is signed in (a higher rate limit), otherwise one request without a token. Each call times
out after 15 seconds. A login must follow GitHub's rules (letters, digits and single inner
hyphens, at most 39 characters), or the config is refused.

The keys become allowed_signers lines whose principal is `<login>@github`, so a decision's
`by` names the person. The rule on software keys applies as for a file: only `sk-` keys count
unless `allowSoftwareKeys` is true.

GitHub is not trusted blindly. The device **pins** what it sees, in
`<stateDir>/github-signers.json`:

- **First use.** The first successful read pins every key listed then. An offline start pins
  nothing and trusts nothing.
- **A key GitHub stops listing** is untrusted at once: revocation wins. It stays untrusted if it
  comes back, until it is pinned again.
- **A key that appears after the pin** is not trusted until a person runs
  `tracegate deploy signers pin <login>` (or `--all`). A new key on an account is exactly what
  someone holding a stolen GitHub session would add. The hook blocks agents from pinning, as it
  does `policy set`. A pin reads GitHub there and then, and refuses to pin from an old list when
  GitHub can't be reached.
- **GitHub unreachable.** The device uses the pinned keys, never more, and says so in the run's
  log and in `deploy doctor`.

A deploy reads GitHub fresh. The listener reads it at most every 10 minutes, and retries at most
once a minute while GitHub is away. `deploy doctor` shows a `github:<login>` row with the pinned
fingerprints, then warns about "N new key(s) on GitHub not pinned" and "key removed on GitHub:
no longer trusted". `tracegate deploy signers show [--json]` prints the same.

## Requests on the bus are never approvals

`tracegate deploy request <project> --to <device>` writes a bus note `deploy-request <project>`.
`tracegate deploy listen` on the device picks up notes addressed to it and runs `deploy run`.
A request carries a project name and nothing else: no commit, no arguments, no policy, no
approval. It means "look at the tip now". A note with anything more is ignored. Approvals
never travel on the bus.

The listener lists event names once per pass and reads only names it has not seen, so a
`gs://` bus with thousands of events costs one listing and a read per new event. Several
requests for one project in a pass are one deploy, answered to each requester. An event whose
read failed stays unseen and is read again next poll. On its first start on a device it skips
what is already on the bus (unless `--catch-up`), and saves that only once a listing
succeeded. A restart answers what came while it was down, but a request older than
`requestMaxAgeMin` (default 60, by the event's own time) is answered `expired` and never
runs, so a long outage does not replay a backlog.

## Exit codes of `deploy run`

0 deployed · the deploy command's own code when it fails · 2 refused (usage, arguments,
config) · 3 skipped: `deployer:<project>` held by another device · 4 fenced · 6 role store
unreachable · 7 skipped: not a deploy target · 8 policy off · 9 not approved · 10 not the tip
(or the tip moved) · 11 not a deploy device (not in the pool, no `deploy`, or `gate`) · 12
checkout problem · 13 the device's state files are damaged · 14 stopped before the command
started · 124 the deploy was stopped after its time limit or a stop signal plus the grace.
`load-refused` (the command's code) when a run stays refused under load (field note 8). `deploy listen` answers `already-live` (0) for a tip the live probe reports live, `stamped` (0) when only the stamp moved, `unchanged` for a tip already deployed here, `failed-before` (15) for
a tip whose deploy failed here, and `expired` for a request older than `requestMaxAgeMin`.

**Exit 75 means "refused for now"** (`REFUSED_FOR_NOW`, EX_TEMPFAIL). openwop-app's deploy.sh
exits 75 when the bus is unreachable or the same-target wait hits its cap. Nothing is wrong
with the commit, so it is not recorded as a failed tip and not as a deploy. `deploy run` says
`retry-later` and exits 75; `deploy listen` answers `retry-later` once and leaves the request
unread, so the next poll tries again, until the request expires under `requestMaxAgeMin`.

## A commit that is already live costs nothing (field note 7)

A project's optional `live` block in `deploy.json` tells the device what is live, so it
never rebuilds a commit that is already serving:

```json
"live": { "probe": "bash scripts/live-sha.sh", "deployable": ["backend/**", "frontend/**"],
          "stamp": "bash scripts/stamp-live.sh", "timeoutSec": 60 }
```

Right after fetching the tip, and before the policy is read, `deploy run` runs the probe in
the project's checkout. The probe prints the live commit (7 to 40 hex digits) as its last line.

- **The tip is live:** the verdict is `already-live`, exit 0. Nothing else happens: no role is
  claimed, no approval is read or used, and nothing is installed or run. `deploy listen`
  answers `already-live` to the requester.
- **Only non-deployable paths changed:** this applies when the live commit is an ANCESTOR of
  the tip and `git diff live tip -- <deployable>` is empty (git glob pathspecs). Then `stamp`
  moves the live stamp instead of a full cycle. The stamp is still a deploy action: the
  policy, any approval and the role claim apply as for a full deploy. `role check` runs right
  before it, and it gets `TRACEGATE_ROLE_EPOCH`, `TRACEGATE_DEPLOY_COMMIT` and
  `TRACEGATE_LIVE_COMMIT`. The verdict is `stamped`, and the tip is recorded as deployed.
- **Anything else deploys in full:** a deployable change, a live commit that is not an
  ancestor or not in the checkout, no `deployable` list, no `stamp`, or a probe that fails,
  times out or prints no commit. The log says which case applied.

The condition is exact on purpose. A stamp that moved over any deployable difference would
misstate what is live. `stamp` without `deployable` is refused by the config check. A run
with arguments (`--preflight-only`, etc.) never takes either shortcut. `deploy doctor` shows
what the probe says against the remote tip.

## Load refusals re-run, and are not failed tips (field note 8)

A deploy refused because the machine or a shared service was loaded (a conformance refusal,
a rate limit, a same-target wait) says nothing about the commit. These are classed like gate
reds: infrastructure or load versus product. An optional `retry` block in `deploy.json`, per
project or at the top level as every project's default, names what counts as load:

```json
"retry": { "exitCodes": [75], "patterns": ["conformance refused"], "noRetryAfter": ["traffic shifted"],
           "max": 2, "waitSec": 60 }
```

- **What counts as load:** an exit in `exitCodes` (exit 0 can never be one), or a failing
  run whose last 200 output lines match one of `patterns`. It is re-run up to `max` times,
  `waitSec` apart, under the same role lease, which is renewed throughout. `role check` runs
  before each re-run: a device that lost the role does not re-run (exit 4). A stop signal
  during the wait ends the re-runs.
- **The point of no return:** a run with an output line matching `noRetryAfter` is never
  re-run, whatever its exit code. Use it for the deploy's own "traffic shifted" line.
- **A run that stays refused** ends as `load-refused` (class `load`), with the command's exit
  code. It is recorded in `last-load.json`, never in `last-failed.json`. So it is not in the
  failure rate, the failed-tip rule never fires on it, and `deploy listen` leaves the request
  retryable, as for exit 75. An exit 75 that stays refused is still `retry-later`.
- **Any other failure** is `failed` (class `product`) and a failed tip, as before.

`deploy doctor` shows each project's retry settings. Output is captured (and still passed
through) only when `patterns` or `noRetryAfter` are set; otherwise the command keeps the
listener's own stdout and stderr.

## Attended and unattended runs

A run `deploy listen` starts has no person watching it: the command gets
`OPENWOP_DEPLOY_UNATTENDED=1`, and under openwop-app ADR 0991 D9 an unattended deploy refuses
(exit 75) when the bus is away. A hand `deploy run` does not set it; a person who wants the
unattended rules passes it in their own environment. `deploy.json` cannot set it (a project's
`env` refuses the name), so the config never makes a hand run unattended. `deploy doctor`
reports both modes.
`--json` prints the outcome with its `verdict`, so a script can tell a deploy command's
exit 3 from a skip.

## Open

- [ ] Signing in the role store binds an approval to its commit; it does not stop a person's
      key from being used on a compromised laptop. A second approver (two signatures) could.
- [ ] The listener polls the bus (`pollSec`). A push notification (GCS Pub/Sub) would cut the
      wait; the bus is advisory either way.
