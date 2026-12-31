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
| `tracegate deploy run` and `deploy listen` refuse on a device the pool registers with `gate` (exit 11) | `src/deploy/run.mjs` `gateCapable`, `src/deploy/listen.mjs` |
| `deploy doctor` fails a device with `gate`, or without `deploy` | `src/deploy/doctor.mjs` |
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
The command runs with `TRACEGATE_ROLE_EPOCH`, so the deploy's own `tracegate role check`
fences its traffic shift (a takeover or a target change stops it there).

## Policy: off, ask, auto

The policy for each project lives in the role store under `@deploy-policy`, beside the pool
(`@pool`), and changes by compare-and-swap with an audit trail.

- **off** (the default for every project with no valid entry): nothing deploys.
- **ask**: a deploy runs only for a commit a person approved with
  `tracegate deploy approve <project> <sha>`. The approval names that exact commit and an
  expiry, and the deploy it allows uses it up. If `main` moved after the approval, the run
  stops and names both commits: an approval of A never deploys B.
- **auto**: a deploy runs once role and target allow it.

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

## Requests on the bus are never approvals

`tracegate deploy request <project> --to <device>` writes a bus note `deploy-request <project>`.
`tracegate deploy listen` on the device picks up notes addressed to it and runs `deploy run`.
A request carries a project name and nothing else: no commit, no arguments, no policy, no
approval. It means "look at the tip now". A note with anything more is ignored. Approvals
never travel on the bus.

## Exit codes of `deploy run`

0 deployed · the deploy command's own code when it fails · 2 refused (usage, arguments,
config) · 3 skipped: `deployer:<project>` held by another device · 4 fenced · 6 role store
unreachable · 7 skipped: not a deploy target · 8 policy off · 9 not approved · 10 not the tip
(or the tip moved) · 11 a gate device · 12 checkout problem · 124 the command's time limit.
`--json` prints the outcome with its `verdict`, so a script can tell a deploy command's
exit 3 from a skip.

## Open

- [ ] Signing in the role store binds an approval to its commit; it does not stop a person's
      key from being used on a compromised laptop. A second approver (two signatures) could.
- [ ] The listener polls the bus (`pollSec`). A push notification (GCS Pub/Sub) would cut the
      wait; the bus is advisory either way.
