# Design: the Tracegate broker — one allocator for a machine's CI work

Status: implemented, in `src/broker/` (v0.2.0 on). Usage is in the [guide](../guide.md#broker); this is the design record.

## 1. The problem

On one developer machine, many things compete for the same CPU:
- merge gates (15–45 min test runs);
- merge trains that batch PRs and bisect on red;
- a background daemon that pre-gates PR heads and runs a nightly full lane;
- measurements that need a quiet machine;
- the local build phase of deploys;
- several AI coding-agent sessions, each running targeted tests.

The project Tracegate came from coordinated this with **eight separate mechanisms**,
each deciding for itself which of the others it respects:

| Mechanism | Waits on | Makes others wait | Liveness |
|---|---|---|---|
| Gate "claim" directory (mkdir + pid + start time) | competing test processes, load | the daemon, full test runs | pid + start-time check |
| Train lock file | another train | nobody else | pid |
| Remote "freeze" ruleset | — | every merge | manual TTL (banned in practice) |
| Daemon lock (mkdir) | the claim dir; two process names; load | nobody | pid |
| A PAUSE file | — | one test-lock wrapper | manual |
| A test-runner lock wrapper | the claim dir, the PAUSE file, a process name | other wrapped runs | pid |
| Process-name matching (`pgrep`) | — | the daemon, the wrapper | process table |
| An advisory markdown queue (1,900+ lines) | humans and agents reading it | — | none |

Deploys held no lock at all. Every failure observed in one day of operation came from
the mismatches between these:

| # | Failure | Root cause | What it cost |
|---|---|---|---|
| F1 | **Cross-wait deadlock.** A measurement waited for "no competing suite"; the daemon's batch was a competing suite; the daemon yields only to an existing claim | Two waiters, each waiting on a signal only the other could produce | No measurement possible while the daemon ran |
| F2 | **Self-deadlock.** A measurement held the claim; its own test runs went through the wrapper, which waits while *any* claim exists | No notion of "this request belongs to that holder" | 30 min of a reserved quiet window |
| F3 | **Missed window.** The machine was quiet, and the coordinator forgot to send "GO" | A reservation was a message, not state | A ~4 h window; the measurement slipped a day |
| F4 | **Invisible pause.** A test run queued behind a PAUSE file nobody could see from the outside | State in an unadvertised file | A blind wait and a cross-session question |
| F5 | **Invisible deploys.** Deploys' local build phases took no lock | No resource model | Guards had to pattern-match process names |
| F6 | **Brittle matching.** Guards matched argv strings (`grep -v 'zsh -c'`), and the gate re-exec'd itself so a *waiting* gate's argv would not look like a *running* one | Liveness and identity inferred from the process table | A class of bugs that are hard to test |
| F7 | **Stale-claim races.** Recovering a dead holder's claim let two waiters both proceed (measured under load 87) | mkdir locks need cleanup, and two cleaners race | A historical double-grant |
| F8 | **Trains waiting 1–2 h for each other** | Strict FIFO, no backfill, no estimates | The largest wall-clock cost after the tests themselves |

## 2. What the evidence says (research, 2026-10-24)

The full citations are in the research notes behind ROADMAP §1. In short:

- **Nobody coordinates several agent sessions' CI work on one machine through a shared
  server.** The closest are a Vitest issue (#11559, open, untriaged, Oct 2026) describing
  exactly this problem with shell workarounds, and agent-team task lists that use file
  locks for task claims, not CPU.
- **Token budgets work, but plain jobservers lose tokens and are unfair.** GNU make's
  jobserver (adopted by Ninja 1.13, Cargo, GCC LTO and LLVM) loses tokens on SIGKILL, and
  has no owner tracking or fairness. Gentoo's system-wide jobserver work concluded that a
  server which tracks holders is required. No test runner honours a jobserver today.
- **Liveness should come from the kernel, authority from a counter.** Kleppmann's fencing
  tokens and etcd's revision counter give the authority half. For liveness, a lock or
  connection that the kernel releases on process death avoids the stale-lock cleanup races
  of mkdir locks (F7).
- **Reservations with EASY backfill solve "exclusive windows" and long FIFO waits.**
  Slurm's documented rule: a lower-priority job may start only if it does not delay the
  reserved start of the blocked head job. It needs duration estimates, and Tracegate
  already records durations.
- **Preempt only cheap work, with a priority gap.** Nomad preempts only across a gap of
  at least 10, lowest first. Buildkite and Kubernetes priorities affect *start*, never a
  running job.
- **Merge queues partition by impacted targets** (Trunk parallel queues, Mergify
  partitions, Uber's conflict analyser). Nobody partitions by *per-test footprints*, which
  Tracegate already has. That is novel, and left for a later phase (§7).
- **CI MCP servers are read-only by default** (GitHub `--read-only`, a Buildkite
  `read_`-scoped endpoint), with opt-in toolsets for writes.

## 3. Alternatives weighed

| Option | For | Against | Verdict |
|---|---|---|---|
| A. Keep the scripts, fix each bug | No new component | F1–F8 are emergent. Each new job type adds another pairwise rule; the bug class stays | Rejected |
| B. A shared lock library (flock-based) | Small; kernel liveness | No priorities, reservations, backfill, ETA or explanation. Node has no flock in its standard library | Rejected as the whole answer |
| C. A make-compatible jobserver FIFO | Industry standard; Ninja and Cargo speak it | Test runners don't; lost tokens; no reservations; no fairness | **Later**, as an export from the broker |
| D. **A local broker: one allocator process over a unix socket, event-sourced** | One ordered queue, so waits form no cycle. Kernel-released connections give liveness. Priorities, reservations, backfill, preemption, ETA and explanations. Agents and models plug into one surface | A process to keep alive; a socket protocol | **Chosen** |
| E. A full agent "release manager" inside the repo | Already does judgement work | Mostly project policy (deploys, certification); judgement belongs in an advisor, not a lock holder | Advisor hook only (§5.4) |
| F. A hosted merge queue (GitHub, Trunk, Mergify) | Mature | Hosted runners; the point here is the local machine; none is footprint-aware | Out of scope |

## 4. Decision

A single **broker** process per machine and user, shared by every repo and worktree on
it, reached through a unix socket. (Until 0.10.x it was one per ledger; see §10 for why
that changed.) It owns the machine's capacity as **N tokens**. Every
heavy job asks the broker for a lease, in any language, through a one-line wrapper:

```
tracegate lease --class gate --tokens 4 --est 900 --label "gate main@abc123" -- npm run ci
```

**Invariants**, each with a test:

| | Invariant | Fixes |
|---|---|---|
| I1 | **One queue, no cycles.** Waiters wait only on the broker, never on each other's signals | F1, F4, F6 |
| I2 | **Nested requests run inside their parent.** A request from a descendant process of a running lease's holder runs within the parent's tokens immediately. `TRACEGATE_LEASE` (set by the wrapper for every child) names the parent; the broker believes it when the requester's process ancestry confirms it or cannot be read, and nests a descendant that lost the variable (a login shell, `env -i`, launchd) by ancestry alone. A process that is not a descendant is not nested on a stray inherited variable; the refusal is logged (`parentRefused`). A holder can never queue behind itself | F2 |
| I3 | **Liveness is the connection, and the holder.** A lease lives exactly as long as its holder's socket; the kernel closes it on any death, SIGKILL included. No stale-lock cleanup exists to race. When the **broker** dies instead (protocol 3), the next one keeps every running lease whose holder is still the same process, by pid and start time (`restore`), until that holder reattaches (`reattach`) or exits. A dead holder, a reused pid, or a lease from a log with no holder recorded is ended, never resurrected | F7 |
| I4 | **Reservations are state, not messages.** A blocked head job gets a computed start time; it starts by itself when capacity frees. A deadline expires it with a logged reason | F3 |
| I5 | **EASY backfill.** A later job may jump ahead only if it fits now and, by its duration estimate, ends before the head job's reservation. Preemptible jobs may always backfill, since they can be evicted | F8 |
| I6 | **Preempt only preemptible work, across a priority gap of ≥ 10.** Lowest priority first; a running gate is never preempted | F1 (the daemon yields by rule, not by `pgrep`) |
| I7 | **Fencing.** Every grant carries a strictly increasing fence token (`TRACEGATE_FENCE`), so a writer can refuse stale authority | F7, and future ledger writes |
| I8 | **Event-sourced and deterministic.** All state is a pure function of an append-only JSONL event log. The scheduler is a pure function of (state, now). Replaying the log reproduces every decision. Past `log.maxMB` (default 16) the log is rotated to `events.jsonl.1` … `.N` (`log.keep`, default 2), and the new file opens with a `checkpoint` event that carries the whole state, so a replay from it decides exactly as one from the start | Audit, debugging, the "never delete evidence" rule |
| I12 | **On demand.** A lease marked `--on-demand` (work a person asked for now, such as a deploy) is ordered ahead of every queued job that is not on demand. While it lives, preemptible work yields at once, with no priority gap, and none starts. It never preempts work that is not preemptible. A preemptible class cannot be on demand | A requested deploy waiting behind the queue |

**Job classes** (defaults; the config can override them):

| Class | Priority | Preemptible | Note |
|---|---|---|---|
| `deploy` | 70 | no | short local build phases |
| `gate`, `train` | 50 | no | |
| `measure` | 50 | no | normally `--exclusive` |
| `pr` | 40 | no | `tracegate pr`, the per-PR bar, below a gate |
| `adhoc` | 30 | no | an agent's targeted run |
| `daemon` | 10 | **yes** | pre-gating, nightly |

## 5. Interfaces

### 5.1 Wrapper (any language, any tool)

`tracegate lease` runs a command under a lease and forwards its exit code. The child
gets these environment variables:
- `TRACEGATE_LEASE` and `TRACEGATE_FENCE`;
- `TRACEGATE_TOKENS`;
- `VITEST_MAX_WORKERS`, set to the tokens granted, so Vitest sizes itself to the grant.

`tracegate run` also honours `TRACEGATE_TOKENS`. On preemption the wrapper sends SIGTERM
to the child's process group and exits 75 (`EX_TEMPFAIL`). `--requeue` asks again.

### 5.2 Socket protocol

Newline-delimited JSON over a unix socket. Requests:
- `hello`, `request`, `release`, `cancel`, `status`, `explain`, `history`, `reattach`
  (protocol 3).

**Protocol 3** adds what a broker restart needs. Every `enqueue` records its holder: the
pid the client sent in `hello` and that process's start time, read by the broker (Linux
`/proc/<pid>/stat`; elsewhere `ps -o lstart=` in UTC). A starting broker replays the log
and, for each running lease, checks that the holder is the same process: kept
(`restore`), or ended (`holder-exited`; `holder-unverified` when the holder's start time
was not recorded, since a reused pid could not be ruled out; `broker-restart` when no
holder was recorded). When the start time cannot be READ now (`ps` failing or timing out),
the answer is unknown, never "gone": the lease is kept (`verified: false`) and checked
again. Queued jobs are cancelled (`broker-restart`); a current `lease` asks again. A kept
lease with no connection is checked every 3 s and ends when its holder definitely exits.
A holder that is alive but stuck never exits, so an operator can end any lease with
`tracegate broker release <id> --force` (op `force-release`); the `release` event and the
broker's log record who asked and the holder's pid. While serving, the broker reads the
process table asynchronously, and one `ps -A` is shared for 1 s, so a slow `ps` never
stalls the event loop. A current `lease`
whose connection closes under a running command reconnects (starting a broker if none
answers) and sends `reattach` with its lease id and fence; the broker accepts it only
from the same holder process. On a broker older than protocol 3 the wrapper cannot
reattach and says so loudly: the command keeps running without a lease, as before.

| Upgrade case | What happens |
|---|---|
| Current broker restarts; an older client holds a lease | The lease is kept while the old client's process lives (it sent its pid in `hello`), and ends when it exits. The old client does not reattach, so preemption cannot reach it until it exits |
| Older broker (≤ 0.11.1) restarts; a current client holds a lease | The old broker ends the lease (`broker-restart`); the client's `reattach` is refused, and it prints `the lease is LOST` and keeps the command running. Upgrade the broker |
| Old log (no holders recorded) read by a current broker | Running leases end with `broker-restart`, as before |

**Handshake (protocol 2).** A client's first message is `hello` with `protocol`, its
`version`, `ledger`, `repo` and its own configured `capacity`. The broker answers with its
`protocol`, `minProtocol`, `version`, `scope`, `capacity`, `classes` and `startedBy` (the
repo whose config it runs). A 0.10.x broker answers with no number: it is protocol 1.

| Case | What happens | Why |
|---|---|---|
| The broker is older, and the request needs nothing new | Runs, with a warning | Protocol 2 only adds optional fields; an old broker serves a plain lease correctly |
| The broker is older, and the request needs protocol 2 (`--on-demand`) | Exit **76** (`EX_PROTOCOL`); the command does not run | The old broker would drop the flag, and the deploy would wait in the queue while its caller believes otherwise |
| The client is below the broker's `minProtocol` | The broker answers `error` with `code: "protocol"`; exit 76 | The broker decides what it can still serve |
| No answer to `hello` in 30 s | Exit 76 | A hung broker is still a live one |

A client never starts a broker while one answers on the socket, and a broker that finds a
live one on its socket exits. Falling back to a per-ledger broker on a mismatch was
rejected: two brokers would each hand out the whole machine, which is the failure §10
exists to remove, and the warning would scroll past in a daemon log. A refusal is loud, has
its own exit code, and names the fix (`tracegate broker stop`, or
`TRACEGATE_BROKER_SCOPE=ledger` on purpose).

Pushes from the broker:
- `granted`, `queued`, `preempt`, `expired`; `reattached` answers a `reattach`.

### 5.3 MCP server (agents)

`tracegate mcp` speaks the Model Context Protocol over stdio.

**Read-only by default:**
- `queue_status`: capacity, running jobs, the queue with positions and ETAs;
- `explain_job`: why a job waits, what blocks it, and its reservation;
- `history`: recent events;
- `lane_mode`: Tracegate's effective mode per lane.

**`--allow-write` adds only:**
- `cancel_queued`: a queued job, never a running one.

Agents do their actual work with `tracegate lease -- …` in their own shell, so a lease
stays bound to the process that does the work. They coordinate by asking the broker
instead of messaging each other.

### 5.4 Advisor hook (models)

`broker.advisor` in the config names a command. When two or more jobs wait in the
**same priority tier**, the broker may ask it to order them (for example, risky PRs
first, or a fail-first order). The guardrails:
- It **may only permute jobs within a tier.** It never adds, removes, grants, preempts or
  touches a running job. Anything else in its answer is rejected and logged.
- **Cached** under `sha256(advisor ‖ input)`, so a replay never re-asks.
- **`shadow` by default:** the advice is logged as an `advice` event and not applied.
- **A timeout (10 s) or invalid output means no opinion**, and FIFO order stands.

## 6. Scheduling algorithm (pure, `src/broker/core.mjs`)

```
free   = capacity − Σ tokens of running top-level jobs
queue  = queued jobs by (priority desc, advisor rank, enqueue seq)
for job in queue:
  need = job.exclusive ? capacity : min(job.tokens, capacity)
  if fits(need, free) and (job.exclusive ⇒ nothing running) and not blockedByReservation(job):
      grant(job); free −= need
  elif no reservation yet:
      if preemptible victims with priority ≤ job.priority − 10 would free enough:
          preempt(victims, lowest first)          # they release; the job is granted next pass
      reservation = earliest time enough tokens free, from running jobs' est end times
blockedByReservation(j) = reservation exists and j is not preemptible
                          and (j.est unknown or now + j.est > reservation.at)
```

Duration estimates come from the client's `--est`, else from the p90 of past runs of
the same `(class, label)` in the event log.

With adaptive capacity (§9), `capacity` above is the **current cpu budget** and every fit also checks
the **memory budget** (§9). `need` is clamped to both, and an elastic job (`minTokens`)
is granted the widest width in `[minTokens, need]` that fits.

## 7. What was built

| Piece | Version | Notes |
|---|---|---|
| Scheduler, broker, `lease`, `queue`, `explain`, MCP read tools, advisor hook (shadow) | 0.2.0 | Regression tests reproduce F1, F2 and F3 and require them to resolve. |
| Adaptive capacity (§9) | 0.3.0 | |
| `observe` (I10): register work coordinated elsewhere, never waiting | 0.4.0 | The way to adopt the broker beside existing locks. |
| `observe --yield` (I11): an observed gate holds off preemptible work | 0.5.0 | |
| `lease --jobserver` | 0.5.0 | Tested through a real lease; not yet measured on a mixed workload with make ≥ 4.4. |
| One broker per machine (§10), the protocol handshake (§5.2), `lease --on-demand` (I12) | 0.11.0 | Each sabotage-witnessed in `test/broker.mjs`. |
| Leases survive a broker restart (I3, protocol 3) | next | Sabotage-witnessed in `test/broker.mjs` Part 5. |
| Nesting by process ancestry (I2) | next | Sabotage-witnessed in `test/broker.mjs` Part 5. |
| `<host>` pinned per machine (§10) | next | Sabotage-witnessed in `test/broker.mjs` Part 4. |
| Event-log rotation with checkpoints (I8) | next | Sabotage-witnessed in `test/broker.mjs` Parts 1 and 5. |
| Recurring night windows for deploys | — | The next phase (ROADMAP). On-demand leases will be exempt. |
| Footprint-partitioned trains | — | Waits for the Conductor's false-independence rate. |

Retiring the source project's eight mechanisms is that project's decision, one at a time,
on observe data.

## 8. Open questions

- [x] **Capacity:** cores, or measured? **Both (§9):** the configured
      capacity is the ceiling, and the broker narrows grants below it from measured
      load and memory. Work the broker cannot see is exactly what the samples measure.
- [ ] **Remote runners:** each machine has its own broker. The release bus (0.10.0)
      lets two machines see each other's trains and deploys, but it only warns; no
      broker schedules another machine's work.
- [x] **Broker restart:** a running lease survives a restart while its holder is the same
      process, and the wrapper reattaches (§5.2, protocol 3). A queued request asks again.

## 9. Adaptive capacity

**The question.** Can the broker size work to the machine as it is right now: how many
workers, and how much memory, given everything else that is running? And can one
configuration serve machines with very different hardware?

**What it does.** Every `sampleSeconds` (default 5) the broker samples the machine
(`src/broker/sampler.mjs`), asks a pure policy (`src/broker/adapt.mjs`) for two budgets,
and logs a `capacity` event when they change. The scheduler (§6) grants only what fits
both budgets.

| Budget | Computed from |
|---|---|
| **cpu** (tokens ≈ workers) | Configured capacity, minus busy cores that are not ours (measured busy cores minus the tokens we have granted). A thermal CPU speed limit scales it. Memory pressure `warn` caps it at half; `critical` caps it at the minimum. |
| **memory** (MB) | What our leases have reserved, plus available memory (the minimum over the hold window), minus a headroom, minus growth our running leases have reserved but not yet used. Under `critical` pressure, no new memory is granted. |

**The signals, per platform.**

| Signal | macOS | Linux | Elsewhere |
|---|---|---|---|
| Busy cores | `os.cpus()` tick deltas | same | same |
| Available memory | `vm_stat`: free + inactive + speculative + purgeable, times the page size it reports | `MemAvailable`, then the cgroup v2 limit minus usage if lower | `os.freemem()` |
| Pressure | `kern.memorystatus_vm_pressure_level` (the kernel's own verdict) | PSI `some avg10` (cgroup's file first): ≥ 5% warn, ≥ 20% critical | none |
| Swap-in rate | `vm_stat` Swapins × page size, in MB/s | `pswpin` × `getconf PAGESIZE` | none |
| Thermal | `pmset -g therm` CPU_Speed_Limit | none | none |
| Per-lease memory | `ps` process-tree RSS of the lease holder's pid | same | none |

A signal that cannot be read is ignored for itself alone. It is never guessed as
pressure or as headroom, and the decision's `why` names it.

**Why busy cores, not the load average.** MEASURED on the host project's Mac: the load
average read 10.3 on 8 cores while the processes used 5.6 cores between them. The macOS
load average counts threads waiting to run, so it would have granted 1 worker where 2
fit. The load average is only a fallback when there is no second reading.

**Different machines.** One committed config serves them all:
- **Every default is derived from the host.**
  - The capacity defaults to the host's cores; a Linux container's CPU quota counts.
  - The memory per token defaults to half of RAM per core, within 256–2048 MB.
  - The headroom defaults to 10% of RAM, within 1–8 GB.
  - Swap thresholds are in MB/s, so 16 KB and 4 KB pages read alike.
- **`"capacity"` may be a share** such as `"75%"`.
- **`"hosts": { "<host>": {…} }`** overrides any of it for one machine.
- **The broker's state is per host** (`$HOME/.tracegate/broker/<host>/`, or
  `<ledger>/broker/<host>/` with scope `ledger`), because what it learns (durations, memory
  per token) is a property of one machine, and a home directory or a ledger may sit on
  storage several machines share. `<host>` is pinned per machine (§10), so a host rename
  keeps the same directory.
- **The broker logs the hardware profile** (cores, performance cores, RAM, arch,
  container limits) in its start-up `capacity` event.

**I9 rules (each sabotage-witnessed).**
1. **A request is clamped to the current budgets,** exactly as it was always clamped to
   the configured capacity. It waits only for room, never for a width the machine
   cannot give.
2. **An elastic request is granted the most workers that fit.** `--min-tokens m`
   accepts any width from m to `--tokens`. This is the only way a worker count adapts:
   Vitest fixes its pool when it starts, and killing workers mid-run makes the false
   reds this project exists to avoid.
3. **Down at once, up slowly.** A lower budget applies on the next sample. A higher one
   must hold for `upHoldS` (default 30 s) and then rises one token per step. Memory is
   the minimum over that window, so a one-sample cache flush opens nothing.
4. **Shedding is for preemptible work only.** When the budget falls below what is
   running, or pressure is critical, preemptible leases (the daemon) are asked to
   yield, cheapest first. A gate is never stopped for load.
5. **Nothing new starts under critical memory pressure.** Found by the live test:
   without this rule, memory freed by a shed daemon was handed straight to the next
   grant.
6. **Starvation guard.** A job held back only by the budgets, with none of our work
   running (so nothing of ours will free room), runs anyway after `starvationS`
   (default 300 s). It runs at its narrowest and is flagged `contended`, which
   `tracegate run` prints as "a red here is not evidence". A busy machine therefore
   cannot hold a gate forever.
7. **Memory is learned.** Each release records the peak RSS of the job's process tree.
   The next run of that `(class, label)` reserves the p90 of past peaks per granted
   token, else its `--mem-per-token`, else the machine's default.
8. **The first budget is decided before the socket opens.** Found by the smoke test: a
   request that raced the first sample was granted the full configured capacity.
9. **Replayable.** `capacity` events (including the start-up reset) and `peakMB` on
   releases are in the event log. Replaying it reproduces every budget and grant
   without the samples (I8).

**Modes.** `"adaptive": {"mode": "on" | "shadow" | "off"}`, or
`TRACEGATE_BROKER_ADAPTIVE`. In `shadow` the budgets are computed and logged with
`applied: false` and change no grant, which is the way to measure a policy on a machine
before trusting it.

**Inspecting it.**
- `tracegate machine` prints this host's hardware, the latest reading, the budgets, the
  derived defaults, and each lease's measured memory.
- The MCP tool `machine_load` returns the same.
- `tracegate queue` and `explain` say when the machine, not another job, is what holds a
  job back.

**Not done (open).**
- [ ] **Performance vs efficiency cores.** `perfCores` is reported, but tokens count
      all cores alike. Measure whether a Vitest worker on an efficiency core
      lengthens the critical path enough to matter.
- [x] **A jobserver for tools that fork** (0.5c, v0.5.0): `lease --jobserver`. The
      mixed-workload measurement is still open (see §7).
- [ ] **Batch re-sizing.** A lane split into batches could be re-leased between batches
      and so follow the budget during a run, not just at its start.

## 10. One broker per machine

**The problem (MEASURED 2026-11-27).** The broker was keyed by its ledger: state in
`<ledger>/broker/<host>/`, a socket named by a hash of that directory. Each repo that
vendors Tracegate has its own ledger, so each ran its own broker, and each handed out the
whole machine. On one Mac, one repo's background daemon could not see another repo's gate,
started test batches beside other repos' gates 11 times in one day, and memory ran out.
I1 ("one queue") held per repo and failed for the machine, which is what it is for.

**The decision.** Scope `machine` is the default.

| | Machine scope (default) | Ledger scope (opt-out) |
|---|---|---|
| State | `$HOME/.tracegate/broker/<host>/` | `<ledger>/broker/<host>/` |
| Socket | `$TMPDIR/tracegate-m<uid>-<hash(host, uid, dir)>.sock` | `$TMPDIR/tracegate-<hash(dir)>.sock`, byte for byte as before |
| Sees | every repo of this user on this host | its own ledger |
| Set by | default | `TRACEGATE_BROKER_SCOPE=ledger` or `"broker": {"scope": "ledger"}` |

`TRACEGATE_BROKER_DIR` and `TRACEGATE_BROKER_SOCKET` still win over either scope. A socket
owned by another user is refused.

**`<host>` is pinned per machine.** A host name changes under a running machine: macOS
renames it (`MacBook-Pro-4`) when another on the network claims the name. Both the
directory and the socket used to follow it, so a rename started a second broker beside the
first, with a second queue. Now `<host>` is the name the machine had when its broker files
were first used, recorded in `<base>/.machines/<hash of the machine id>` (macOS
`IOPlatformUUID`, Linux `/etc/machine-id`, or `TRACEGATE_MACHINE_ID`; the id itself is
never written). Until a rename this is the current host name, so the directory and socket
are byte for byte what 0.11.x used. With no machine id it is the current host name, as
before. An explicit `TRACEGATE_HOST` wins over the pin (and writes none).

**Re-pinning after a rename**, to name the broker by the new host name: stop the broker
once its jobs end (`tracegate broker stop`), delete `<base>/.machines/`
(`~/.tracegate/broker/.machines/` in machine scope), and run anything that starts the
broker; it pins the current name. The old `<base>/<old name>/` directory holds the
learned durations: rename it to the new name first to keep them. Or set `TRACEGATE_HOST`
in every environment that uses the broker (shells, `daemon install`, `broker install`).

**One broker per directory.** `serve` takes `<dir>/broker.lock` (its pid and start time)
before it replays anything. A duplicate exits having written nothing; a lock whose holder
has exited, or whose pid was reused, is taken over. `broker.log`, when it is the broker's
stdout (a client-started broker), is rotated by size by the broker itself (copied to
`broker.log.1`, then truncated in place), at the event log's `maxMB`.

| After a rename | What happens |
|---|---|
| A current client, a current broker | Same directory, same socket: one queue |
| A current client; an older broker started under the NEW name | The client finds it on the socket named by the current host name, uses it, and warns, naming it. It starts nothing beside it; a current broker that starts and sees it there exits |
| An older client; a current broker | The broker also answers on the socket named by the current host name, so the older client joins its queue (`status` shows it as `legacySocket`). A rename *while* the broker runs is not followed: an older client then starts its own, as before. Upgrade the client |
| A home directory shared by machines whose clones share a machine id | They would share `<host>`; set `TRACEGATE_MACHINE_ID` per machine | The socket stays in the temp directory because of the
~104-byte limit on macOS; `daemon install` carries `TMPDIR` so a scheduled tick finds the
same socket as a shell.

**What stays per ledger.** Every `enqueue` carries the client's `ledger` and `repo`.
Durations and memory are keyed by `(class, label, ledger)`: two repos' `gate main` are
different jobs with different histories. A job with no ledger (an older client, or one
outside a repo) keys as `(class, label)`, as before, so an old log replays to the same
estimates (I8). `status`, `explain` and `tracegate queue` show the repo.

**One capacity per host.** Capacity, classes, adaptive policy and the advisor come from
the config of the repo whose client started the broker, and stay until it exits. The
alternatives:

| Option | Against | Verdict |
|---|---|---|
| The smallest capacity any client asks for | A client's config could shrink the machine for everyone, mid-run | Rejected |
| Re-read on every hello | The capacity would follow whichever repo spoke last; replay would need the configs | Rejected |
| **First to start wins, a mismatch warns** | Depends on start order | **Chosen**: the start-up `capacity` event records `startedBy`, so it is visible and replayable. Commit the same `broker` block (or a `"hosts"` entry) in each repo |

**Version skew.** Covered by the handshake (§5.2). A repo still on 0.10.x computes the old
socket name, so it keeps its own broker: no worse than before, and it joins once upgraded.

**Not done (open).**
- [ ] A repo that opts out (scope `ledger`) and one that does not still overcommit the
      machine between them. The machine broker could `observe` a ledger broker's jobs.
- [ ] Two users on one host each get a broker. Sharing across users would need a socket
      outside the per-user temp directory and a permission model.
