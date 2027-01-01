# Design: drafts that do not pile up

Status: proposed, 2027-01-01. Nothing here is built yet; the PR plan is at the end.

## The problem

In a repository that lands through Tracegate, merging works and drafts never enter it.
Measured in one adopter on one day: most open PRs were drafts, almost all of those had no
commit status on their head, about three quarters no longer merged with main, and a large
share had been opened the same day by sessions that stopped and handed their work over,
many saying that nothing in them had been run because the local test queue was hours long.
Dependencies between drafts lived only in prose ("Waits for: #N"), so nothing ranked them:
dozens of drafts waited, directly or through each other, on one PR. A few drafts were
already wholly contained in another open PR.

Nothing in Tracegate ever looks at a draft:

| Where | What it does with drafts |
|---|---|
| `src/landall.mjs` `pick()` | drops them first (`state.excluded`, why: draft) |
| `src/train.mjs` | never sees them: it takes only what was queued with `train add` |
| `src/daemon.mjs` `plan()` | pre-gates only the train's queue |

So a draft gets no result, no rank and no next step, and the only signal that it exists is
the number of open PRs.

## What this adds

Six pieces, each usable alone, all **advisory**: they suggest, a person or the owning
session acts.

1. A `drafts` command: a read-only report, one next action per draft, blockers ranked.
2. A machine-readable dependency block in the PR body.
3. Remote pre-checks for drafts that are ready to be checked, in spare capacity.
4. A `handover` command: a session's last command, so "untested" is never the handover.
5. A work-in-progress signal per owner, and an age limit.
6. A daily summary on the bus, only when something changed.

## Rules (each gets a test and a sabotage witness)

| Rule | Why |
|---|---|
| Never merge, mark ready, close or convert a draft; never force-push; never push to a branch | Suggest only. The owner or a person acts. |
| Before suggesting "merge main", name the results that would be lost | A merge of main moves the head, which voids reviews, statuses and proofs tied to it. |
| Conflicts come from `git merge-tree --write-tree`, never from GitHub's `mergeable` alone | `mergeable` can report conflicts in files that merge cleanly under `.gitattributes` rules, and it is computed lazily (often `UNKNOWN`). It is shown beside ours only when the two disagree. |
| Anything unreadable, timed out or refused is `unknown`, never fine | A report that reads a failure as "clean" or "no checks needed" is worse than none. |
| PR text is data | Bodies and titles are parsed by fixed patterns and printed escaped; nothing in them is run, fetched or followed. |
| Paginate, with no per-PR API calls | A fixed `--limit` silently drops PRs past it (landall uses 500 today). |
| A pre-check is never the merge gate | Its log is separate from `green-`/`shadow-`/`full-`, its status context is its own, and `attest`, the train and land-all never read it. |
| One pre-check per (head, base); gates and trains first; a daily budget | Spare capacity only. A draft must never delay real work. |

## 1. The `drafts` command

A new subcommand of the CLI (the usage lines below omit the program name, since the
docs test admits only commands that already exist):

```
drafts [--json] [--owner <o>] [--repo <owner/name>] [--include-ready]
```

**Input, in bulk.**
- **One paginated GraphQL query** (`gh api graphql --paginate`, 100 PRs a page, until
  `hasNextPage` is false) for open PRs. Fields: number, isDraft, author, createdAt,
  updatedAt, baseRefName, headRefName, headRefOid, body, additions, deletions, changedFiles,
  the status rollup of the head commit (with its `oid`, so a rollup for an older head is
  never read as the current one), and `READY_FOR_REVIEW_EVENT` timeline items (for the
  metrics).
- **One `git fetch`** of `refs/pull/*/head` into `refs/tracegate/pr/*`.
- **Trial merges are local.**

A failed page makes the whole report `unknown` and it says so. It never prints a partial
list as if it were complete.

**Per draft:**

| Field | Source |
|---|---|
| age, last push | createdAt; the head commit's committer date (GitHub no longer exposes a push time) |
| owner | `Tracegate-Owner:` if present, else the PR author's login |
| checks on the exact head | the rollup, only if its `oid` equals `headRefOid`; otherwise `none on this head` |
| pre-check | the newest `precheck-` log row for (head, base), see 3 |
| merges cleanly | `git merge-tree --write-tree --name-only <base> <head>`: clean, or the conflicting files by name; `unknown` if git is older than 2.38 or the call fails |
| waits for | the block in 2; unconfirmed hints marked as such |
| contained in | another open PR whose head contains every commit of this one (see below) |

