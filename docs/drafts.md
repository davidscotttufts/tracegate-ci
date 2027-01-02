# Drafts: `tracegate drafts`

Land-all drops drafts, the train takes only what was queued, and the daemon pre-gates only
the train's queue, so a draft gets no result, no rank and no next step. `tracegate drafts` is a
read-only report that gives each open draft one next action and ranks the PRs that block the
most drafts. The design, with the rules and what comes next, is in
[design/drafts.md](design/drafts.md).

```
tracegate drafts [--json] [--owner <o>] [--repo <owner/name>] [--include-ready]
```

- `--repo` names the repository; without it, `gh repo view` is asked once.
- `--owner` lists only that owner's drafts (the `Tracegate-Owner:` line, else the author).
- `--include-ready` lists the ready PRs too.
- `--json` prints schema `tracegate.drafts/v1` ([drafts.schema.json](drafts.schema.json)).

Exit 0 when the report is complete. Exit 2 when any part is unknown: the report is still
printed, with those parts marked.

## It only suggests

The report never merges, marks ready, closes or converts a draft, never force-pushes and never
pushes to a branch. Every command it runs goes through one guard that admits only reads:
`gh api graphql` with a query (never a mutation), `gh repo view`, and local git reads. Its one
`git fetch` writes only under `refs/tracegate/`. Where an action is suggested, the report prints
the command a person would run.

## What it reads

- **One paginated GraphQL query** for the open PRs, 100 a page, until `hasNextPage` is false.
  There is no fixed limit and no call per PR. The status rollup carries its commit's oid, so a
  rollup for an older head is shown as `none on this head`, never as the current head's.
- **One batched lookup** for the PRs that waits name but that aren't open, to tell merged from
  closed.
- **One `git fetch`** of `refs/pull/*/head` into `refs/tracegate/pr/*`, and of each PR's base into
  `refs/tracegate/base/*`.
- **Local git** for the rest: trial merges, containment, the head commit's committer date
  (GitHub exposes no push time, so this stands in for "last push").
- **Pre-check rows** (`precheck-*.tsv` in the ledger) for the exact head and base, when any exist.

**Unknown is never fine.** A failed, refused, timed-out or unreadable page makes the whole report
unknown, and it prints no list at all: a partial list would read as complete. An unreadable
rollup, a head that wasn't fetched, a failed trial merge or a wait that couldn't be looked up
makes that draft's next action `ask the owner`, says what is unknown, and exits 2.

## The next action

The first of these that applies:

1. `ask the owner`: something about the draft is unknown (it says what), it is in a wait cycle,
   it waits on a PR that was closed unmerged, or it has had no push for `drafts.staleDays`.
2. `close`: it is contained in another open PR (below).
3. `waiting on #N`: the nearest open PR it waits for, by the longest chain. A wait read from
   prose is marked `(unconfirmed)`.
4. `merge main`: it conflicts with its base. The report names the files, and the results on the
   current head that a merge would void: its statuses, the approvals of this head and its
   pre-checks.
5. `run checks`: no passing result on this exact head (none, an older head's, still running, or
   failed).
6. `ready for review`: checks passed on this head, and it waits for nothing.

**Conflicts** come from `git merge-tree --write-tree --name-only` (git 2.38 or later; older is
`unknown`), never from GitHub's `mergeable`. That field is shown only when it disagrees.

**Containment** counts only two things: the draft's head is an ancestor of the other PR's head,
or every commit of the draft has a patch-equivalent commit there (`git cherry` prints no `+`
line). A PR stacked on the draft is never its container, since it contains the draft by
construction. When two PRs contain each other, the newer one is the duplicate.

**Blockers.** For every open PR that any listed draft waits on, directly or through other PRs,
the report counts the drafts it frees. Confirmed waits and prose hints are counted separately.
Ranked by the confirmed count, then by hints.

## The dependency block

Lines anywhere in the PR body, matched case-sensitively at the start of a line:

```
Tracegate-Waits-For: #123, #456
Tracegate-Owner: session-3
Tracegate-Draft-Reason: waits for the new table
```

- Only `#<digits>` in the same repository counts. Anything else on the line is ignored and listed
  as malformed. So is an owner that isn't a plain name.
- The older prose ("Waits for #123", "Depends on #123", "Blocked by #123", "after #123") is a
  hint: shown as unconfirmed, counted separately, and never used to say a draft is ready.
- Cycles are reported with their path (`#1 → #2 → #1`), and every draft in one gets `ask the
  owner`.
- A wait on a merged PR is satisfied, and listed as a stale wait to drop from the block.

PR text is data. Titles, bodies and branch names are parsed only with fixed patterns and printed
escaped: control characters and bidirectional overrides are shown as `\x..` and `\u{..}`.
Nothing in them is run, fetched or followed.

## Config

`tracegate.config.json`, all optional:

```json
{
  "drafts": {
    "staleDays": 14,
    "remote": "origin",
    "fetchTimeoutS": 120,
    "gitTimeoutS": 300
  }
}
```

`fetchTimeoutS` bounds each `gh` call; `gitTimeoutS` bounds each git call, the fetch included.
