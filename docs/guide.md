# Tracegate guide

The [README](../README.md) gets you running. This is the reference.

- [Running a lane](#running-a-lane)
- [Configuration](#configuration)
- [How a decision is made](#how-a-decision-is-made)
- [The ledger and its commands](#the-ledger-and-its-commands)
- [Broker](#broker)
- [Agents: MCP and the Claude Code plugin](#agents-mcp-and-the-claude-code-plugin)
- [Daemon](#daemon)
- [Release bus](#release-bus)
- [Merge train](#merge-train)
- [Red Reader](#red-reader)
- [Conductor](#conductor)
- [Silence guard](#silence-guard)
- [Dependency changes](#dependency-changes)
- [Jest](#jest)
- [Plain Node tests](#plain-node-tests)
- [Attestation](#attestation)
- [Per-PR bar and roles](#per-pr-bar-and-roles)
- [Testing and releasing](#testing-and-releasing)

## Running a lane

```sh
npx tracegate run --lane api -- --maxWorkers=2    # arguments after -- go to the runner
```

`run` does the whole cycle:

1. Picks the mode: `TRACEGATE` or `TRACEGATE_<LANE>` if set, otherwise `auto`.
2. Selects the files to run.
3. Runs the tests with the recorder on.
4. Reports misses.
5. Re-runs each failing file alone (each miss always, others within `red.recheck`), and
   triages a miss `flake` if it passes alone.
6. Ingests the new footprints, unless HEAD moved during the run.
7. Records a full run if the whole lane ran green, or red only on files that each passed
   alone on a quiet machine (see [Full runs](#full-runs)). Any other red whole-lane run is
   logged as red.

The exit code is the runner's. If selection fails, the whole lane runs and nothing is
recorded.

The modes:

| Mode | What runs |
|---|---|
| `shadow` | Everything. The log says what could have been skipped. |
| `enforce` | What must run, plus a random audit sample of the rest. |
| `off` | Everything; nothing is recorded. |
| `auto` | `shadow` until the lane meets its entry bar, then `enforce`. Back to `shadow` after a miss, or when the last full run is over a day old. |

To wire it into a CI script yourself, use the three steps `run` wraps:

```sh
RUN=$(mktemp -d); HEAD0=$(git rev-parse HEAD)
npx tracegate select --lane api --run "$RUN"        # writes selected.txt and predict.json
( cd packages/api && TRACEGATE_RECORD="$RUN" TRACEGATE_LANE=api npx vitest run \
    --reporter=default --reporter=json --outputFile.json="$RUN/results.json" \
    $( [ "$(npx tracegate mode --lane api)" = enforce ] && cat "$RUN/selected.txt" ) )
npx tracegate report --lane api --run "$RUN"
npx tracegate ingest --lane api --run "$RUN" --expect-head "$HEAD0"
```

Under enforce with an empty `selected.txt`, skip the runner: given no files, Vitest runs
them all.

### Wiring the recorder by hand

`tracegate init --write` does this for you. Make the recorder the first setup file, and
only when a run asks for it:

```ts
// vitest.config.ts
export default defineConfig({
  test: {
    setupFiles: [...(process.env.TRACEGATE_RECORD ? ['tracegate-ci/vitest-setup'] : []), /* yours */],
  },
});
```

With `TRACEGATE_RECORD` unset, nothing is loaded.

## Configuration

`tracegate.config.json` at the repository root. A lane is one test project:

```json
{
  "lanes": {
    "api": { "dir": "packages/api", "src": "src", "globals": ["test/setup/"] },
    "web": { "dir": "packages/web", "src": "src", "entryBar": { "days": 1, "earlyAudit": 0.2 } }
  }
}
```

With no config file there is one lane, `default`, at the root with `src/`.

**Lane settings**

| Key | Default | Meaning |
|---|---|---|
| `dir` | `.` | The project directory, relative to the root. |
| `src` | `src` | Source directory inside `dir`. Modules here are tracked per function; anything else a test loads is tracked as a whole file. |
| `runner` | `vitest` | `vitest` or `jest`. |
| `globals` | — | Extra paths (relative to `dir`) whose change runs the whole lane. `*` matches within a path segment; a trailing `/` matches a directory. Add your setup-file directory here. |
| `rootGlobals` | — | The same, relative to the root. |
| `entryBar` | — | Override the bar for this lane (any of `days`, `verified`, `verifiedRuns`, `observations`). A shorter `days` lets it in early; `earlyAudit` is its audit rate until the default `days` would have passed. |
| `lockfile` | auto | The lockfile hashed into each footprint. Default: the first npm, pnpm or yarn lockfile in `dir`, then at the root. |
| `preSelect` | — | A command that may add files to an enforce selection. See below. |
| `keyedExtract` | — | A command that reads a table written as code. See [keyed inputs](#keyed-inputs). |
| `replayExclude` | `[]` | Test-file patterns `replay` must not list. |
| `startup` | — | The [start-up split](#the-start-up-split): `record`, `rule`, `keyed`, `kit`, `entries`, `bar`. |

Always global: in each lane `package.json`, lockfiles, `vitest.config.*`,
`vitest.workspace.*`, `vitest.setup.*`, `vite.config.*` and `tsconfig*.json`; at the root
`package.json`, lockfiles, `.nvmrc`, `.node-version`, `.tool-versions` and
`tracegate.config.json`.

**Repository settings**

| Key | Default | Meaning |
|---|---|---|
| `entryBar` | `{ "days": 14, "verified": 1000, "verifiedRuns": 10 }` | Enforce once this many predictions have been verified, on this many distinct commits, over this many days, with no untriaged miss. `observations` (runs, verified or not) is an optional extra floor. See [the entry bar](#the-entry-bar). |
| `audit` | `0.05` | Share of reusable verdicts re-run anyway, at random. |
| `missSuspendDays` | `14` | How long a miss suspends enforcement. |
| `maxAgeHours` | `72` | Footprints older than this are never reused. |
| `fullRunMaxHours` | `24` | A lane whose last complete [full run](#full-runs) is older runs whole. `0` turns this off. |
| `hostEnv` | — | An environment variable (or a list) to take this machine's [host name](#host-names) from, after `TRACEGATE_HOST`. |
| `keepPerTest` | `6` | Footprints kept per test file. |
| `ingestBudgetSeconds` | `300` | Ingest stops after this long. |
| `ledger` | `<git common dir>/tracegate` | Where the ledger lives. |
| `sync` | — | Default remote for `tracegate sync`. |
| `bus` | — | The [release bus](#release-bus) store. |
| `daemon` | — | [Daemon](#daemon) settings. |
| `pr` | — | The [per-PR bar](../README.md#per-pr-bar-tracegate-pr): `base`, `alwaysRun`, `commands`, `mustRun`. |
| `roles` | — | The [role](../README.md#roles) store and per-role settings. The [pool and deploy targets](#deploy-targets) live in the same store. |
| `prune` | `{ "auto": true, "maxMB": 1024, "graceMinutes": 60, "everyHours": 6 }` | [Pruning](#pruning-the-cache) the ledger's cache. `keepHours` defaults to `maxAgeHours`. |
| `broker`, `red`, `conductor`, `silence`, `deps` | — | See each section. |

Environment overrides: `TRACEGATE_LEDGER`, `TRACEGATE_MAX_AGE_HOURS`,
`TRACEGATE_INGEST_BUDGET_S`, `TRACEGATE_CONFIG` (another config file), `TRACEGATE_ROOT`
(the repository to work on), `TRACEGATE_HOST` (the [host name](#host-names) in log file names),
`TRACEGATE_PRUNE=off` (no automatic pruning).

### Full runs

A lane in `auto` runs whole (`shadow`) when its last complete full run is more than
`fullRunMaxHours` old, so the miss sweep over every reusable verdict happens at least that
often. A whole-lane run at exactly HEAD's tree counts as complete when:

- every file passed; or
- every file that failed was re-run alone at the same tree by the run's own re-check, and
  **passed**, on a machine shown to be quiet: every failing file's class is
  `unexplained-pass-alone` (see [Solo re-checks](#solo-re-checks-and-the-bisect-verdict)).

Such a red run still swept every reusable verdict: the files that passed were checked, and
the files that failed lose their footprints, so they run in every later gate until they
pass. The run stays red, nothing is triaged a flake, and `full-<host>.tsv` lists the files
in its `flaky` column. Without this rule one flaky file that failed every full run kept the
lane out of `enforce` for good (measured in one adopter: 67 hours with no full run counted,
each gate about 2 hours instead of 9–25 minutes).

A red run never counts when any failing file is `real` (fails alone too) or `unchecked` (the
re-check cap, budget or a timeout), when the machine was contended (`load`), when no
failing file was recorded (a crash), when the silence guard made it red, or when a file
reported no result. Each of those is logged in `fullred-<host>.tsv`. After two in a row,
`tracegate status` and the gate's "running the FULL lane" line say so:
`N consecutive full runs red since <date>; enforce held off; failing: <files>`.

A gate that runs the lane itself, rather than through `tracegate run`, records a red full
run with `tracegate full-done --lane <l> --packet <id>`, passing the run's red packet. It
applies the same rule; a packet that fails it is logged red, and the command exits 1.

### Host names

The per-host logs (`full-<host>.tsv`, `misses-<host>.tsv`, `shadow-<host>.tsv`, …) are
named by this machine's host name, taken from, in order:

1. `TRACEGATE_HOST`;
2. the first set variable that the config's `hostEnv` names, for a host name the adopter
   already pins elsewhere (for example `"hostEnv": "MY_BUS_HOST"`);
3. `os.hostname()` without its domain suffix.

The OS name alone is not stable: macOS renames a machine on a network name clash
("MacBook-Pro-2" one day, "Mac" the next), which splits one machine's history across two
names. `tracegate status` prints the name and its source, and warns
`ledger has history under other host names: …` when the current name has no history but
another has, or when another name is this machine's own: one it wrote under before
(`machines/` in the ledger), or any other name when the config sets no `sync`. The broker
keeps its own pinned name ([below](#one-broker-for-the-machine)); only `TRACEGATE_HOST`
overrides that, because a process started without a `hostEnv` variable would otherwise
start a second broker.

### The entry bar

A lane in `auto` enforces once all of these hold, re-checked on every run:

- **Verified predictions ≥ `verified` (1000).** A verified prediction is a file the
  predictor said could reuse its verdict that then ran and reported passed or failed, so
  the prediction was checked against a real result. In shadow that is every reusable file
  that ran; under enforce, the audit sample. A run that predicted nothing reusable, or
  whose predicted files never reported (a crash, a file filter passed to the runner),
  verifies nothing however many runs there are. Don't read 0 misses in 1000 as a
  0.3% bound on the miss rate: predictions made on one commit share its footprints and
  its change, so they are correlated, not 1000 independent trials.
- **On ≥ `verifiedRuns` (10) distinct commits.** This floor is the real evidence. Many
  predictions from one change are one sample of the footprints; re-running the same
  commit adds none.
- **Over ≥ `days` (14) days**, from the lane's first observation.
- **No untriaged miss** in the last `missSuspendDays`.
- **≥ `observations` runs**, only if you set it. It was the whole bar up to v0.11.1
  (20 runs); it is no longer a default.

Runs on a degraded seam are not counted. `tracegate status` and `tracegate savings
--json` show the verified count and the commits next to the run count.

**Logs from v0.11.1 and earlier.** Their `shadow-*.tsv` rows have no `verified` column.
They are read as they are, never rewritten: a missing value is taken as `reusable` for a
shadow row and `audited` for an enforce row (the count `report-card` already used). Such
a row can't say whether its files reported, so it may over-count a crashed run; rows
written since then record the true count. A lane that already ran under enforce (an
enforce row after its last counted miss) keeps the old bar, 20 runs over `days`, as long
as it has at least one verified prediction. A miss ends that, and it then needs the
verified bar like any other lane. `status` says "on the run-count bar it entered on".

### The pre-select hook

`lanes.<l>.preSelect` names a command. Under enforce it gets
`{ lane, head, tree, files, selected, reused }` as JSON on stdin and prints test files that
must run too, one repo path per line. It can only add files. A hook that fails, takes more
than 120 seconds, or names a file that isn't a test of the lane makes the whole lane run.

## How a decision is made

A footprint recorded at commit C lets a test reuse its verdict on tree H when all of these
hold:

- same footprint format, Node version and lockfile (or a lockfile change the
  [dependency rule](#dependency-changes) covers);
- the footprint is under 72 hours old, and C still exists;
- nothing changed between C and H in: a global input, the test file, a non-source module
  it loaded, a function it executed, a constant its code names, a top-level statement of a
  module it loaded, a module that couldn't be mapped, or a path it read or listed.

Changes are attributed per character to their owner: the innermost function, or the kind
of top-level statement. Type-only edits are ignored. Adding, removing or changing a value
import counts as a change. A plain-data `const` is a constant, and anything else is top
level. An anonymous callback is keyed by its callee and first
string argument, so each route handler is its own key.

**Uncommitted changes count.** If tracked files are edited, H is the working tree.
`select` snapshots it with `git stash create`, which writes no ref and no stash entry. A
run on uncommitted changes records no footprints, no full run and no attestation
evidence, because none of those could name a commit that was tested.

**A test that runs `git` on the repository** (`git log`, `git show`, a check of commit
messages) depends on its history, which no file read shows. The recorder notes when a test
runs `git` in the repository, through any `child_process` call, and such a test runs again
after every new commit. `git` run in a test's own temporary repository doesn't count.

**A test that runs any other process** (`node scripts/check.mjs`, a CLI it builds, a helper
it forks) depends on whatever that process reads and runs, and the recorder can't see into
another process. So such a test is opaque: it is reused only at the commit it was recorded
on, and runs after any change. A call counts when the test or repository code makes it,
including through a library such as `execa`. The runner's own tooling spawning a service
from `node_modules` doesn't count. A footprint recorded before 0.10.6 has no answer, so it
is treated as opaque too.

**What a footprint can't see:** environment variables, the clock (hence the 72-hour
limit), the network. The random audit and the daily full run are
the backstops, and a miss from either suspends the lane.

**If the runner moves the recorder's seam** (after a Vitest upgrade, say), modules come
back unmapped. A change to an unmapped module always means "run", so selection stays safe
but gets coarse. `ingest` prints the unmapped share and warns above 5%. It also records it
per lane (`seam-<host>.tsv`), so `tracegate status` and the MCP `lane_mode` tool show
`seam: DEGRADED (N% unmapped)` until a mapped run comes back. A degraded run doesn't count
as an entry-bar observation, because its coarse predictions say nothing about how the
lane would select once enforcing. The gate itself never fails over it: SAFE is still a
correct gate, just a slower one.

### Keyed inputs

A data file a test reads is an input as a whole: any edit runs every test that read it.
If your test helpers serve a table by key, such as an i18n catalog behind `t()`, report
the keys instead:

```js
import { recordKeyRead } from 'tracegate-ci/recorder';
const t = (key) => { recordKeyRead('src/locales/en.json', key); return messages[key]; };
```

An edit to that file then re-runs only the tests that read a key whose value changed.

- A key is looked up as a property name first (so `greet.hello` works as a flat key), then
  as a dotted path.
- Report `*` for a test that reads the whole table.
- JSON is compared directly. A table written as code (`export const messages = { … }`)
  needs the lane's `keyedExtract` command: it gets the file on stdin and prints the values
  as one JSON object. Without one, the file is a plain whole-file input.
- In a code table, only edits to the data are narrowed. An edit to its code follows the
  normal module rule. An extractor that fails counts as a change.
- A test that imports the JSON itself, or records no keys for it, keeps the whole-file
  rule.

Report only the reads your helpers make for the test. A test that reads the whole file
with `fs` can't be told apart.

### When a lane reuses little

Every `select` and `run` prints why files must run, top reasons first, and appends the
same counts to `reasons-<host>.tsv` in the ledger. Read that line before deciding that
reuse doesn't work for a lane. Two causes were measured on one large backend lane (about
3,650 test files, December 2026):

- **Many tests load one composition root.** A test that boots the whole application
  loads every module the application imports. A changed value import or top-level
  statement in any of them is then a change to something each of those tests loaded, so
  all of them run.
  - About 2,000 of that lane's tests boot the app. Trains that touched a feature module
    reused about 3% of the lane. One train with a narrow change needed 70 files.
  - An edit inside a function body stays narrow: only the tests that executed it run.
  - `tracegate replay --drop <regex>` re-decides a past run without the causes you name.
    Use it to measure what a cause costs before you restructure tests around it.
  - What narrows it is fewer tests loading everything: a boot helper that takes the
    features a test needs, or registration read from data instead of static imports.
- **The early audit rate is a floor.** With `entryBar.earlyAudit: 0.2`, a fifth of the
  reusable files run on every enforce run until the default `days` have passed. On that
  lane it was about 750 audited files beside 70 needed ones, and the audits were most of
  a 25-minute run. After `days` the rate is `audit` (0.05).

Neither is a wrong decision by the predictor. On a machine with little memory, a low
reuse share means most runs are close to a full run; see the
[first-lane recipe](recipes/first-lane.md) for getting a red early there.

### The start-up split

For the composition-root case above there is a second selection rule, off unless a lane
has a `startup` block. It judges a test by what it depended on AFTER start-up, so a
change that only start-up code saw can keep the test's verdict. It runs beside today's
rule and logs what it would have done; it selects only once it has earned that on its
own bar.

```json
"api": {
  "dir": "packages/api",
  "startup": {
    "record": true,
    "keyed": ["contracts/*.ts"],
    "kit": "listRoutes\\(|registry\\.all\\(",
    "entries": { "data/manifest.json": { "section": "packs", "files": "packs/" } }
  }
}
```

**Recording.** With `record` (or `TRACEGATE_PHASES=1`) each footprint also says which
functions, reads and entries happened only during start-up. The recorder then uses call
counts, which cost more (about 12% on one large lane). Start-up is:

- module import, up to the end of the test file's import (`vitest-setup` passes
  `beforeAll` for that mark). App source evaluated then counts as start-up; test files and
  helpers do not;
- your app's boot function, if it calls `globalThis.__tracegateBoot?.('start')` on entry and
  `globalThis.__tracegateBoot?.('end', app)` on return. Both are no-ops without the
  recorder.

To compare boots, install the recorder yourself with a `bootDigest(app)` that returns a
string standing for what the boot built (registered routes, stores, features), and
`bootDigestFile`, the module that computes it:

```js
import { afterAll, beforeAll, expect } from 'vitest';
import { laneTarget } from 'tracegate-ci/config';
import { installRecorder } from 'tracegate-ci/recorder';
import { bootDigest } from './bootDigest';
await installRecorder({ afterAll, beforeAll, expect, ...laneTarget(), bootDigest, bootDigestFile: 'test/setup/bootDigest.ts' });
```

**Entries.** Where app code consults one entry of something start-up built, it can say so:
`globalThis.__tracegateEntry?.(source, key)`. `source` is a repo path for a data file
start-up parsed, or any name for another registry; `key` is the entry, and `*` means it
read them all. Only entries read after start-up count.

**The rule** (`decideStartup`). It is today's rule, except:

- A change the test saw only through start-up is absorbed. The verdict is reused only
  when the boot digest at the tree under test equals the recorded one: pass it as
  `select --boot-digest <d>` or `run --boot-digest <d>` (or `TRACEGATE_BOOT_DIGEST`).
  Without one, or with another one, the test runs.
- `keyed` paths outside `src` (root-relative globs) are judged per function, like `src`.
  Plain tests outside `src` stay whole files.
- A file in `entries` read only during start-up is judged by the entries the test read
  after start-up. A change outside the entry's `section` touches every entry. With
  `files`, a change to `packs/<name>/…` touches entry `<name>`.
- A test that read any other entry source after start-up runs on any absorbed change.
- Tests whose source matches `kit` (whole-app tests that list a registry) keep today's
  rule: no per-entry accessor shows which entries they read.

**Its own bar.** `select` stores the split's decisions beside today's in `predict.json`,
and `report` appends a row to `startup-shadow-<host>.tsv`. A file the split skipped, or
would have, that then failed is its would-be miss: it goes to `startup-misses-<host>.tsv`,
`tracegate run` re-runs it alone, and triages it `flake` (passed alone) or `hole` (failed
again). `rule` decides when the split selects:

| `rule` | Selects |
|---|---|
| `off` | never; nothing is computed |
| `shadow` (default) | never; computed and logged beside today's rule |
| `auto` | when the lane enforces and the split's own bar is met |
| `enforce` | whenever the lane enforces |

`TRACEGATE_STARTUP` overrides `rule`. The split's bar (`bar`, or the repository-wide
`startupBar`) is stricter than a lane's: 10 runs (`observations`) over 7 days in which at
least half the files (`phasedMin`) were judged on a split footprint, and no miss of its
own in the last `missSuspendDays`, whatever the lane's miss policy. Only a `flake` triage
lifts one. While it selects, its reuses are audited at the stricter of the lane's rate
and its own: `earlyAudit` (0.2) until the lane's default `days` would have passed, never
below `auditFloor` (0.1). Today's decisions stay in `predict.json` as `today`.

Known gaps, which is why `shadow` is the default. The split cannot see:

- a constant read through an accessor that start-up wrapped;
- environment variables read after start-up;
- a whole-app test that `kit` does not match.

Read your would-be misses before turning on `auto`.

**Warm workers.** With `isolate: false` a worker evaluates each module once for all its
files, so a later file's starting state includes what earlier files loaded and ran. Set
`TRACEGATE_WARM=1` (or pass `warm: true`) in such a worker. Each footprint then also
carries everything earlier files of the worker recorded, a superset. Under the split,
that inherited state counts as test phase, never start-up. If one file's recording is
lost (its coverage did not settle within `TRACEGATE_TAKE_BUDGET_MS`, default 20 000, or
its `afterAll` never ran), every later file of that worker records no footprint and runs
next time.

## The ledger and its commands

The ledger is `$(git rev-parse --git-common-dir)/tracegate/`, shared by every worktree.

- `fp/` and `blobs/` are a cache. Deleting them is safe; it only costs predictions.
  `tracegate prune` keeps them bounded (below).
- The `*.tsv` logs are the evidence, one file per machine. Don't delete them: the entry bar
  reads them.

```sh
npx tracegate status                       # mode, entry bar and ledger per lane
npx tracegate savings [--json]             # what reuse would have saved, from the first run
npx tracegate report-card [--json] [--redact] [--out file]
npx tracegate mode --lane api              # off | shadow | enforce
npx tracegate triage --lane api --file <test> --verdict flake|hole [--head <sha12>]
npx tracegate replay --lane api --head <commit> --at <time> [--drop <regex>]
npx tracegate full-done --lane api [--packet <red packet id>]
npx tracegate sync --remote user@host:/abs/path/.git/tracegate
npx tracegate prune [--dry-run] [--json]  # bound the cache; never the logs
```

- **triage.** `hole` means the footprint missed an input: a recorder bug. `flake` means the
  test fails on its own. `--head` takes the first 12 characters of the commit, as the miss
  log records it; without it, every logged miss of that file is triaged. Only `flake` lifts a suspension. A test that passes when re-run
  alone isn't proven a flake: read the failure first.
  **Caution:** a blanket `flake` verdict (no `--head`) also marks every OLDER miss of that
  file a flake, so it lifts a real hole recorded earlier too. Pass `--head` unless you have
  read each logged miss of that file.
- **savings** works from the shadow log, so it has numbers from the first run. A miss is
  never counted as a saving.
- **report-card** publishes the miss rate per checked verdict and per run, with 95% Wilson
  intervals, the triage of each miss, the longest a hole could have gone unnoticed, and the
  audit cost. `--redact` replaces test paths, commit prefixes and the host with
  `[redacted]`, for a private project's card. See [evidence/](evidence/).
- **replay** re-decides a past run offline, with only the footprints recorded before it,
  optionally with some causes removed. It changes nothing in the ledger.
- **sync** exchanges the ledger with another machine, over rsync or through a `gs://`
  prefix. Footprints and packets are merged, and each machine sends its own logs. The
  train queue and the daemon log stay on their machine.
  - **A verdict is reused only on the platform it was proven on.** A footprint records
    its `process.platform` and `process.arch` beside the Node version. A footprint from
    another OS or CPU is never reused, because native bindings in `node_modules`
    (esbuild, rollup, sharp, …) differ and no footprint records them. A synced footprint
    that names no platform never counts as this machine's. One this host recorded
    by 0.12.0 or earlier still does.
  - **One sync of a ledger runs at a time** (`sync-<host>.lock`).
  - **Each transfer is bounded** by `TRACEGATE_SYNC_TIMEOUT_S` (default 1800).

### Pruning the cache

Without pruning, `fp/` and `blobs/` only grow: every ingest adds blobs, and a blob stays
after the last footprint naming it is gone. `tracegate prune` removes:

- footprints older than the reuse window (`maxAgeHours`, 72 h; the predictor never reuses
  one older), and footprints of another footprint version (never reused either);
- if the cache is still over `prune.maxMB` (default 1024), the oldest footprints inside the
  window until it fits. That costs predictions, never correctness. `"maxMB": 0` turns the
  cap off;
- blobs that no remaining footprint names, and temp files a dead writer left.

It never lists anything else: not the `*.tsv` and `*.jsonl` logs, not the `red/` and
`deps/` packets, not config, locks, the broker directory or `daemon.log`.

```sh
npx tracegate prune --dry-run            # what would go, and how many bytes
npx tracegate prune                      # do it
npx tracegate prune --keep-hours 24 --max-mb 500 --json
```

It is safe while gates in other worktrees ingest. Nothing younger than `graceMinutes`
(default 60, longer than an ingest's whole time budget) is removed, and an ingest that
names an existing blob again refreshes its mtime first. Each file is checked again just
before it goes, and directories are never removed. If a race still slips through, it can
only remove cache: a footprint whose blob is missing makes its test run. One prune runs per
machine at a time.

It also runs by itself, at most once every `prune.everyHours` (6) per machine: after
ingest in `tracegate run`, within a 5-second budget, and at the end of each idle
[daemon](#daemon) tick, within 60 seconds. A pass that runs out of time removes only the
old footprints it has already seen, and leaves blobs and the cap for the next pass.
`"prune": { "auto": false }` or `TRACEGATE_PRUNE=off` turns that off. If you call
`select`, `report` and `ingest` yourself instead of `tracegate run`, call
`tracegate prune --auto` after ingest to get the same throttled pass.

`sync` merges the cache as a union, so a remote that hasn't pruned sends pruned files
back. They keep their old mtimes, and the next prune removes them again. `replay` of a run
older than the window finds fewer footprints once they are pruned.

## Broker

One process hands out the machine's capacity to everything that wants it: gates, trains,
the daemon, measurements, deploy builds, and each agent's test runs.

```sh
tracegate lease --class gate --tokens 4 --est 900 --label "gate api" -- npm run ci
tracegate lease --class measure --exclusive -- ./bench.sh       # waits for the machine to itself
tracegate lease --class daemon --tokens 2 --requeue -- tracegate run --lane api
tracegate queue            # who holds what, and who waits
tracegate explain j42      # why j42 waits, and when it starts
tracegate history --n 50   # recent broker events
tracegate broker stop      # stop the broker (`broker serve` runs one in the foreground)
```

- There is one broker per machine (and user), shared by every repo on it. A daemon in one
  repo yields to a gate in another. `tracegate queue` shows which repo each job is from.
- The first `lease` starts the broker. It stops after 30 idle minutes, unless it is
  [installed as a service](#as-a-service).
- The command gets `TRACEGATE_TOKENS` and `VITEST_MAX_WORKERS` set to its grant, and
  `TRACEGATE_CONTENDED=1` if it started on a busy machine.
- A lease taken inside another lease runs at once, within the parent's tokens.
- A lease ends when its process ends, even on SIGKILL. There are no stale locks.

| Class | Priority | Preemptible |
|---|---|---|
| `deploy` | 70 | no |
| `gate`, `train`, `measure` | 50 | no |
| `pr` | 40 | no |
| `adhoc` | 30 | no |
| `daemon` | 10 | yes |

```json
{ "broker": { "capacity": 8, "idleMinutes": 30, "classes": { "adhoc": { "priority": 35 } }, "log": { "maxMB": 16, "keep": 2 } } }
```

A broker restart keeps the leases of holders that are still running, and `tracegate lease`
reattaches to them.

A holder that is alive but stuck keeps its lease. End it yourself:
`tracegate broker release <job id> --force` (ids from `tracegate queue`). The broker logs
who asked and the holder's pid.

A lease asked for from inside another lease's process tree runs inside it, even when
`TRACEGATE_LEASE` was lost on the way.

`log` bounds the broker's event log: past `maxMB` it is rotated to `events.jsonl.1`,
keeping `keep` old files, and the new file starts with a checkpoint of everything learned
so far (`TRACEGATE_BROKER_LOG_MAX_MB`, `TRACEGATE_BROKER_LOG_KEEP`). `broker.log` keeps one
rotated copy at the same size; the broker rotates it itself while it runs.

### One broker for the machine

- The broker's state is `$HOME/.tracegate/broker/<host>/`, and its socket is in the temp
  directory, named by your user id and the host. `<host>` is the name the machine had when
  the broker first ran there, pinned by the machine's id, so a host rename (macOS does this
  on a network name clash) does not start a second broker. Set `TRACEGATE_MACHINE_ID` where
  the platform has no id, or where cloned machines share one. An explicit `TRACEGATE_HOST`
  wins over the pinned name. To re-pin after a rename: `tracegate broker stop`, delete
  `~/.tracegate/broker/.machines/` (rename `~/.tracegate/broker/<old>/` to the new name to
  keep what it learned), and the next broker pins the current name.
- Each job carries its repo's ledger. Durations and memory are learned per repo, so two
  repos' `gate main` don't share an estimate.
- **One capacity per host.** The first broker to start uses its repo's config (capacity,
  classes, adaptive, advisor) until it exits. A repo whose config gives a different
  capacity gets a warning naming the repo that started it. Put the same `broker` block,
  or a `"hosts"` entry, in every repo you use on one machine.
- `TRACEGATE_BROKER_SCOPE=ledger`, or `"broker": { "scope": "ledger" }`, gives a repo a
  broker of its own, as in 0.10.x. It then sees only its own ledger's work, and both
  brokers hand out the whole machine. `TRACEGATE_BROKER_DIR` and `TRACEGATE_BROKER_SOCKET`
  still pick a broker explicitly.
- **Mixed versions.** Clients and brokers shake hands on a protocol number. A plain lease
  runs on an older broker, with a warning. `--on-demand` on an older broker exits 76
  without running the command. No client ever starts a second broker beside a live one.
  A repo still on 0.10.x keeps its own per-ledger broker until it upgrades.

### As a service

```sh
tracegate broker install             # launchd agent (macOS) or systemd --user service (Linux)
tracegate broker install --print     # show the file instead of writing it
tracegate broker status [--json]     # installed?, loaded?, and the broker on the socket
tracegate broker uninstall
```

Installed, the broker starts at login, never stops when idle
(`TRACEGATE_BROKER_IDLE_MIN=0`), and is restarted within a minute if it stops. So
`tracegate broker stop` restarts it with the installed code, and `uninstall` is how to stop
it for good. Everything is per user: `~/Library/LaunchAgents/` or `~/.config/systemd/user/`,
no sudo. Other platforms get a clear "unsupported"; run `tracegate broker serve` from your
own service manager there.

- **Which broker.** The default machine broker is `dev.tracegate.broker`. A ledger-scoped
  broker, or one at an explicit `TRACEGATE_BROKER_DIR` or `TRACEGATE_BROKER_SOCKET`, gets
  its own unit, named by its socket.
- **Which config.** The service runs in the repo you install it from, so that repo's
  `broker` block is the one in force.
- **What it carries.** Like `daemon install`, it writes `TRACEGATE_CONFIG`,
  `TRACEGATE_LEDGER`, the broker's directory, socket and scope, `TMPDIR`, `TRACEGATE_HOST`
  and `PATH`, as set when you run it, into the unit. A broker started under another host
  name or temp dir listens where your clients never look.
- **Idempotent.** Installing again with nothing changed does nothing. A changed unit (a new
  Node path, say) is rewritten and reloaded. Re-run `install` after moving Node or the
  package.
- **Where it runs from.** Install it from a copy that stays put, in the project's
  `node_modules` or a global install, not an `npx` cache, which npm may clear.
  `--no-load` writes the unit without loading it.

### On demand

```sh
tracegate lease --class deploy --on-demand -- ./deploy.sh    # a deploy someone asked for, now
```

An on-demand lease goes ahead of every queued job. Preemptible work (the daemon) stops at
once and doesn't start again until it ends. It never stops a running gate: it waits for
the gate to release, then starts first. When deploys are allowed to run is up to your own
scripts.

### Adaptive capacity

The broker sizes work to the machine as it is right now:

```sh
tracegate lease --class gate --tokens 8 --min-tokens 2 -- tracegate run --lane api
tracegate machine          # hardware, the latest reading, and the current budgets
```

- Every 5 seconds it computes a CPU budget (capacity minus cores busy with work it doesn't
  run, scaled down by heat and memory pressure) and a memory budget.
- Budgets drop at once and recover slowly, because contention produces reds that look like
  bugs.
- Memory per job is learned from each job's measured peak, or declared with
  `--mem-per-token`.
- Under memory pressure, only preemptible work is stopped. A gate never is.
- A job held back only by other people's load starts anyway after 5 minutes, marked
  contended.
- Defaults come from each machine's cores and RAM, container limits included. Override one
  machine under `"hosts"`, and try a policy first with `"mode": "shadow"`.

```json
{ "broker": { "capacity": "75%", "adaptive": { "mode": "on", "upHoldS": 30, "starvationS": 300 },
              "hosts": { "ci-runner-1": { "capacity": 32 } } } }
```

**Memory decides the width on a small machine.** An 8 GB laptop whose test workers peak
near 1.2 GB each ran a lane at 2 workers of the 7 its cores allow, and the full lane took
97 to 108 minutes. A browser and idle agent sessions held about 2.8 GB there, which is
more than a third worker needs. `tracegate machine` shows the memory budget; close what
holds memory before a long gate, because selection can't shorten a run that must be full.

The design and the per-platform signals are in [design/broker.md](design/broker.md).

### Adopting it beside existing locks

If your scripts already coordinate some other way, let the broker watch first:

```sh
tracegate observe --class gate --tokens 7 --label "gate" --watch-pid $$ &   # never waits
tracegate observed         # who would have waited, behind whom
```

An observed job is granted at once, and the broker records whether it would have waited.
After a week of that, you can retire the old mechanisms one at a time. Register gates with
`observe --yield` and the broker also stops preemptible work while they run.

### Make jobserver

`lease --jobserver` gives a lease of N tokens a jobserver with N − 1 tokens
(`MAKEFLAGS=-jN --jobserver-auth=fifo:…`), so make, Ninja and cargo stay inside the grant.

### Advisor hook

`broker.advisor.command` gets the jobs waiting in one priority tier on stdin and may return
a new order for them. Anything other than an exact reordering of that tier is rejected. The
default mode is `shadow`, which logs the advice without applying it. The advisor can never
grant, preempt, add or remove a job.

## Agents: MCP and the Claude Code plugin

`tracegate mcp` is an MCP server over stdio.

- Read tools: `queue_status`, `explain_job`, `history`, `machine_load`, `lane_mode`,
  `red_runs`, `read_red`, `red_verdict`, `deps_runs`, `read_deps`, `savings`, `report_card`,
  `train_status`, `bus_status`, `fleet_status`.
- With `--allow-write`: `cancel_queued` (queued jobs only), `annotate_red` and
  `annotate_deps` (opinions that can only make things stricter), and `train_add`.

```sh
claude mcp add tracegate -- npx tracegate mcp
```

The Claude Code plugin (`/plugin marketplace add davidscotttufts/tracegate-ci`) bundles the
server, the `red-reader` and `deps-oracle` subagents, two skills, and a hook. In a
repository with a `tracegate.config.json`, the hook blocks a bare `vitest` or `npm test`
run outside a broker lease and names the command to use instead, so agents' test runs
queue with everything else. It also blocks agents from running `triage` and
`silence allow`. `TRACEGATE_HOOK=off` turns it off.

## Daemon

`tracegate daemon tick` is one pass of background work, run every 20 minutes:

- **At night**, it runs any lane whose last full run is older than `fullRunMaxHours`, at
  the target branch's tip. The daily full run then doesn't land on someone's gate.
- **For the merge train**, it runs each queued PR once at its pinned commit. When the train
  gates the merge later, only what the merge changed has to run.
- **When it's idle**, it [prunes the ledger's cache](#pruning-the-cache).

Each piece runs in a throwaway worktree under a preemptible `daemon` lease. If a gate needs
the machine, the piece stops, is logged `yielded`, and runs on a later tick. A piece that
ran, green or red, doesn't run again at the same commit: a pre-gated PR never does, and a
full lane not within the same `fullRunMaxHours`. A piece whose lockfile differs from the
installed packages is skipped, because the worktree borrows your `node_modules`.

```sh
npx tracegate daemon status            # installed?, the next tick's plan, recent pieces
npx tracegate daemon tick --dry-run
npx tracegate daemon install           # launchd agent (macOS) or systemd user timer (Linux)
npx tracegate daemon install --init cron   # Linux: a crontab line instead of the timer
npx tracegate daemon install --print   # show the files instead of writing them
npx tracegate daemon uninstall
```

Settings: `"daemon": { "window": "1-6", "target": "main", "pregate": true, "tokens": 2,
"every": 20, "timeoutMin": 120 }`. `window` is local hours. `target` is a local branch or,
when there is none by that name, a remote-tracking one: use `"origin/main"` in a checkout
whose local `main` isn't kept current.

On Linux, `install` picks the scheduler it can use:
- **systemd is PID 1 and the user has a `systemd --user` manager:** the timer. When
  lingering is off, `install` says so, since the timer then runs only while you are
  logged in (`sudo loginctl enable-linger <user>`).
- **systemd is PID 1 but there is no user manager:** one marked crontab line.
- **systemd is not PID 1** (WSL2 by default): `install` refuses, installs nothing, and
  shows how to turn systemd on in `/etc/wsl.conf`.
- **`--init systemd|cron`** overrides the choice.

Unit values are quoted for systemd: `%` is doubled everywhere, and `$` is doubled in
`ExecStart`.

A `TRACEGATE_CONFIG` inside the repository is read from the worktree, at the piece's commit.
`install` writes `TRACEGATE_CONFIG`, `TRACEGATE_LEDGER`, `TRACEGATE_BROKER_DIR`,
`TRACEGATE_BROKER_SOCKET`, `TRACEGATE_BROKER_SCOPE` and `TMPDIR`, as set when you run it,
into the launchd or systemd unit, because the scheduler starts ticks with no environment of
its own. Each config gets its own unit. Every repo on the machine shares one broker, so a
piece yields to any repo's gate. With `TRACEGATE_BROKER_SCOPE=ledger` it yields only to
gates on its own ledger.

## Release bus

The broker sees one machine. When two machines work on the same repository, each can start
a train or a deploy while the other's is running. The bus is a small shared record both
can read:

```json
{ "bus": "gs://my-bucket/tracegate" }
```

- `tracegate train run` holds a lease while it runs and posts start and end events.
  Scripts can do the same: `tracegate bus claim --kind deploy` prints a lease id, and
  `tracegate bus release <id> --result ok` ends it.
- Before gating, a train prints a warning for each live lease another machine holds, and
  carries on. The bus never makes anything wait.
- A lease lasts about twice its kind's typical run. After that it shows as stale and is
  ignored, so a crashed run or a closed laptop leaves nothing stuck.
- Writes use compare-and-swap on the record's generation, not a lock. If the bus can't be
  reached within 10 seconds, the command prints `bus: unavailable` and continues.
- `tracegate bus note --text "…"` leaves a message for the other machine's sessions.
  Anything that looks like a credential is refused.
- `tracegate bus status` shows both machines. Agents use the `bus_status` tool.
- When the bus can't be reached, a claim, release or note is kept in a local outbox
  (`<ledger>/bus-outbox`, or `TRACEGATE_BUS_OUTBOX`) with its original time. The next bus
  command on that machine sends the queue first, oldest first, before its own work. So a lease
  end kept during an outage lands before the same machine's next lease. Event names are
  create-only, so a resend never posts twice. A queued claim still returns its lease id.
  Refusals, such as a note that looks like a credential, are never queued. `bus status` says
  how many messages are waiting.
- `tracegate bus status` also lists each host's newest sign of life: an event, a lease, a
  deploy listener's `presence/<host>.json` (written at most every 5 minutes), or files in an
  outside presence location (`"bus": {"url": "gs://…", "presence": "gs://…/presence"}`, or
  `TRACEGATE_BUS_PRESENCE`). A host with a live lease or a listener that has written nothing for
  15 minutes (`TRACEGATE_BUS_QUIET_MIN`) shows as `QUIET`. A host whose only recent sign is
  presence while it holds a lease is flagged too: it's alive, but its work may be failing.
- `tracegate sync --remote gs://my-bucket/ledger` shares the ledger the same way.

### The bus in a git remote

Collaborators who can push to a repository can share a bus with no cloud account:

```json
{ "bus": "git+https://github.com/my-org/my-repo.git" }
```

- The state is one ref (`refs/tracegate/bus/state`), written by compare-and-swap with
  `git push --force-with-lease`. Each event is its own ref under `refs/tracegate/bus/events/`,
  created with a lease that requires the ref not to exist, so a resend never posts twice. A
  deploy listener's sign of life is a ref under `refs/tracegate/bus/presence/`. Add
  `#<prefix>` to the URL to use another ref prefix.
- Reads keep a local cache repository (under the ledger, or `~/.local/state/tracegate/git-bus`),
  so a reader fetches only events it hasn't seen.
- Each call takes about 1–2 s against a hosted remote, compared with tens of milliseconds for
  Cloud Storage. That suits deploy requests and a few machines. For a busy bus, a bucket is
  better. Every call counts against the host's rate limits, so poll a minute apart, not
  seconds.
- Events older than 30 days are deleted, at most once a day (`"bus": {"url": …, "keepDays": 30}`,
  or `TRACEGATE_BUS_KEEP_DAYS`).
- **Custom refs are not protected by branch rules.** Anyone who can push to the repository can
  write or delete these refs. Give write access only to people you would trust with the bus.
  The bus is advisory: a lease or a note never grants anything, and a deploy still needs its
  device's own signed policy.
- No credentials are stored. Git uses whatever you already use for that remote (an SSH key, or
  `gh auth setup-git`), and never prompts: `GIT_TERMINAL_PROMPT=0`.

### Which account each bucket uses

By default every Cloud Storage call runs as gcloud's active account. On a laptop that is
usually a person's sign-in. When it expires, the bus goes quiet: every call fails with
"cannot prompt during non-interactive execution". To avoid that, each machine can name the
account it uses for each bucket in its own `~/.config/tracegate/accounts.json` (or the file
`TRACEGATE_ACCOUNTS` names). The file lives on the machine, not in the repository, because
each machine has its own credentials:

```json
{
  "buckets": {
    "my-bucket":  { "account": "bus-writer@my-project.example.com" },
    "old-bucket": { "impersonate": "deployer@my-project.example.com" },
    "*":          { "account": "me@example.com" }
  }
}
```

- `account` picks one of gcloud's stored credentials: a service-account key activated once
  with `gcloud auth activate-service-account --key-file …`, or a person's sign-in.
- `impersonate` mints short-lived tokens for a service account. The active account then
  needs `roles/iam.serviceAccountTokenCreator` on it.
- A bucket with no entry, and no `"*"`, still uses the active account.
- A malformed file makes the bus unavailable. It never falls back to the default account.

`tracegate bus doctor` lists each bucket this machine uses: the bus, the role store and every
bucket in `accounts.json`. For each one it shows the account it runs as, asks gcloud for a
token as that account, and reads the bus. It exits 1 on any problem. `tracegate deploy doctor`
runs the same check for the bus and the role store.

GCS goes through the `gcloud` CLI and its login. A directory path works too, for a shared
disk or for testing. `TRACEGATE_BUS=<store>|off` overrides the config.

## Merge train

```sh
tracegate train add --pr 12=origin/pr-12      # pinned to that commit
tracegate train add --pr 13=origin/pr-13
tracegate train run --lane api                # gate, bisect, land; --push to push
tracegate train status
```

1. The [Conductor](#conductor) advises which PRs go alone. The rest form one batch.
2. Each batch is a real merge commit on the target's current tip, built in a throwaway
   worktree. A PR that doesn't merge cleanly is rejected.
3. The gate (default `tracegate run`, or `--gate "<cmd>"`) runs there under a `train`
   lease.
4. Green: the target moves to the gated commit, but only if it hasn't moved in the
   meantime. A checked-out target with local changes is never touched.
5. Red: the batch is split in half and each half gated, down to the PR that broke it.
   Unchanged verdicts are reused, and a train needs at most 2n − 1 gates.

The target only ever points at a commit whose exact tree passed. Nothing is pushed unless
you ask.

### Size at enqueue

`train add` measures each PR against its target when it joins the queue: how many files it
changes, and how big its patch is. A PR too big to review is better found at enqueue than after
it has waited in line:

```json
{ "train": { "maxFiles": 150, "maxDiffBytes": 1000000, "oversize": "warn" } }
```

- `warn` (the default) queues it, prints a warning with a suggested split by directory, and
  records `oversize: …` on its queue row.
- `refuse` keeps it out of the queue with the same split. `--allow-large "<why>"` queues it
  anyway and records why.
- `off` measures nothing.

## Red Reader

Every red `tracegate run` writes a packet: what failed, what Tracegate predicted, whether
it was a miss, the re-run result, the file's history, the change and the machine load. An
agent reads the packet and records an opinion: `real`, `flake-suspect`, `infra` or
`unclear`, and whether to escalate.

```sh
tracegate red list         # packets, escalated first
tracegate red show <id>
tracegate red score        # opinions against the triage a person recorded later
cp node_modules/tracegate-ci/agents/red-reader.md .claude/agents/
```

An opinion can only make the gate stricter. If it says `real`, escalates, has confidence of
at least 0.7 (`red.escalateMinConfidence`), and the file was a miss, the miss counts as a
`hole` and the lane suspends. Nothing an opinion does can mark a miss a flake, lift a
suspension or turn a red green. A person's later `triage` overrides it. `red score` counts
how often that happens.

`TRACEGATE_RED=off` stops packets; `TRACEGATE_RED_ESCALATE=off` stops escalation.

### Solo re-checks and the bisect verdict

A red `tracegate run` re-runs each failing file once, alone, at the same tree, and
records in the packet, per file, `solo` (passed, failed or timeout, and its duration)
and a `class`:

| class | meaning |
|---|---|
| `real` | fails alone too |
| `load` | passes alone, and the failing run was contended |
| `unexplained-pass-alone` | passes alone on a quiet machine: escalate, never a flake |
| `unchecked` | not re-run (cap or budget hit) or timed out |

The packet also records `machine` at the moment of failure (load and cores, free
memory, free swap, memory pressure where the OS gives it) and `contention`. A run
is contended when the broker started it CONTENDED, the kernel's memory pressure is
`warn` or `critical`, or load per core is at least `red.contention.loadPerCore`
(1.5). Free swap below `red.contention.swapFreeMinMB` (1024) counts only where the
OS gives no pressure level: macOS grows swap on demand, so low free swap there is
normal.

Cost is bounded by `red.recheck`: misses are always re-run (their result is still
triaged as before); other files up to `maxFiles` (10), each killed after `timeoutS`
(300), all within `budgetS` (900). The packet's `recheck` says when a cap was hit
and which files it skipped. `red.recheck.mode: "off"` or `TRACEGATE_RED_RECHECK=off`
re-runs misses only.

**The train's base.** When the gate's environment names the commit the train was
built on (`TRACEGATE_TRAIN_BASE`; `tracegate train run` sets it), each file classed
`real` is also re-run alone at that base, in a throwaway detached worktree that
borrows the checkout's `node_modules`. It runs under the same caps, and only within
what is left of `budgetS` after the re-checks at the gate's own tree. Each failing
file then carries `base: { result, ms, cases }`, and the packet carries
`baseRecheck: { ref, cap, skipped }`. A file is **base-red** when it fails alone at
the base with exactly the same set of failing test cases as at the gate's tree.
One shared case is not enough: a date bomb on the base can fail case X while a PR
breaks case Y in the same file, and a broken base worktree fails every case. A pass,
a timeout, a different set of cases (more or fewer), or a suite that failed with no
case names is not evidence.
The base re-check is skipped, and `skipped` says why, when the base is not an
ancestor of the gate's tree, has the same tree, or has a different lockfile (the
borrowed `node_modules` would then not be the base's), or when the budget is spent.

```sh
tracegate red verdict <packet-id> [--json]
tracegate red verdict --head <ref> [--train <id>] [--lane l] [--json]
```

prints `bisect`, `do-not-bisect:load`, `do-not-bisect:environment` or
`do-not-bisect:base`, with a reason. `--json` adds `baseRed`, the failing files that
are base-red (empty when none or when there is no base evidence):

- `do-not-bisect:base`: every failing file is base-red. The train's base is already
  red on them (a date bomb that went off on main, say), so no PR in the train is
  the culprit. This rule comes before the sibling rule.
- `do-not-bisect:environment`: a sibling gate of the same train (`TRACEGATE_TRAIN_ID`,
  no PR in common, from `TRACEGATE_TRAIN_PRS`) failed on exactly the same files. The
  cause is on the base branch or in the environment.
- `do-not-bisect:load`: every failing file that is not base-red is `load`.
- `bisect` otherwise: a file that is not base-red is `real` or `unchecked`, nothing
  failed by name, or a file is `unexplained-pass-alone` (then `escalate: true`).
  When some files are base-red, the reason names them; the train bisects for the
  others.

Without base evidence (no `TRACEGATE_TRAIN_BASE`, an older packet, or a skipped base
re-check) the verdict is exactly what it was before.
The verdict never turns a red green: `red` is always `true`. `tracegate train run`
consults it before bisecting or rejecting, gates both halves before going deeper so
that siblings are seen early, and stops on `do-not-bisect` with nothing landed or
rejected and the queue kept. The one exception is `do-not-bisect:base` on a HALF
during a bisection: that half fails only where the base does, so it holds no culprit.
It is not bisected further, not rejected and not landed; its PRs stay queued and are
listed in the result's `held` (and logged as a `held` event per PR). The hold is
bounded: a PR held `--max-holds` trains in a row (default 3) for the same base-red
files falls through to bisection, and alone it is rejected, the reason saying how
many times it was held. `--max-holds 0` holds forever. `--no-verdict` bisects regardless. Another train
script sets the three environment variables (`TRACEGATE_TRAIN_ID`,
`TRACEGATE_TRAIN_PRS`, `TRACEGATE_TRAIN_BASE`) on its gate and runs `red verdict
--head`; to act on `do-not-bisect:base` it should stop at the first gate and, on a
half, stop descending into that half without rejecting it.

## Conductor

**Fail-first order.** Files that must run are ranked: recent failures first, then those
whose test file changed, whose executed code changed, whose inputs changed, and lane-wide
reasons, with quicker files first among equals. On a red run the first failure's rank is
logged against what a random order would give. The set of files never changes.
`"conductor": { "mode": "order" }` (or `TRACEGATE_CONDUCTOR=off|shadow|order`) passes the
order to Vitest through the sequencer:

```ts
import TracegateSequencer from 'tracegate-ci/sequencer';
export default defineConfig({ test: { sequence: { sequencer: TracegateSequencer } } });
```

**Train advice.**

```sh
tracegate conductor train --lane api --pr 12=origin/pr-12 --pr 13=origin/pr-13 --base origin/main
tracegate conductor outcome --id <advice id> --red 12
tracegate conductor score
```

A PR goes alone if it touches a global input, or reaches more than a quarter of the lane
and twice the median of the others. Pairs whose reach doesn't overlap are listed.
`score` counts bisections saved, and how often a pair called independent failed only
together.

## Silence guard

A change that makes the suite test less shouldn't pass as green. On each `run`, the guard
compares the lane's test files with the merge base and reports net additions of `.skip`,
`.todo`, `.skipIf`, `.runIf`, `xit`, `xtest`, `xdescribe` and `.only`, `if (false)`,
removed `it(` and `test(` calls, and deleted test files. A skip that was already there is
never reported.

```json
{ "silence": { "mode": "shadow", "base": "main" } }
```

- `shadow` (default): logs findings and adds them to the red packet.
- `enforce`: the run fails until a person approves each finding with
  `tracegate silence allow --file <f> --by <name>`, for that version of the file.
- `off`: does nothing.

`TRACEGATE_SILENCE=off|shadow|enforce` overrides the mode.

No agent tool can lift it. [recipes/edit-guards.md](recipes/edit-guards.md) pairs it with
edit-level guards.

## Dependency changes

A lockfile change used to run the whole lane. Now a test keeps its verdict if it didn't
load a changed package, provided:

- the lockfile is npm's `package-lock.json` (v2 or v3), and every `node_modules` is inside
  the repository;
- no changed package has an install script or an os/cpu restriction;
- the Vitest main process (config, plugins, transforms) loaded no changed package.

A changed package's nested copies, and the packages that resolve them, count as changed.
An edit to `package.json` that only touches dependency fields is covered too.

The rule has its own bar: 3 lockfile runs over 1 day (`deps.bar`). Until then, the files it
would reuse still run and are logged. `TRACEGATE_DEPS=off|shadow|auto|enforce`.

Each lockfile run also writes a dependency packet, so an agent can predict which tests a
bump affects (`annotate_deps`, or `agents/deps-oracle.md`). `tracegate deps score` measures
those predictions. They are never used to skip anything.

## Jest

```json
{ "lanes": { "app": { "runner": "jest" } } }
```

```js
// jest.config.cjs
module.exports = { testEnvironment: 'tracegate-ci/jest-environment' };
```

The environment extends `jest-environment-node` and does nothing unless a run is recording.
Everything else works the same. Two differences: recording uses V8 call counts, which costs
more than under Vitest, and the dependency rule doesn't apply to Jest lanes. `init` doesn't
write Jest configs yet; `doctor --canary` does check them.

## Plain Node tests

For tests that are scripts, each passing when `node <file>` exits 0 (no framework):

```json
{ "lanes": { "app": { "runner": "node", "tests": ["test/**/*.test.mjs"], "testsExclude": ["test/slow/**"] } } }
```

`tests` are globs relative to the lane (the default is `test/**/*.test.mjs`; `*` stays within a
folder, `**/` spans folders). Files run one at a time, each in its own process, and record
themselves: no setup file. A test that ends with `process.exit()` is recorded too, and a test sees no `TRACEGATE_*` variable. Two limits: a
test that starts a subprocess always runs (what the subprocess reads isn't seen), and a
JavaScript source file is judged as a whole module, not per function as TypeScript is.

## Attestation

A signoff says a commit is green. An attestation says what ran on which tree, signed:

```sh
npx tracegate attest                  # sign what ran at HEAD, as a git note
npx tracegate verify <commit>         # check signature, commit and tree
git push origin refs/notes/tracegate  # share the notes
```

Every lane needs a green run at that exact tree, or nothing is attested. It signs with
your git signing key (`gpg.format` ssh or openpgp). Without one it's stored unsigned, and
`verify` rejects it unless given `--allow-unsigned`. `attest --status` also sets a GitHub
commit status through your `gh` login.

Tracegate attests its own `main` this way: CI runs tracegate-ci's tests through the
[node runner](#plain-node-tests) on every push and pushes a signed note. To check a commit:

```sh
git fetch origin refs/notes/tracegate:refs/notes/tracegate
npx tracegate verify <commit> --allowed-signers .github/attest-allowed-signers
```

## Per-PR bar and roles

`tracegate pr` (the per-PR bar) and `tracegate role` (which machine deploys) are
described in the README: [Per-PR bar](../README.md#per-pr-bar-tracegate-pr) and
[Roles](../README.md#roles), with the design in [design/roles.md](design/roles.md).
`tracegate version` (or `--version`) prints the installed version, and `tracegate --help`
lists every command and flag.

## Deploy targets

A pool of machines (laptops, Linux boxes, cloud runners) shares one [role
store](../README.md#roles). The pool record in that store says what each **device** may
do, and which devices may **deploy** each project. Every machine reads the same answer,
every change is a compare-and-swap, and the last 200 changes are kept with the device,
user, time and reason.

```sh
tracegate pool join --capabilities gate,deploy           # on each machine, under its own name: pending until approved
tracegate pool approve mac-b                             # a person signs mac-b's admission (agents can't)
tracegate pool device set ci-runner-1 --capabilities deploy --kind cloud   # a device that runs no CLI here yet
tracegate pool show

tracegate deploy-target set webapp mac-b mac-a --reason "mac-b is the release machine"
tracegate deploy-target set '*' any                       # the default: any deploy-capable device
tracegate deploy-target show [webapp] [--json]            # targets, who holds each deployer role now
tracegate deploy-target clear webapp
```

- **Joining** ([design](design/pool-join.md)): the first device of an empty pool is active at
  once; any later one joins **pending**, with no capability, until a person runs
  `tracegate pool approve <device>` (or clicks Approve on the control tower's Pool panel),
  which signs its admission with their SSH key. When the role store is a GitHub repo
  (`git+https://github.com/<owner>/<repo>`), `join` first checks that `gh` is signed in and
  can write that repo: collaborator access is pool membership. With `deploy` and no deploy
  config yet, `join` writes one from the project's `"pool": {"device": {...}}` template
  (`{home}`, `{device}`, `{user}` filled in), printing every command it will run. It never
  overwrites one. A joined deploy device then deploys only under an admission signed by one
  of its own approvers.
- **A device** is a name tracegate resolves on that machine (`TRACEGATE_HOST`, `hostEnv`,
  a Mac's LocalHostName, else the host name). Its capabilities are `gate` and `deploy`.
  Nothing is cloud-specific: a cloud deploy runner is a device with `deploy`.
- **A project's target** is an ordered list of devices, or `any` (every device with
  `deploy`). `*` is the default for projects with no entry. The first device listed is the
  primary; it is a preference shown to people and tools. Any listed device may deploy, and
  the role lease keeps two of them from deploying at once.
- **Enforced at the role.** A device the target does not allow cannot `claim` or `take`
  `deployer:<project>` (exit 7, before any preflight), cannot `renew` it, and cannot be
  offered it in a handover. The global `deployer` role follows `*`.
- **Changing the target mid-deploy is safe.** Nothing is killed. The old holder can no
  longer renew, its next `role check --epoch N` fails (exit 4), so it stops before its
  traffic shift; a device in the new list may claim the role from it at once.
- **No target** keeps the old behaviour: any device may hold the role, except one the pool
  records without `deploy`.
- **Who may change it:** any machine that can write the role store. That access is the
  pool's membership; each change records which device and user made it.
- **Changing it is never an approval** to deploy, as holding a role is not.
- **Agents:** the MCP server's `deploy_targets` reads all of it; `deploy_target_set` (with
  `--allow-write`) changes a target.

A deploy script uses it in three steps: `tracegate role claim deployer:<project>` (exit 3
or 7 means another device deploys it: skip), export the epoch, and run `tracegate role
check deployer:<project> --epoch N` right before the irreversible step.

### Pool settings

Settings that apply to every device live in the pool record beside the devices and deploy targets.
There is one today:

| Setting | Values | What it says |
|---|---|---|
| `peers` | `equal` | Every device, and the agent on it, acts within its own deploy authority and its own signed policy. None waits for another device's or its owner's answer; notes between devices are information, not requests for permission. |

```sh
tracegate pool set peers equal --reason "equal members"
tracegate pool unset peers --reason "…"
tracegate pool show            # peers: equal — …
```

Setting or unsetting is a person's decision: the Claude Code hook blocks agents from running
`pool set` and `pool unset`. Each change is a compare-and-swap with a history entry. `deploy doctor`
shows the setting, and the plugin's SessionStart hook (`hooks/pool-brief.mjs`) briefs each agent
session in a Tracegate repository when `peers` is `equal`; it reads the pool with a short timeout,
caches it for 10 minutes and stays silent on any error. The setting changes no check: a device
still deploys only under its own signed policy and approvals.

## Deploy devices

A deploy device is a machine that deploys and does nothing else: the always-on "tower" of a
release line, or a cloud VM with a deploy identity. `tracegate deploy` runs ON it. The design,
and why such a machine never gates, is in [design/deploy-device.md](design/deploy-device.md).

On the device, `~/.config/tracegate/deploy.json` (or `$TRACEGATE_DEPLOY_CONFIG`) says what it
deploys. It is the device's own file: the commit being deployed never chooses its command.

```json
{ "device": "tracegate-deploy-1",
  "rolesStore": "gs://my-bucket/tracegate",
  "bus": "gs://my-bucket/bus",
  "deployers": { "allowedSigners": "/etc/tracegate/deployers" },
  "projects": {
    "webapp": { "checkout": "/srv/deploy/webapp", "remote": "origin", "base": "main",
                "install": ["npm ci --no-audit --no-fund"],
                "command": "bash scripts/deploy.sh",
                "args": ["--preflight-only", "--backend-only", "--frontend-only"],
                "keep": ["node_modules", "scripts/deploy.env"],
                "installMaxMin": 30, "maxMin": 90, "stopGraceMin": 30 } },
  "requestMaxAgeMin": 60 }
```

```sh
# once, on the device
tracegate pool join --capabilities deploy --kind cloud       # deploy only: never gate
tracegate deploy doctor                                       # remote, command, Node, bus, role store, signers, identity
tracegate deploy listen --print-unit | sudo tee /etc/systemd/system/tracegate-deploy.service
sudo systemctl enable --now tracegate-deploy

# once, from any machine in the pool
tracegate deploy-target set webapp tracegate-deploy-1 --reason "the tower deploys webapp"

# a person, with a security key (ssh-keygen -t ed25519-sk -f ~/.ssh/id_ed25519_sk)
tracegate deploy policy set webapp ask            # off (default) | ask | auto; signed
tracegate deploy approve webapp <40-hex sha>      # under ask: this commit, once, for 2 h (--ttl)

# anyone (or an agent): ask the device to look at the tip
tracegate deploy request webapp --to tracegate-deploy-1

# on the device, by hand
tracegate deploy run webapp [--sha <expected tip>] [-- --preflight-only]
```

- **The commit is the fetched tip.** `deploy run` fetches `<remote>/<base>` in the project's
  checkout, checks the tip out clean and detached, runs the install steps, fetches again, and
  runs the command only if the tip has not moved. `--sha` asserts which tip you expect; any
  other is refused (exit 10).
- **Arguments** are an exact allowlist per project, passed as separate words. `--no-canary`,
  `--allow-unverified-live` and `--skip-certify` are refused, and a config that lists them is
  refused as a whole.
- **Role and target.** It claims `deployer:<project>` (held elsewhere: exit 3; not a deploy
  target: exit 7; both are skips), runs the command with `TRACEGATE_ROLE`,
  `TRACEGATE_ROLE_EPOCH` and `OPENWOP_DEPLOY_ROLE` so the deploy's own `tracegate role check`
  fences its traffic shift, renews the role while it runs, and releases it after. `deploy
  doctor` fails when `tracegate` is not on the PATH the command gets.
- **Stopping.** The command runs in its own process group. A stop signal or `maxMin` passing
  never kills it mid-canary: it gets `stopGraceMin` (at least the canary's length) to finish or
  roll back, then its group is stopped (exit 124). A stop before the command starts ends the
  run there (exit 14). The role is released only after the group has exited, and the printed
  systemd unit's stop timeout covers `installMaxMin + maxMin + stopGraceMin`.
- **Policy** per project, in the role store beside the deploy targets: `off` (the default),
  `ask` (a signed approval of exactly this commit, used once) or `auto`. Policy and approvals
  are signed with `ssh-keygen -Y sign` and verified on the device against `allowedSigners`;
  the policy is checked again right before the command. The device remembers the newest
  policy it accepted (an older one put back counts as off) and every approval it used;
  only `sk-` (security key) signers count unless `"allowSoftwareKeys": true`. **Without a
  security key, approval is a convention, not a control.** There is no MCP tool for either,
  and the Claude Code hook blocks agents from both commands.
- **Requests** (`deploy request`, a bus note) name a project and nothing else. A request is
  never an approval, and a note that carries a commit or arguments is ignored. The listener
  reads only events it has not seen (a failed read is retried), deploys once for several
  requests of one project, answers `unchanged` for a tip it already deployed, `failed-before`
  for a tip whose deploy failed here (run `deploy run` by hand to retry it), and `expired` for
  a request older than `requestMaxAgeMin`. It records every project's signed policy on each
  poll. A damaged state file makes run and listen refuse (exit 13).
- **Unattended.** Runs the listener starts get `OPENWOP_DEPLOY_UNATTENDED=1` (openwop-app ADR
  0991 D9: refuse when the bus is away); a hand `deploy run` does not, unless you pass it.
- **Exit 75 is "refused for now"**, not a bad commit: `retry-later`, never recorded as a failed
  tip, and a bus request stays retryable until it expires.
- **Bus.** Each deploy takes an advisory `deploy` lease, with start and end events, and
  `deploy listen` answers each request with a `deploy-result` note.
- **Only a deploy device deploys:** a device must be in the pool with `deploy` and without
  `gate`, or it refuses to run or listen (exit 11).
- `deploy run` exits with the deploy command's own code, or 2 refused, 3 held, 4 fenced, 6
  store, 7 not a target, 8 policy off, 9 not approved, 10 not the tip, 11 not a deploy device,
  12 checkout, 13 damaged state, 14 stopped before the command, 124 stopped after the grace; `--json` gives the verdict. `--wait-min` must be a
  number above 0.

## Fleet

Everything else here works on one repository. The fleet is the view across all of them on
a machine.

```sh
tracegate fleet scan ~/dev --add     # register every repo there that uses Tracegate
tracegate fleet add ../other-repo    # or one at a time (--name to rename)
tracegate fleet list
tracegate fleet status               # each project, then the alarms
tracegate fleet status --json        # schema tracegate.fleet/v1 (docs/fleet-snapshot.schema.json)
tracegate fleet remove other-repo    # unregister; the project is untouched
```

`scan` registers main checkouts (not linked worktrees) that have a `tracegate.config.json`,
a dependency on `tracegate-ci`, or a vendored copy in `scripts/vendor/tracegate-ci`. The
registry is `~/.config/tracegate/fleet.json` (`$XDG_CONFIG_HOME`, or `TRACEGATE_FLEET` for
another file).

`status` runs `tracegate fleet probe` in each project, in its own process with a time limit,
so one broken project is a row with an error and the rest still read. A probe only reads:
the project's installed, declared and vendored versions, its git branch, head and GitHub
slug, and for each lane the config names (or that has recorded runs) the mode and why, the
entry bar, savings, misses and how many are untriaged, the last full run and the seam; then
its recent red runs and merge-train queue. The machine's broker and load come from the
broker if it is running (never started for this). Nothing goes over the network; `--bus`
also reads the release bus of each project that configures one.

Alarms, most severe first:

| Severity | Kind | When |
|---|---|---|
| critical | `suspended` | a recent miss holds a lane in shadow (triage it) |
| warn | `untriaged`, `seam`, `behind`, `red-escalated`, `probe` | misses not triaged, a degraded seam, an installed version older than this one, a red run an agent escalated, a project that could not be read |
| info | `not-installed`, `vendored`, `legacy-script`, `unconfigured`, `full-run`, `broker` | declared but not installed in this checkout, a vendored copy or the old `scripts/tracegate.mjs` still there, no config, no full run in 48 hours, no broker running |

`status` exits 1 when there is a critical alarm, so a script can check the fleet. Agents
read the same snapshot with the MCP tool `fleet_status`.

`tracegate floor` serves the fleet as a 3D floor and a dashboard in the browser. The
dashboard is a separate program, [Tracegate UI](https://github.com/davidscotttufts/tracegate-ui),
so Tracegate keeps no dependencies. Install it with `npm i -g tracegate-ui`. It is found at `--dir <clone>`, `$TRACEGATE_FLOOR_DIR`, or
as `tracegate-ui` on the PATH, and is started with `TRACEGATE_UI_TRACEGATE` set to this CLI,
which it uses to read the fleet, the bus and attestations.

## Testing and releasing

```sh
npm test                    # every unit suite, all of them even after a red one, then a table
node test/run-all.mjs fleet docs     # only these suites
node test/run-all.mjs --shard 2/3   # one shard, as CI runs them in parallel
node test/sabotage.mjs      # breaks each rule in a copy; each must turn its test red, every time
node test/sabotage.mjs <id> --repeat 3 --shard 1/3   # these rules; runs per side; one shard
npm run test:e2e            # end to end on examples/sample-repo
npm run test:e2e-jest       # the same on the Jest sample
npm run test:vitest-matrix  # once per supported Vitest version
npm run test:compare        # against Vitest's recordDependencies
```

The self-test checks both directions on purpose: a predictor that always says "run" fails
the skip cases, and one that always says "skip" fails the run cases. `examples/e2e.sh`
asserts, for each kind of edit to the sample repository, exactly which test files run.

Sabotage runs each side of a witness several times (`--repeat`, 3 by default, at least 2): the
test file unchanged, where the rule's check must pass every time, and the broken copy, where it
must fail every time. The unchanged runs happen once per test file and serve all its rules. A rule
that is red only sometimes, or already red before anything is broken, proves nothing and is refused
with exit 3: `flaky, not a witness: <rule> was green <g>/<n> at head and red <r>/<n> under
sabotage`, followed by the clock second each run started, which shows a test that depends on
the minute it runs in. A rule never red under sabotage is "NOT witnessed" (exit 1).

CI runs the suites in shards (three per Node version on Linux, two on macOS), sabotage in three
Linux shards with `--repeat 2` (macOS runners are the scarce ones), and the end-to-end once per platform. A job GitHub cancels before any step ran (no runner came) is rerun
automatically, at most twice, and only when no job really failed: a rerun never turns a red into a
pass.

`node scripts/check-leaks.mjs` (also in CI, and as a pre-commit hook after `git config
core.hooksPath scripts/hooks`) refuses home-directory paths, email addresses, tokens, private keys,
bucket names and any word in your own list (`~/.config/tracegate/leak-patterns.txt`, or the
`LEAK_PATTERNS` repository secret in CI), never committed. A test fixture that must look like a
secret carries `leak-check: allow (why)` on its line.

A pushed tag `vX.Y.Z` that matches `package.json` runs the tests and the sabotage suite (`--repeat 2`),
then publishes to npm with provenance through Trusted Publishing. `mcp-publisher publish`
then updates the MCP Registry entry.