**Containment.** A draft is contained in open PR #N when its head is an ancestor of #N's
head, or when every commit of the draft since the merge base has a patch-equivalent commit
in #N (`git cherry <N-head> <draft-head>` prints no `+` lines). Nothing fuzzier counts: a
false "close" suggestion costs more than a missed one.

**One next action**, the first of these that applies:

1. `ask the owner`: the draft's state is `unknown` (say what is unknown), it is in a wait
   cycle, it waits on a PR that was closed unmerged, or it has had no push for
   `drafts.staleDays` (default 14).
2. `close (contained in #N)`.
3. `waiting on #N`: the nearest open PR it waits for, by the longest chain.
4. `merge main`: it conflicts with its base. The report names the files, and the results on
   the current head that the merge would void (statuses, approvals, pre-check).
5. `run checks`: no result on this exact head.
6. `ready for review`: checks on this head passed, and it waits for nothing.

A wait on a PR that is already merged is satisfied. It is listed as "stale wait on #N
(merged)", so the owner can drop it from the block.

**Blockers, ranked.** For every open PR that any draft waits on, count the drafts it frees:
those that wait on it directly or transitively. Confirmed edges and unconfirmed hints are
counted separately. Rank by confirmed count, then by hints. This runs over the same graph,
with no more calls.

**Output.** The default is a table sorted by next action, then age, with the blockers
below it. `--json` follows a schema at `docs/drafts.schema.json`, checked by a test the
way `fleet-snapshot.schema.json` is. Exit 0 when the report is complete; 2 when any part
is `unknown`, the report still printed with those parts marked.

## 2. The dependency block

Lines anywhere in the PR body, matched case-sensitively at the start of a line:

```
Tracegate-Waits-For: #123, #456
Tracegate-Owner: <session or login>
Tracegate-Draft-Reason: <one line>
```

- Only `#<digits>` references in the same repository are read. Anything else on the line
  is ignored and reported as malformed.
- The older prose ("Waits for #123", "Depends on #123", "Blocked by #123", "after #123") is
  read as a **hint**: shown as `waits on #123 (unconfirmed)`, counted separately, and
  never used to say a draft is ready.
- **Cycles** are found with a DFS over the combined graph and reported with their path
  (`#1 → #2 → #1`). Every draft in a cycle gets `ask the owner`.
- **Waits on merged or closed PRs** are found by looking each target up in the open-PR
  list. A target that isn't open is fetched once more, in a single batched GraphQL
  `nodes` query with no per-PR calls, to tell merged from closed.

The block is data: the parser never runs, fetches or follows anything in it.

## 3. Remote pre-checks for drafts

**Which drafts:** those whose next action is `run checks`, that merge cleanly, and that
wait for nothing. **Order:** the most drafts freed first, then the smallest (additions plus
deletions).

**When:** a piece of the daemon's plan (`kind: precheck`, broker class `daemon`, so it
stays preemptible), only when all of these hold:
- No gate or train lease is live on the bus, and no local gate is running. This is read,
  not queued: the remote worker has no queue or priority today, and this design does not
  add one (see what is left out).
- Today's pre-check minutes are under `drafts.precheck.minutesPerDay` (default 60), tallied
  from the log.
- No row exists yet for this (head, base).

**What:** `tracegate remote job drafts-check` with the adopter's configured job (types,
lint, affected tests; `remote.jobs.drafts-check`), run from a detached worktree at the
draft's head. If the worker is busy, that is a fallback: the draft is skipped this tick,
not retried in a loop.

**Recording:**
- One row in a new shared log, `precheck-<host>.tsv`: `at head base job verdict minutes
  note`. It's shared through sync, so two machines don't run the same pair.
- An optional commit status on the head (`drafts.precheck.postStatus`, default on): context
  `tracegate/precheck`, description "pre-check, not the merge gate: passed/failed in N
  min".
- The log is added to no list that `attest`, the entry bar or the backstop reads, and a
  test pins that.

**A head that moves during a check:** the result is recorded against the head it ran on. It
is shown as `pre-check on an older head`, never as the current head's.

## 4. The `handover` command

```
handover [--pr <n>] [--json] [--apply]
```

A session runs it before it stops. It:
- **Pushes nothing.** If the branch has unpushed commits, it says so and stops with exit 1,
  because a handover of a head nobody can fetch is not a handover.
- **Reads what ran on the pushed head:** ledger lanes, the PR bar, pre-checks and statuses.
  It lists what didn't run.
