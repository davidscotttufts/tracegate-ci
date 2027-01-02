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
- [Google Compute Engine](#google-compute-engine)
- [Any cloud: the command provider](#any-cloud-the-command-provider)
- [Amazon EC2](#amazon-ec2)
- [Azure](#azure)
- [Configuration](#configuration)
- [Commands](#commands)
- [Small jobs](#small-jobs)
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
   CLIENT_KEY="ssh-ed25519 AAAA… tracegate-remote"   # ~/.ssh/tracegate_remote.pub; one per line for several machines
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

## Google Compute Engine

The built-in `gce` provider runs the gate on a Compute Engine VM that is stopped while
nobody gates. It shells out to `gcloud` (no extra npm dependency). Your machine needs
`gcloud`, signed in with an account that may start the VM and open an IAP tunnel to it.

- **Start.** A `TERMINATED` VM is started, and the controller waits for SSH. Starting
  takes up to `startBoundMs` (3 min), else it is a fallback. A start that fails because
  the zone has no capacity is a fallback too.
- **Stop.** The VM powers itself off after 15 minutes with no gate, no worker process and
  no SSH session (`provision.idleMin`). A guest poweroff is a GCE stop. A controller never
  stops the VM, because another machine may be mid-gate.
- **Disabled flag.** A VM whose metadata holds `tracegate-remote-disabled` (any value,
  even empty) is a fallback, in every state, and is never started. The budget stop below
  sets it, and you can set it by hand for maintenance. Only you clear it.
- **IAP only.** The VM has no external address and accepts SSH only from Google's IAP
  TCP-forwarding range. The controller opens a relay on `127.0.0.1`, and each connection
  runs through its own `gcloud compute start-iap-tunnel <vm> 22 --listen-on-stdin`. SSH
  then connects to that literal address with the pinned host key and `ProxyCommand=none`,
  as for a static host. The provider never hands SSH an address from the instance
  description.

What it costs (us-central1, on demand, December 2026; check current prices):

- `c2d-standard-16` (16 vCPU, 64 GB): about **$0.73/h**, only while it runs. A 45-minute
  gate plus the 15-minute idle tail is about $0.73.
- 100 GB `pd-balanced` boot disk: about **$10/month, also while the VM is stopped**.
- Cloud NAT for egress (npm, apt): a few dollars a month at gate volumes.

### 1. The network

Use a dedicated VPC, so that the default network's `default-allow-ssh` from `0.0.0.0/0`
never applies. Give it one ingress rule: tcp:22 from the IAP range `35.235.240.0/20` to
the VM's tag. Add Cloud NAT for egress, so the VM needs no external address.

```sh
PROJECT=my-project REGION=us-central1 ZONE=us-central1-b VM=tracegate-gate
gcloud compute networks create tracegate-ci --project=$PROJECT --subnet-mode=custom
gcloud compute networks subnets create tracegate-ci-$REGION --project=$PROJECT --network=tracegate-ci \
  --region=$REGION --range=10.88.0.0/24 --enable-private-ip-google-access
gcloud compute firewall-rules create tracegate-ci-allow-iap-ssh --project=$PROJECT --network=tracegate-ci \
  --direction=INGRESS --action=ALLOW --rules=tcp:22 --source-ranges=35.235.240.0/20 --target-tags=tracegate-gate
gcloud compute routers create tracegate-ci-router --project=$PROJECT --network=tracegate-ci --region=$REGION
gcloud compute routers nats create tracegate-ci-nat --project=$PROJECT --router=tracegate-ci-router \
  --region=$REGION --auto-allocate-nat-external-ips --nat-all-subnet-ip-ranges
```

On the VM, sshd's `authorized_keys` line also carries `from="35.235.240.0/20"`
(`CLIENT_FROM` of the static host is fixed to the IAP range), so even a firewall mistake
does not let the key in from anywhere else.

### 2. The service accounts

- **The VM's account has no roles and no access scopes.** The VM cannot call any Google
  API and holds no credentials. It reads its own metadata and writes its own guest
  attribute through the metadata server, which needs neither.
- **The budget stop's account** (step 6) gets only a custom role bound on the one
  instance.
- **No human binding is added for the VM itself.** Each controller's account needs to
  read and start the instance and open the tunnel: `roles/iap.tunnelResourceAccessor` and a
  custom role with `compute.instances.get` and `compute.instances.start`, both on the
  instance. To run `provision-gce` it also needs `compute.instances.setMetadata`,
  `compute.instances.stop` and `compute.instances.getGuestAttributes`, plus
  `roles/iam.serviceAccountUser` on the VM's account, which GCE requires for
  `setMetadata`.

```sh
gcloud iam service-accounts create tracegate-vm --project=$PROJECT --display-name="Gate VM for tracegate-ci (no roles)"
VM_SA="tracegate-vm@${PROJECT}.iam.gserviceaccount.com"
```

### 3. The VM

Debian 12, Shielded VM, no external address, the role-less account with no scopes,
project-wide SSH keys blocked and OS Login off (only the gate key in
`/etc/ssh/authorized_keys/ci` is accepted), guest attributes on, and a label to filter
the budget by:

```sh
gcloud compute instances create $VM --project=$PROJECT --zone=$ZONE \
  --machine-type=c2d-standard-16 --image-family=debian-12 --image-project=debian-cloud \
  --boot-disk-size=100GB --boot-disk-type=pd-balanced \
  --network=tracegate-ci --subnet=tracegate-ci-$REGION --no-address --tags=tracegate-gate \
  --service-account=$VM_SA --no-scopes \
  --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
  --labels=tracegate-remote=gate \
  --metadata=block-project-ssh-keys=TRUE,enable-oslogin=FALSE,enable-guest-attributes=TRUE
gcloud compute disks add-labels $VM --project=$PROJECT --zone=$ZONE --labels=tracegate-remote=gate
```

### 4. The configuration

The project's `tracegate.config.json` names the provider and the gate, so every machine
agrees on both:

```json
{ "remote": {
    "provider": "gce",
    "providerOptions": { "project": "my-project", "zone": "us-central1-b", "instance": "tracegate-gate",
      "provision": { "nodeVersion": "22.13.1", "nodeSha256": "<from SHASUMS256.txt>", "extraPackages": ["jq"] } },
    "install": ["npm ci --no-audit --no-fund"], "gate": "npm test" } }
```

Each controller's `~/.config/tracegate/remote.json` holds its own key and the pins that
`provision-gce` prints:

```json
{ "runnerId": "tracegate-gate", "identityFile": "~/.ssh/tracegate_remote",
  "publicHostKey": "ssh-ed25519 AAAA…", "policySha256": "<the printed pin>" }
```

`providerOptions`:

| Option | Default | Meaning |
|---|---|---|
| `project`, `zone`, `instance` | (required) | The VM. |
| `iap` | `true` | Must be `true`: IAP is the only reach. |
| `disabledKey` | `tracegate-remote-disabled` | The metadata key whose presence disables the VM. |
| `startBoundMs` | 180000 | The bound for start plus SSH readiness (at most 15 min). |
| `pollMs` | 5000 | How often a starting VM is re-read. |
| `gcloud` | `gcloud` | The gcloud command or path. |
| `user` | `ci` | The gate account on the VM. |
| `provision` | `{}` | For `provision-gce` only: `nodeVersion` + `nodeSha256`, `extraPackages`, `gateEnv`, `maxGateMin` (120), `idleMin` (15), `autoUpgrades` (true), `retire`, `setup`. |

### 5. Provision the VM

`provision-gce` writes the worker's configuration into the VM's metadata, then restarts
it. On boot, `src/remote/providers/gce-startup.sh` (the `startup-script`) reads that
metadata. It sources `src/remote-provision.sh` in library mode and provisions the worker
as `install-worker` would. It runs again only when the metadata changes. Run it once
without `--yes` to see the change:

```sh
npx tracegate remote provision-gce          # prints each key it would add or change
npx tracegate remote provision-gce --yes    # writes, stops/starts the VM, waits for the host key
```

- It reads the gate, the runner id and the client key (`<identityFile>.pub`) from the
  remote config. The gate on the VM is therefore the one the controllers check results
  against.
- A RUNNING VM is stopped and started, which interrupts a gate on it (its controller falls
  back). A TERMINATED one is started.
- A VM whose disabled flag is set gets its metadata, but is not started. Its flag is not
  cleared.
- **Several machines.** Each controller has its own key, made on that machine, with its own
  `~/.config/tracegate/remote.json` (the same pins, its own `identityFile`). `provision-gce`
  adds this machine's key to the ones already on the VM. `--client-key <file>` writes exactly
  the keys in that file, one per line, and names any key it removes. Every key gets the same
  forced command and source range.
- It prints the `runnerId`, `policySha256` and `publicHostKey` to pin. The host key comes
  from the VM over the authenticated GCE API. To read it again:
  `gcloud compute instances get-guest-attributes $VM --zone=$ZONE --query-path=tracegate-remote/host-key`.

| Metadata key | Value |
|---|---|
| `startup-script` | `gce-startup.sh` |
| `enable-guest-attributes` | `TRUE` |
| `tracegate-remote-provision-b64`, `-provision-sha` | `src/remote-provision.sh` and its sha256 (checked before it is sourced) |
| `tracegate-remote-payload-b64`, `-payload-sha` | the worker payload (`.tgz`) and its sha256 (checked before it is unpacked) |
| `tracegate-remote-policy-sha` | the policy pin; the installed payload must hash to it |
| `tracegate-remote-runner-id` | the runner id |
| `tracegate-remote-client-key` | the controllers' ed25519 public keys, one per line |
| `tracegate-remote-gate-spec`, `-gate-env` | the gate (JSON) and extra gate environment (JSON) |
| `tracegate-remote-node-version`, `-node-sha256` | Node to install (optional) |
| `tracegate-remote-extra-packages` | apt packages (optional) |
| `tracegate-remote-max-gate-min`, `-idle-min`, `-auto-upgrades` | 120, 15, 1 |
| `tracegate-remote-setup-b64`, `-setup-sha` | the project's own root setup script and its sha256 (optional) |
| `tracegate-remote-retire` | systemd units an older provisioning left, disabled at every boot |
| `tracegate-remote-disabled` | the disabled flag (set by the budget stop or by hand; never by `provision-gce`) |

The VM publishes its host key as the guest attribute `tracegate-remote/host-key`.

**Setup the gate needs beyond apt packages** (a service on `127.0.0.1`, a pinned npm, a
browser's system libraries) goes in a bash script of your own, named in `provision.setup`
(relative to the checkout that holds the config). It runs as root once per configuration,
after the `ci` account exists and before the worker is installed, and again when its bytes
change. Write it to be re-run. If it fails, the VM is not provisioned and accepts no gate.

**A VM that an older script provisioned** may still run that script's units. Its idle
timer is the dangerous one: it does not know this worker's jobs and can power the VM off
mid-gate. List such units in `provision.retire` (for example `["old-idle.timer",
"old-recover.service"]`). The boot script disables and stops them first, before it
provisions anything.

### 6. Budget stop (optional)

A Cloud Billing budget only notifies. The function in
`src/remote/providers/gce-budget-stop/` is the action. When a budget message reports
`costAmount >= budgetAmount`, it sets the disabled flag, then stops the VM, and waits for
both operations. Any failure is an error, so Eventarc retries. The target comes from the
deployment's environment, never from the message. Budget notifications can lag by
hours, so the cap is approximate. The idle stop and the gate's own time limit bound how
far a run can overshoot.

```sh
gcloud pubsub topics create tracegate-ci-budget --project=$PROJECT
# A budget (console or `gcloud billing budgets create`) on this project, filtered to the label
# tracegate-remote=gate, with thresholds 50/90/100 % and the topic above for notifications.

gcloud iam service-accounts create tracegate-budget-stop --project=$PROJECT
STOP_SA="tracegate-budget-stop@${PROJECT}.iam.gserviceaccount.com"
gcloud iam roles create tracegateStop --project=$PROJECT \
  --permissions=compute.instances.get,compute.instances.stop,compute.instances.setMetadata
gcloud compute instances add-iam-policy-binding $VM --project=$PROJECT --zone=$ZONE \
  --member=serviceAccount:$STOP_SA --role=projects/$PROJECT/roles/tracegateStop
gcloud iam service-accounts add-iam-policy-binding $VM_SA --project=$PROJECT \
  --member=serviceAccount:$STOP_SA --role=roles/iam.serviceAccountUser   # GCE requires actAs for setMetadata

cd node_modules/tracegate-ci/src/remote/providers/gce-budget-stop
gcloud functions deploy tracegate-budget-stop --gen2 --project=$PROJECT --region=$REGION \
  --runtime=nodejs22 --entry-point=budgetStop --source=. --trigger-topic=tracegate-ci-budget \
  --service-account=$STOP_SA --trigger-service-account=$STOP_SA \
  --ingress-settings=internal-only --max-instances=1 \
  --set-env-vars=TRACEGATE_GCE_PROJECT=$PROJECT,TRACEGATE_GCE_ZONE=$ZONE,TRACEGATE_GCE_INSTANCE=$VM
gcloud functions add-invoker-policy-binding tracegate-budget-stop --project=$PROJECT --region=$REGION \
  --member=serviceAccount:$STOP_SA
```

- **The budget stop's IAM:** the custom role, bound on the one instance, not the project.
  `iam.serviceAccountUser` is granted on the VM's own account only, and that account holds
  no roles. `run.invoker` is granted on the function only, for its Eventarc trigger.
- **Test it** by publishing a message with cost at or over budget, then check that the VM
  stops, the flag is set, and `npx tracegate remote run` falls back:
  `gcloud pubsub topics publish tracegate-ci-budget --message='{"costAmount":1,"budgetAmount":1}'`.
- **To re-enable the VM**, remove the flag yourself:
  `gcloud compute instances remove-metadata $VM --zone=$ZONE --keys=tracegate-remote-disabled`.

## Any cloud: the command provider

The built-in `command` provider drives any host you can reach with a command-line tool. It
imports nothing: each step is a command you write in `providerOptions`. The `aws` and
`azure` providers below are presets on the same machine, with the same relay.

```json
{ "remote": {
    "provider": "command",
    "providerOptions": {
      "status":   "mycloud vm status gate | tr A-Z a-z",
      "start":    ["mycloud", "vm", "start", "gate"],
      "disabled": "mycloud vm get-label gate tracegate-remote-disabled",
      "relay":    ["mycloud", "port-forward", "gate", "{port}:22"]
    },
    "install": ["npm ci --no-audit --no-fund"], "gate": "npm test" } }
```

| Option | Default | Meaning |
|---|---|---|
| `relay` | | A LONG-RUNNING command that forwards `127.0.0.1:{port}` to the host's SSH port. The provider picks a free local port and fills in `{port}`. |
| `host`, `port` | `22` | Instead of `relay`: a fixed literal address, when the host is reachable without a tunnel. Exactly one of `relay` and `host`. |
| `status` | none | Prints the host's state on its first line: `running`, `stopped`, `starting` or `stopping`. Anything else is a fallback. Without it, the host is taken as running. |
| `start` | none | Starts a stopped host. Run once; then `status` is polled every `pollMs` until `running`, within `startBoundMs`. Needs `status`. |
| `disabled` | none | Prints a reason to fall back (a budget flag, maintenance), or nothing. A non-empty first line is the reason; the host is then not started or reached. |
| `startBoundMs` | 180000 | The bound for start, relay and SSH readiness (at most 15 min). |
| `pollMs` | 5000 | How often a starting host's `status` is re-run. |
| `commandTimeoutMs` | 60000 | The bound for one `status`, `start` or `disabled` run. |
| `user` | `ci` | The gate account on the host. |

- **A command is an argv array or a string.** An array runs with no shell. A string runs
  with `/bin/sh -c`. You own these commands, as you own the gate command. The only value
  the provider puts into one is `{port}`, an integer it chose itself.
- **The relay.** The provider waits, within the bound, until the local port accepts TCP,
  then hands SSH `127.0.0.1` and that port. The relay runs in its own process group, and
  the whole group is killed when the gate ends, when the relay does not listen in time,
  and on every failure. A relay that exits before it listens is a fallback.
- **Every failure is a fallback.** A missing CLI, a non-zero exit, a timeout, an unknown
  state or a relay that never listens gates locally. None is a red, and none stalls.
- **Nothing about SSH changes.** SSH connects to the literal address the provider returns,
  with the pinned host key, `ProxyCommand=none` and the dedicated identity. A relay that
  reaches the wrong machine meets a host key that is not the pinned one, and is refused.

## Amazon EC2

> **Status:** the `aws` provider is tested against a stubbed `aws` CLI only. It has
> **not yet been run against a live AWS account.** The IAM policy and network setup below
> follow AWS's documentation and have not been exercised end to end either. Report what
> you find.

The built-in `aws` provider runs the gate on an EC2 instance that is stopped while nobody
gates, and reaches it only through **SSM Session Manager port forwarding**. The instance
has no public address and no inbound rule at all. Your machine needs the `aws` CLI v2 and
the Session Manager plugin (`session-manager-plugin`), signed in with a profile that may
read and start the instance and open the session.

- **State:** `aws ec2 describe-instances` (`pending`, `running`, `stopping`, `stopped`).
  `shutting-down` and `terminated` are fallbacks.
- **Start:** `aws ec2 start-instances`, once, then the state is polled within
  `startBoundMs`. An insufficient-capacity error is a fallback.
- **Disabled tag:** an instance with the tag `tracegate-remote-disabled` (any value; or
  `disabledTag`) is a fallback in every state, and is never started.
- **Reach:** `aws ssm start-session --target <id> --document-name
  AWS-StartPortForwardingSession --parameters portNumber=22,localPortNumber=<port>`. The
  provider relays only `127.0.0.1`, never an address from the instance description.

### 1. The network

- A private subnet. The instance gets **no public IPv4 address**.
- A security group with **no inbound rules**. The SSM agent on the instance dials out, so
  nothing needs to dial in.
- Egress for the agent and for the install steps (npm, apt): a NAT gateway, or VPC
  interface endpoints for `ssm`, `ssmmessages` and `ec2messages` plus a NAT gateway for
  package downloads.
- Require IMDSv2 (`--metadata-options HttpTokens=required`).

Session Manager forwards to `localhost:22` on the instance, so sshd sees the gate's
connections from `127.0.0.1`. Provision the worker with `CLIENT_FROM=127.0.0.1` (see
[Set up an SSH Linux host](#set-up-an-ssh-linux-host)): the key is then refused from any
other source, even if a security group is later opened by mistake.

### 2. IAM

- **The instance profile** holds only `AmazonSSMManagedInstanceCore`, which the SSM agent
  needs. Nothing else.
- **Each controller** gets this policy (replace `REGION`, `ACCOUNT` and `INSTANCE_ID`):

```json
{ "Version": "2012-10-17",
  "Statement": [
    { "Sid": "Read", "Effect": "Allow", "Action": "ec2:DescribeInstances", "Resource": "*" },
    { "Sid": "Start", "Effect": "Allow", "Action": "ec2:StartInstances",
      "Resource": "arn:aws:ec2:REGION:ACCOUNT:instance/INSTANCE_ID" },
    { "Sid": "Forward", "Effect": "Allow", "Action": "ssm:StartSession",
      "Resource": [ "arn:aws:ec2:REGION:ACCOUNT:instance/INSTANCE_ID",
                    "arn:aws:ssm:REGION::document/AWS-StartPortForwardingSession" ],
      "Condition": { "BoolIfExists": { "ssm:SessionDocumentAccessCheck": "true" } } },
    { "Sid": "EndOwnSessions", "Effect": "Allow", "Action": "ssm:TerminateSession",
      "Resource": "arn:aws:ssm:*:*:session/${aws:userid}-*" } ] }
```

`ec2:DescribeInstances` does not support resource-level permissions, so it is granted on
`*`: it reads instance descriptions, never changes anything. `StartInstances` and
`StartSession` are bound to the one instance, and `SessionDocumentAccessCheck` limits the
session to the port-forwarding document, so the controller cannot open a shell. It cannot
stop, tag or modify the instance.

### 3. The instance and the worker

Debian 12 or Ubuntu with the SSM agent, in the subnet above. Provision the worker as for
any SSH host (`install-worker`, [above](#set-up-an-ssh-linux-host)), from an
administrator's session, with `CLIENT_FROM=127.0.0.1`. Read the host key out of band, for
example from the console output (`aws ec2 get-console-output --instance-id <id> --latest`
prints the cloud-init host-key block on Debian and Ubuntu images), not over the tunnel you
are about to trust.

**Idle self-stop.** `install-worker` does not install an idle timer. Copy the one
`gce-startup.sh` writes (`tracegate-remote-idle` and its timer): a guest `poweroff` on EC2
is a stop when the instance's shutdown behaviour is `stop` (the default). Keep it fail
closed, so a gate is never powered off under it. A controller never stops the instance.

### 4. The configuration

```json
{ "remote": {
    "provider": "aws",
    "providerOptions": { "region": "us-east-1", "instanceId": "i-0123456789abcdef0", "profile": "tracegate" },
    "install": ["npm ci --no-audit --no-fund"], "gate": "npm test" } }
```

| Option | Default | Meaning |
|---|---|---|
| `region`, `instanceId` | (required) | The instance. |
| `profile` | none | The `aws` CLI profile. |
| `disabledTag` | `tracegate-remote-disabled` | The tag key whose presence disables the instance. |
| `remotePort` | `22` | sshd's port on the instance. |
| `startBoundMs`, `pollMs`, `commandTimeoutMs`, `user` | 180000, 5000, 60000, `ci` | As for `command`. |
| `aws` | `aws` | The aws command or path. |

### 5. Cost guard

- To disable the instance by hand: `aws ec2 create-tags --resources <id> --tags
  Key=tracegate-remote-disabled,Value=maintenance`. Only you remove it.
- An AWS Budget alone only notifies. A budget action that only **stops** the instance is
  undone by the next gate, which starts it again. Pair it with a budget action that
  applies an IAM policy denying `ec2:StartInstances` to the controllers (a start that is
  denied is a fallback), or have it tag the instance as above. The idle self-stop and the
  gate's own time limit bound how far a run overshoots.
- Session Manager itself has no charge. A NAT gateway and interface endpoints bill by the
  hour even while the instance is stopped; check current prices.

## Azure

> **Status:** the `azure` provider is tested against a stubbed `az` CLI only. It has
> **not yet been run against a live Azure subscription.** The role and network setup below
> follow Azure's documentation and have not been exercised end to end either. Report what
> you find.

The built-in `azure` provider runs the gate on an Azure VM and reaches it only through an
**Azure Bastion native-client tunnel**. The VM has no public address. Your machine needs
the `az` CLI with the `bastion` extension, signed in with an identity that may read and
start the VM and use the Bastion.

- **State:** `az vm get-instance-view` (`PowerState/running`, `starting`, `stopping`,
  `deallocating`, `stopped`, `deallocated`). Anything else is a fallback.
- **Start:** `az vm start --no-wait`, once, then the state is polled within
  `startBoundMs`. An allocation failure is a fallback.
- **Disabled tag:** a VM with the tag `tracegate-remote-disabled` (any value; or
  `disabledTag`) is a fallback in every state, and is never started.
- **Reach:** `az network bastion tunnel --name <bastion> --resource-group <rg>
  --target-resource-id <vm id> --resource-port 22 --port <local port>`. The provider
  relays only `127.0.0.1`.

### 1. The network

- The VM has **no public IP**. Its NSG allows tcp:22 inbound only from the
  `AzureBastionSubnet` prefix, and denies the rest.
- A Bastion of the **Standard** (or Premium) SKU with **native client support**
  (`--enable-tunneling true`). The Basic and Developer SKUs have no tunnel.
- Egress for the install steps through a NAT gateway.

Provision the worker with `CLIENT_FROM=<the AzureBastionSubnet prefix>` (for example
`10.0.1.0/26`): Bastion's connections reach sshd from that subnet, and the key is refused
from anywhere else.

### 2. The role

A custom role for the controllers, assigned at the scope of the VM, its NIC and the Bastion
only (not the resource group or the subscription):

```json
{ "Name": "Remote gate controller (tracegate-ci)",
  "Description": "Read and start one gate VM, and tunnel to it through Bastion.",
  "Actions": [
    "Microsoft.Compute/virtualMachines/read",
    "Microsoft.Compute/virtualMachines/instanceView/read",
    "Microsoft.Compute/virtualMachines/start/action",
    "Microsoft.Network/networkInterfaces/read",
    "Microsoft.Network/bastionHosts/read",
    "Microsoft.Network/virtualNetworks/read" ],
  "NotActions": [], "DataActions": [], "NotDataActions": [],
  "AssignableScopes": [ "/subscriptions/SUBSCRIPTION/resourceGroups/RG" ] }
```

Bastion's native-client tunnel requires read access on the VM, its NIC and the Bastion
(and the virtual network if peered); that is all it checks. The controller cannot stop,
deallocate, tag or run commands on the VM.

### 3. The VM and the worker

Debian 12 or Ubuntu, no public IP, in the subnet above. Provision the worker with
`install-worker` ([above](#set-up-an-ssh-linux-host)) from an administrator's session,
with `CLIENT_FROM` as above. Read the host key over the authenticated ARM API, not over
the tunnel: `az vm run-command invoke -g <rg> -n <vm> --command-id RunShellScript
--scripts 'cat /etc/ssh/ssh_host_ed25519_key.pub'` (as an administrator).

**Idle self-stop.** A guest `poweroff` leaves an Azure VM **stopped but allocated, and
still billed for compute**. Only a deallocation stops the charge. Either give the VM a
system-assigned managed identity with a custom role holding only
`Microsoft.Compute/virtualMachines/deallocate/action` on itself, and have the idle check
(copied from `gce-startup.sh`, fail closed) call `deallocate` through the instance
metadata token instead of `poweroff`; or rely on the VM's daily auto-shutdown schedule,
which deallocates. The provider starts a `stopped` VM as it starts a `deallocated` one.

### 4. The configuration

```json
{ "remote": {
    "provider": "azure",
    "providerOptions": { "subscription": "00000000-0000-0000-0000-000000000000",
      "resourceGroup": "rg-tracegate", "vm": "tracegate-gate", "bastion": "tracegate-bastion" },
    "install": ["npm ci --no-audit --no-fund"], "gate": "npm test" } }
```

| Option | Default | Meaning |
|---|---|---|
| `subscription`, `resourceGroup`, `vm`, `bastion` | (required) | The VM and its Bastion. |
| `bastionResourceGroup` | `resourceGroup` | The Bastion's resource group, when it differs. |
| `disabledTag` | `tracegate-remote-disabled` | The tag whose presence disables the VM. |
| `remotePort` | `22` | sshd's port on the VM. |
| `startBoundMs`, `pollMs`, `commandTimeoutMs`, `user` | 180000, 5000, 60000, `ci` | As for `command`. |
| `az` | `az` | The az command or path. |

### 5. Cost guard

- To disable the VM by hand: `az tag update --resource-id <vm id> --operation merge
  --tags tracegate-remote-disabled=maintenance`. Only you remove it
  (`--operation delete`).
- **A Standard Bastion bills by the hour whether or not anyone gates.** At gate volumes
  it can cost more than the VM; check current prices before you choose this setup.
- An Azure budget alone only notifies. Point its action group at an automation that sets
  the disabled tag and then deallocates the VM, so the next gate falls back instead of
  starting it again.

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
| `jobs` | | none | Small jobs beside the gate, by name. See [Small jobs](#small-jobs). |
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
| `tracegate remote job <name> <file>… [--detach] [--json]` | Run a small configured job. See [Small jobs](#small-jobs) and [Detached jobs](#detached-jobs). |
| `tracegate remote state --id i [--json]` | A detached job's state: `queued`, `running`, `passed`, `failed` or `unknown`. Exit 0 passed, 1 failed, 3 unknown, 4 queued or running (2 is a usage error). |
| `tracegate remote wait --id i` | The detached job's waiter. `--detach` starts it; you do not run it yourself. |
| `tracegate remote status [--id i]` | Without `--id`: the requests this machine sent (kept in `~/.cache/tracegate/remote/requests`). With it: the worker's journal state for that request. |
| `tracegate remote fetch --id i [--out dir]` | Bring a finished job's gate log home, gzipped. A green run's log comes home by itself. |
| `tracegate remote cancel --id i` | Ask the worker to cancel. The supervisor stops the processes and records the cleanup. |
| `tracegate remote payload [--out f.tgz] [--json]` | This install's policy pin, and optionally the payload. |
| `tracegate remote install-worker --config f [--force]` | Provision this Linux host (root). |
| `tracegate remote provision-gce [--project p] [--zone z] [--instance i] [--client-key f.pub] [--wait-min n] [--yes]` | Write a GCE worker's configuration into an existing instance's metadata and restart it. It prints the change and does nothing without `--yes`. See [Google Compute Engine](#google-compute-engine). |
| `tracegate remote worker` / `runner <id>` / `recover` | The worker host's installed entry points. You do not run these yourself. |

## Small jobs

A full gate is the wrong size for "does this one test file pass on Linux". A small job runs
one of your configured commands on the files you list:

```json
"jobs": {
  "tests": {
    "install": ["npm ci"],
    "command": "npx vitest run \"$@\"",
    "files": { "pattern": "test/.*\\.test\\.ts", "max": 40 },
    "maxMin": 15
  }
}
```

```sh
npx tracegate remote job tests test/a.test.ts test/b.test.ts   # exit 0 passed, 1 failed, 3 fallback
```

- **It is not a gate.** The verdict is `passed` or `failed`, never green or red. No acceptance
  record is written, and the acceptance check refuses a small job's result as a gate's.
- **A request picks a command; it cannot supply one.** The worker runs the command from its own
  configuration and hands it the file names as separate arguments (`"$@"`), never as shell text. Each
  name must match the whole `files.pattern`, exist in the commit under the command's `cwd`, and be a
  plain relative path. Both sides check.
- `files.max` is 40 by default (at most 200), and `maxMin` is 15 (at most 60). `maxMin` cannot
  extend the worker's own limit.
- Only the base ref and the candidate are sent, so a command that reads other branches will not find
  them. The worker still runs one job at a time.
- The worker holds `jobs` in its configuration, so provision it again after changing them.

### Detached jobs

`--detach` submits the job and returns as soon as the worker has it and was asked to start
it. It prints the request id (with `--json`, the whole outcome: `verdict: "detached"`, `id`,
`state`, `head`, `job`, `files`, `runner`, `waiter`) and exits 0.

```sh
id=$(npx tracegate remote job tests test/a.test.ts --detach)
npx tracegate remote state --id "$id"    # exit 0 passed, 1 failed, 3 unknown, 4 queued/running
```

- **The result is written when the worker finishes,** even after the submitting process has
  gone. `--detach` starts a small waiter in its own session. It reads the worker's journal every
  `pollSec`, and when the job ends it writes
  `~/.cache/tracegate/remote/detached/<id>.result.json` once, atomically: `state`, `head` (the
  commit the job ran on), `minutes` (from submission to the end), `finishedAt`, `job`, and
  `exitCode` for a failure. Its log is `<id>.log` beside it.
- **No new protocol.** The worker already journals every job durably and answers `status` and
  `fetch` for it after the submitter has gone. The waiter uses the same controls a waiting
  submitter uses, and `passed` still needs this machine's validator to accept the fetched
  artifacts.
- **`remote state --id`** returns the written result if there is one. Otherwise it asks the
  worker once and, if that read finds the job ended, writes the result itself. So a request
  settles even if its waiter died or gave up. A read never starts a stopped host.
- **A busy worker is a clean refusal:** a fallback with `"reason": "worker busy"` and
  `"busy": true`, exit 3, after one round trip and no upload. Nothing retries; a caller on a
  schedule skips this tick.
- **Unknown is never success.** A worker that cannot be reached, a status or result that does
  not read, a job cancelled or interrupted, the worker's own fault (exit 70 or 124), or
  evidence this machine refuses: each is `unknown` with a reason, exit 3. An unknown from an
  unreachable worker is not final, so a later read may still find the job finished. The waiter
  gives up after 10 unreadable reads in a row, or after the job's `maxMin` plus 30 minutes,
  and writes nothing.
- Only small jobs detach. A gate (`remote run`) waits, because a train acts on its verdict.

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
the identity, the account rules or the result checks.

Built-in providers (`"provider": "<name>"`). Each cloud provider is imported only when it
is named, and runs its cloud's own CLI as a child process: the core imports no cloud SDK.

| Provider | Reaches the host through | Starts a stopped host | Disabled by | Tested against |
|---|---|---|---|---|
| `static` (default) | a literal `user@host[:port]` | no | `TRACEGATE_REMOTE=off` | real SSH (loopback end to end) |
| `command` | your own relay command on `127.0.0.1`, or a fixed host | your `start` command | your `disabled` command | stubbed commands |
| `gce` | `gcloud compute start-iap-tunnel` (IAP), relayed on `127.0.0.1` | yes | metadata flag | stubbed `gcloud` |
| `aws` | `aws ssm start-session` port forwarding on `127.0.0.1` | yes | instance tag | stubbed `aws` only, **not yet a live account** |
| `azure` | `az network bastion tunnel` on `127.0.0.1` | yes | VM tag | stubbed `az` only, **not yet a live subscription** |

See [Google Compute Engine](#google-compute-engine),
[Any cloud: the command provider](#any-cloud-the-command-provider),
[Amazon EC2](#amazon-ec2) and [Azure](#azure). Any other cloud, or a different tunnel,
is either a `command` configuration or a module of your own named in `provider`.

`src/remote-provision.sh` can be sourced with `TRACEGATE_REMOTE_PROVISION_LIB=1` to get
its `tgr_*` steps without running its main. A cloud image's boot script uses that to
provision from instance metadata instead of a config file.

## How a job runs

1. **Ask** (your machine): is the worker free, and which commits does it already have? A busy
   worker answers here, before anything is built or sent.
2. **Snapshot** (your machine): submit from a full clone; a shallow clone, or a partial one
   (`--filter=blob:none`) with objects missing, is refused as a fallback. HEAD and the base ref must be unchanged around a git
   bundle of every ref, and the checkout must be clean, including untracked files. The bundle
   leaves out what the worker has, so only the first submission carries the whole history.
3. **Admit** (worker): the frame is received in full (bounded sizes, digests, an end
   marker, then EOF) before anything happens. The source is rebuilt and verified, and
   the job is journaled as `accepted`. Nothing runs yet. A worker with an unfinished job
   answers busy. An admitted job nobody starts within 5 minutes is cancelled at the next
   admission.
4. **Start**: only after your machine has seen the job's status and asked for it, so you
   always hold the request bytes that can cancel it. The runner starts outside the SSH
   session (`systemd-run --user`), so a dropped connection cannot stop or orphan a gate.
5. **Supervise**: the gate runs under a holder that leads a new process group. On Linux
   the holder is a child subreaper, signals go through a pidfd, and identity is the boot
   id plus `/proc` start time. Cleanup is `verified` only on positive evidence.
   Otherwise the job is `interrupted`, with closed reasons, and can never be fetched.
6. **Publish**: the three artifacts (`result.json`, `evidence.json`, `gate.log.gz`) are
   copied into the job directory, then the journal moves to `completed` by
   compare-and-swap. A cancellation that wins keeps its verdict.
7. **Fetch and accept** (your machine): see [Trust model](#trust-model).

The worker keeps the packs of the last source it verified in `cacheRoot`. They are not trusted:
each rebuild copies them into a new repository, where `git fsck --full` hashes every object
again. If a rebuild on them fails, the worker drops them and your machine sends everything once.

The job journal is append-only: one immutable, fsynced record per state, each chained
to the previous record's hash. A crash in `starting` is unresolved work, never
permission to start again.
