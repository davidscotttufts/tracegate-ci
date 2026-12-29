# Remote gate: run the full gate on a Linux box over SSH

`tracegate remote run` sends one clean, committed candidate to a Linux worker you
control (a spare PC, a WSL2 distro on a Windows machine, a VM), runs the project's own
gate there, and checks the result on your machine. The point is to keep the machine you
work on free while a long gate runs, without trusting anything the worker says that you
cannot check.

```sh
npx tracegate remote run            # gate HEAD on the worker; exit 0 green, 1 red, 3 fallback
npx tracegate train run --remote-gate   # a merge train that gates remote-first
```

A **fallback** (exit 3) means "gate locally". It is never a red. You get one when:

- the host does not answer within the reach bound (30 s);
- the worker is busy with another job;
- the worker refuses the request;
- the job times out or is interrupted;
- the result fails a local check.

A **red** means the remote gate ran the project's gate command and that command failed.
In a merge train a remote red is final for the batch, and there is no local second
chance.

## Contents

- [Trust model](#trust-model)
- [What is never imported](#what-is-never-imported)
- [Set up an SSH Linux host](#set-up-an-ssh-linux-host)
- [WSL2 on a Windows PC](#wsl2-on-a-windows-pc)
- [Configuration](#configuration)
- [Commands](#commands)
- [Merge train](#merge-train)
- [Providers](#providers)
- [How a job runs](#how-a-job-runs)

## Trust model

The worker is a **trusted runner**: you provision it and you hold its keys. Everything
below checks that you reached that runner and that it ran your gate on your exact tree.
None of it makes a compromised worker safe. A result is evidence from a machine you
trust. It is not a signature that would survive that machine being taken over.

- **A literal host and one pinned key.** SSH connects to a literal `user@host:port`,
  never a name from `~/.ssh/config`: it is run as `ssh -F /dev/null`. The host's ONE
  Ed25519 public key is pinned. It is the only line of a private `known_hosts`, under a
  dedicated alias, with `StrictHostKeyChecking=yes`. There is no CA, no wildcard, no DNS
  record (`VerifyHostKeyDNS=no`) and no automatic key update (`UpdateHostKeys=no`). A host
  that shows any other key is refused at once, as a fallback named
  `remote gate host key mismatch`.
- **No indirection.** The SSH command sets these options:
  - `ProxyCommand=none` and `ProxyJump=none`;
  - `ControlMaster=no`, plus no agent and no forwarding of any kind;
  - `IdentitiesOnly=yes`, with only the one identity file you configure;
  - `BatchMode=yes`, so there is no password or keyboard-interactive prompt;
  - `SendEnv -*`, so no environment variable is sent.
- **A forced command.** On the worker, the gate key's `authorized_keys` line is
  `restrict,command="/usr/local/libexec/tracegate-remote-worker",from="<your range>"`.
  The key can run only the installed worker, only from your network, with no TTY and no
  forwarding. Keys come only from `/etc/ssh/authorized_keys/<user>`. The gate runs as
  that same user, and it cannot add a key for itself there.
- **Nothing in the request chooses anything.** The request carries the candidate as data:
  - a git bundle;
  - a manifest of its refs;
  - commit, tree and base SHAs;
  - its expiry;
  - the runner id;
  - the policy pin.

  The worker's paths, its gate command, its environment and its launcher are installed
  configuration. The source is rebuilt into a fresh `.git`, with hooks, fsmonitor and
  protocols switched off. The bundle is verified in an empty object store and checked
  with `fsck --strict`. Symlinks that leave the tree and submodules are refused.
- **A policy pin.** The worker's code is `src/remote/` of tracegate-ci. Its sha256
  (`tracegate remote payload`) is the policy pin. The controller refuses to submit unless
  its OWN payload hashes to the pinned policy. The worker journals every job under it. So
  the controller and the worker run the same reviewed code: upgrade both, then update the
  pin.
- **The result is checked here, by code installed here.** `result.json` must name:
  - this request, its bytes, the runner and the policy;
  - the commit, the base, the base ref, the ref snapshot and the bundle;
  - a tree that is the same before and after the gate, with a clean checkout;
  - exit 0, and times inside the request's lifetime.

  The gate log's and the evidence file's bytes must match their digests. The gate the
  worker reports must EQUAL the gate in your local configuration: the same install steps,
  the same command and the same evidence file. The local checkout is re-read on both
  sides of that check, so it cannot have moved. Optionally, `requireNode` pins the
  worker's Node version, and your own `evidenceValidator` checks the evidence file.

## What is never imported

A remote green is **not** written into the local Tracegate ledger. No footprint, verdict,
shadow row or full-run record comes back. A footprint recorded on a Linux worker is not a
footprint of your Mac: paths, platform, toolchain and timing all differ, and Tracegate
reuses a verdict only on the platform where it was proven. The remote gate answers one
question: did this exact tree pass the project's gate over there? Acceptance never
authorizes a merge by itself (`mergeAuthorized: false`). The merge train applies its own
compare-and-swap rules on top.

## Set up an SSH Linux host

You need a Debian or Ubuntu host with systemd that you can reach over SSH from your
machine, and `sudo` on it. Install tracegate-ci there (the same version as on your
machine), then provision it.

1. **On your machine**, make a key for the gate and nothing else:

   ```sh
   ssh-keygen -t ed25519 -N '' -f ~/.ssh/tracegate_remote -C tracegate-remote
   ```

2. **On the worker**, write a config file. It holds no secrets: the key is the public
   half.

   ```sh
   RUNNER_ID=gatebox
   CLIENT_KEY="ssh-ed25519 AAAA… tracegate-remote"   # ~/.ssh/tracegate_remote.pub
   CLIENT_FROM=192.168.1.0/24                         # where your machine connects from
   GATE_SPEC='{"install":["npm ci --no-audit --no-fund"],"command":"npm test"}'
   SSH_PORT=22
   # NODE_VERSION=22.13.1 NODE_SHA256=<from nodejs.org SHASUMS256.txt>
   # EXTRA_PACKAGES="chromium"
   # SSHD_ALLOW_USERS="you"      # see the warning below
   ```

   Then run, from the tracegate-ci install on the worker:

   ```sh
   sudo npx tracegate remote install-worker --config ./worker.conf
   ```

   The script then does the following:
   - installs `git`, `python3`, `openssh-server` and a few tools, plus Node if you
     pinned one;
   - creates the unprivileged `ci` account;
   - copies the payload root-owned to `/usr/local/libexec/tracegate-remote/`;
   - writes `/etc/tracegate-remote/worker.json`;
   - adds a boot unit that settles jobs a dead runner left;
   - writes the sshd configuration (one key, one forced command, one source range).

   It prints the values to pin.

   > **sshd is configured for a dedicated gate host.** `AllowUsers` is set to `ci`, and
   > keys are read only from `/etc/ssh/authorized_keys/<user>`. On a machine you also
   > log into yourself, set `SSHD_ALLOW_USERS="you"` AND copy your key to
   > `/etc/ssh/authorized_keys/you` BEFORE you run it, or you lock yourself out of SSH.

3. **Check the host key out of band** (on the worker's console, not over the network you
   are about to trust):

   ```sh
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
   ```

4. **On your machine**, put the printed values in `~/.config/tracegate/remote.json`:

   ```json
   {
     "host": "ci@gatebox.test:22",
     "runnerId": "gatebox",
     "publicHostKey": "ssh-ed25519 AAAA…",
     "identityFile": "~/.ssh/tracegate_remote",
     "policySha256": "<the printed pin; equals `tracegate remote payload` here>"
   }
   ```

   Put the gate in the project's `tracegate.config.json`, so every machine agrees on it.
   It must equal `GATE_SPEC` on the worker:

   ```json
   { "remote": { "install": ["npm ci --no-audit --no-fund"], "gate": "npm test" } }
   ```

5. Try it: `npx tracegate remote run`.

A host without systemd works with `LAUNCHER=detach`: the runner is then a detached
process rather than a `systemd-run --user` unit. You also run
`node /usr/local/libexec/tracegate-remote/main.mjs recover` as `ci` at boot yourself.

## WSL2 on a Windows PC

WSL2 works as a static host. Before you provision it:

- **systemd**: put this in `/etc/wsl.conf` inside the distro, then run
  `wsl.exe --shutdown` from PowerShell and reopen the distro:

  ```ini
  [boot]
  systemd=true
  ```

  The script checks that systemd is PID 1 and says so when it is not.
- **Reaching it.** With WSL's mirrored networking, sshd's port is Windows' port: use
  `SSH_PORT=2222` if Windows already uses 22, and allow it in Windows Firewall. A
  Tailscale address avoids port forwarding altogether. Then set
  `CLIENT_FROM=100.64.0.0/10` and use the Tailscale name in `host`.
- **Keep it awake.** A sleeping PC is an unreachable host. That is a fallback within
  30 s, never a stall, but it gates nothing.

## Configuration

Three layers, the later winning: the `remote` section of `tracegate.config.json`, then
`~/.config/tracegate/remote.json` (or `$TRACEGATE_REMOTE_CONFIG`), then environment
variables. Unknown keys are an error.

| Key | Env | Default | Meaning |
|---|---|---|---|
| `host` | `TRACEGATE_REMOTE_HOST` | (required for the static host) | `user@host[:port]`. The user is never `root`. The host is a literal DNS name or IPv4 address. |
| `runnerId` | `TRACEGATE_REMOTE_RUNNER` | (required) | Must equal the worker's `RUNNER_ID`. |
| `publicHostKey` | `TRACEGATE_REMOTE_HOST_KEY` | (required) | The worker's `ssh-ed25519 AAAA…` host key. |
| `identityFile` | `TRACEGATE_REMOTE_KEY` | (required) | Your private key for the gate (absolute, or `~/…`). |
| `policySha256` | `TRACEGATE_REMOTE_POLICY` | (required) | The policy pin (`tracegate remote payload`). |
| `install` | | `[]` | Install steps: a string run with `sh -c` at the checkout root, or `{ "run", "cwd" }`. |
| `gate` | | (required) | The ONE gate command (same forms). |
| `evidenceFile` | | none | A file the gate writes (relative to the checkout), returned as `evidence.json`. A missing file fails the gate. |
| `evidenceValidator` | | none | A module in THIS checkout exporting `validateEvidence({ evidence, request, result })`. It throws to refuse. It is never loaded from a candidate. |
| `requireNode` | | none | A regular expression the worker's Node version must match. |
| `baseRef` | | `refs/remotes/origin/main` | The ref the candidate's base must be. The train passes its target branch. |
| `maxMin` / `trainMaxMin` | | 180 / 75 | The whole remote attempt's bound. Past it the job is cancelled and the outcome is a fallback. |
| `pollSec` | | 30 | Status poll interval. |
| `train` | | false | `train run` gates remote-first without `--remote-gate`. |
| `provider`, `providerOptions` | `TRACEGATE_REMOTE_PROVIDER` | static | See [Providers](#providers). |
| `enabled` | `TRACEGATE_REMOTE=off` | true | Off: `remote run` falls back at once. |

`TRACEGATE_REMOTE_REACH_MS` can lower the 30 s reach bound, which helps in tests. It can
never raise it.

## Commands

| Command | What it does |
|---|---|
| `tracegate remote run [--repo d] [--base sha] [--base-ref ref] [--max-min n] [--accept-out f] [--json]` | Gate the clean HEAD of `--repo`. Prints one JSON outcome. `--accept-out` writes the acceptance record (0600) for a caller that checks it before merging. |
| `tracegate remote status [--id i]` | Without `--id`: the requests this machine sent (kept in `~/.cache/tracegate/remote/requests`). With it: the worker's journal state for that request. |
| `tracegate remote fetch --id i [--out dir]` | Bring a finished job's gate log home, gzipped. A green run's log comes home by itself. |
| `tracegate remote cancel --id i` | Ask the worker to cancel. The supervisor stops the processes and records the cleanup. |
| `tracegate remote payload [--out f.tgz] [--json]` | This install's policy pin, and optionally the payload. |
| `tracegate remote install-worker --config f [--force]` | Provision this Linux host (root). |
| `tracegate remote worker` / `runner <id>` / `recover` | The worker host's installed entry points. You do not run these yourself. |

## Merge train

`tracegate train run --remote-gate` (or `"remote": { "train": true }`) first gates each
batch's merge commit remotely, against the train's target branch as the base ref.

- **Green** counts only when the acceptance names that exact commit and its tree.
- **Red** is final for the batch, which is then bisected as usual.
- **Fallback** (host unreachable within 30 s, busy, refused, timed out, evidence refused)
  gates the batch locally, exactly as without the option.

The remote attempt holds no broker lease, because the worker does the work. A local
fallback takes the usual lease.

## Providers

The controller asks a provider "is the host up, and where is it?" before it connects. The
built-in provider is the static host: no start, no cloud call of any kind, just a TCP
check within the reach bound. A provider is a module named in `provider` (a path relative
to the checkout that holds the config, or a package name). Its `createProvider(options,
config)` or default export returns an object with these members:

| Member | Required | Meaning |
|---|---|---|
| `name` | no | A short word for logs. |
| `planned()` | no | `{ host, port, user? }` when known before any call. It is checked against every SSH rule first. |
| `disabled(ctx)` | no | A reason string to fall back without touching the host (a budget stop's flag, maintenance), or null. |
| `start(ctx)` | no | Make sure the host is up (start a stopped VM). Throwing is a fallback. |
| `reach(ctx)` | **yes** | `{ host, port, user?, close?() }`, or `{ fallback: reason }`. `close` ends a relay it opened. |
| `boundMs` | no | The bound for reach plus SSH readiness (a VM that boots needs minutes, not 30 s). |

`ctx` is `{ config, log, left() }`, where `left()` is the time left in the bound.

Whatever `reach` returns, SSH still connects to that literal address with the pinned key
and `ProxyCommand=none`. A provider that opens a relay (a cloud tunnel to `127.0.0.1`)
does it in-process and returns the local port. A provider cannot change the host key,
the identity, the account rules or the result checks. A cloud provider is a separate
plugin. This package ships only the static one.

`src/remote-provision.sh` can be sourced with `TRACEGATE_REMOTE_PROVISION_LIB=1` to get
its `tgr_*` steps without running its main. A cloud image's boot script uses that to
provision from instance metadata instead of a config file.

## How a job runs

1. **Snapshot** (your machine): HEAD and the base ref must be unchanged around a git
   bundle of every ref, and the checkout must be clean, including untracked files.
2. **Admit** (worker): the frame is received in full (bounded sizes, digests, an end
   marker, then EOF) before anything happens. The source is rebuilt and verified, and
   the job is journaled as `accepted`. Nothing runs yet. A worker with an unfinished job
   answers busy. An admitted job nobody starts within 5 minutes is cancelled at the next
   admission.
3. **Start**: only after your machine has seen the job's status and asked for it, so you
   always hold the request bytes that can cancel it. The runner starts outside the SSH
   session (`systemd-run --user`), so a dropped connection cannot stop or orphan a gate.
4. **Supervise**: the gate runs under a holder that leads a new process group. On Linux
   the holder is a child subreaper, signals go through a pidfd, and identity is the boot
   id plus `/proc` start time. Cleanup is `verified` only on positive evidence.
   Otherwise the job is `interrupted`, with closed reasons, and can never be fetched.
5. **Publish**: the three artifacts (`result.json`, `evidence.json`, `gate.log.gz`) are
   copied into the job directory, then the journal moves to `completed` by
   compare-and-swap. A cancellation that wins keeps its verdict.
6. **Fetch and accept** (your machine): see [Trust model](#trust-model).

The job journal is append-only: one immutable, fsynced record per state, each chained
to the previous record's hash. A crash in `starting` is unresolved work, never
permission to start again.