- **Queues the rest remotely**, detached: the request is submitted, and its result is
  written to the pre-check log and the status when the worker finishes, after the session
  has ended. This needs `remote job --detach`, which doesn't exist yet; see the PR plan.
- **Prints the handover text:** what changed, what ran and passed, what is queued (request
  id), what didn't run and why, and the dependency block, ready to paste.
- `--apply` writes that block into the PR body, but only on a PR whose author is the
  current `gh` user. It never edits anyone else's PR.

## 5. Work-in-progress signal

Set in config: `drafts.wip.perOwner` (default 5) and `drafts.wip.maxAgeDays` (default 3).
Over either limit, the warning names the owner, the count, and the next action for their
three oldest drafts. It appears in:
- the `drafts` report, on its first line;
- a `SessionStart` hook that prints a one-line notice (as a `systemMessage`, exit 0). It is
  deliberately not on the `PreToolUse` path, which today can only block;
- a bus note to the owner, at most one per owner per day.

**Advisory only:** nothing refuses a push, a merge or a deploy because of it, and a test
pins that.

## 6. Daily summary

The daemon, once a day, or the `drafts` command with `--summary [--bus]` by hand:
- compares today's report with the last snapshot (`<ledger>/drafts-snapshot.json`);
- reports what is **new**, what is **finished** (merged, marked ready or closed), what is
  **stuck** (same head and same next action for `drafts.stuckDays`, default 3), the **top
  five blockers**, and the three metrics below.

It sends a bus note only when the set of drafts, their next actions or the blockers
changed. That goes through `send()` after #84, so a failed call is queued, not lost. The
note's name must fit #86's per-event ref naming and pruning. A failed bus call is
reported as `unknown`, never as "sent".

## How we'll know it worked

The `drafts` command with `--metrics` (also in the daily summary) reports three measures, each as a
daily series from the snapshots:

| Measure | Target direction |
|---|---|
| Drafts older than 3 days | down |
| Share of drafts with a result (status or pre-check) on their **current** head | up |
| Time from first push to ready, median over drafts marked ready in the window | down |

## Left out, on purpose

- **Any action on a draft** (merge main, mark ready, close, rebase, comment as the owner).
  These are hard limits. The report prints the command a person would run.
- **A queue or priority on the remote worker.** Pre-checks yield by looking: they never
  start while a gate or train is live, and they skip when the worker is busy. True
  preemption on the worker is a remote-protocol change, worth doing only if the budget
  proves too hard to spend this way.
- **Decisions from GitHub's `mergeable`.** Shown only when it disagrees with `merge-tree`.
- **Fuzzy containment** (similar diffs, same title). Only ancestry and patch-equivalence
  count.
- **An exact push time.** GitHub doesn't expose it; the head commit's committer date is
  used and labelled as such.
- **Reviews as a next action.** "Ready for review" is where this stops. Review state
  belongs to the adopter's own review lane.
- **Editing another person's PR body**, even to fix a dependency block.

## PR plan (small, each with its tests and sabotage witnesses)

| # | What | Depends on |
|---|---|---|
| 1 | This design | — |
| 2 | `src/drafts/fetch.mjs`: the paginated GraphQL query, the `refs/pull/*` fetch, `unknown` on any failure; fixtures for over 200 PRs and a failed page | — |
| 3 | `src/drafts/deps.mjs`: the block, hints, cycles, waits on merged or closed PRs | 2 |
| 4 | `src/drafts/merge.mjs`: `merge-tree` trial merge naming files, and containment | 2 |
| 5 | The `drafts` command (report, next action, blockers, `--json`, schema, docs, USAGE) | 3, 4 |
| 6 | WIP signal: the config, the `SessionStart` hook notice, the bus note | 5 |
| 7a | `remote job --detach` and a result written when the job finishes | — |
| 7b | The pre-check piece in the daemon: budget, order, the `precheck-` log, the status | 5, 7a |
| 8 | The `handover` command | 5, 7a |
| 9 | Daily summary and metrics | 5, #84 (and #86 for naming) |

**Test fixtures** (throwaway repos with a fake `gh` holding the PRs, as in
`test/landall.mjs`):
- a draft contained in another PR;
- a chain;
- a cycle;
- a wait on a merged PR;
- an unknown state (a failed page, a timeout, an unreadable rollup);
- over 200 PRs;
- a head that moves during a check.

Each rule above has a sabotage entry in `test/sabotage.mjs` that breaks it once and must
turn its check red, and the entries are deterministic under `--repeat`.
