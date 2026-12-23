# One release bus: converging openwop-app's bus and tracegate's

Status: proposed, 2026-12-19. Nothing here changes either bus yet.

## The problem

Two programs keep a cross-machine release bus in a GCS bucket, and they do not read each other.

| | openwop-app `scripts/lib/release-bus.mjs` (ADR 0991) | tracegate-ci `src/bus.mjs` |
|---|---|---|
| Live record | `queue.json`: `active[]`, `production`, `productions`, `coordinator` | `state.json`: `leases[]` |
| Entry | `id, host, session, kind (gate, deploy, certify), state (running, waiting), targets[], prs[], base, tree, queuedAt, startedAt, expectedEndAt, leaseUntil` | `id, host, session, kind (gate, train, deploy, release), lane, target, prs[], tree, note, startedAt, leaseUntil` |
| Events | `events/<ts>-<host>-<rand>.json`, create-only; free `kind` (`note`, phases with `phase`, `exit`, `red`, `merged`, `revision`) | `events/<stamp>-<host>-<rand>.json`, create-only; `kind: start, end, note`, the work in `work` |
| Writes | generation-matched, retried on 412 | generation-matched, retried on a lost race |
| Waiting | one bounded wait: `acquire` queues a deploy behind a live deploy on the **same target** (D9) | never waits: advisory only |
| Also | production records, notes with `to`/`re`, failure packets, presence | notes with `to` |

They agree on what matters most: a lease is advisory, an expired lease is stale and never busy, a
write is a compare-and-swap on the object's generation, events are create-only, and an unavailable bus
never fails the caller. The event file names even sort the same way (`YYYYMMDD…`), so a reader that
lists `events/<day>*` already sees both.

They differ in three ways that matter:

1. **The live record's name and shape** (`queue.json` `active[]` vs `state.json` `leases[]`).
2. **Targets and the one wait.** openwop-app derives deploy targets from `deploy.env`
   (`run:<project>/<region>/<service>`, `hosting:<project>/<target>`) and makes a deploy wait, bounded
   and fail-open, behind a live deploy on the same target. tracegate has one free `target` string and
   never waits.
3. **What only openwop-app records**: production (`set-production`), the release coordinator,
   failure packets, presence.

## What already reads both

The dashboard maps each tracegate lease to an `active` entry and tracegate's `start`/`end` events
to the work they name ([Tracegate UI](https://github.com/davidscotttufts/tracegate-ui)'s
`collector/bus.mjs`, `queueFromTracegateState`, which reads `tracegate bus status --json`). So a
machine on the bus shows on the floor.

## Proposal

Converge on **one live record that both programs read and write**, keeping every rule both already
share, in three steps. Each step is safe to stop after.

**Step A: tracegate reads queue.json (tracegate-ci, no openwop-app change).** `bus status` and
`bus warn` also read a `queue.json` next to `state.json`, mapping `active[]` entries to leases
(`targets[0]` → `target`, `certify` → `release`). A tracegate train on one machine then warns about an
openwop-app deploy on another. Read-only on the other record, so it cannot corrupt it.

**Step B: one record, a superset (tracegate-ci minor release).** tracegate writes its leases into
`queue.json` `active[]` when the config says `"bus": { "url": "gs://…", "record": "queue.json" }`,
using openwop-app's field names and keeping its own extras (`lane`, `note`) as additional fields that
openwop-app's reader ignores. `targets[]` replaces `target`. tracegate keeps never waiting: the D9 wait
stays an openwop-app behaviour, applied by `acquire`, which a tracegate lease simply never calls.
`state.json` stays the default for projects without openwop-app's bus.

**Step C: openwop-app uses tracegate's bus (openwop-app ADR, through the trains).** `release-bus.mjs`
keeps its CLI and becomes a thin layer over tracegate's bus for `claim`, `release`, `renew`, `status`,
`warn-others` and `note`, keeping `acquire`, production records, failure packets and presence as
openwop-app extensions on the same record. This is an openwop-app decision: it needs its own ADR
(superseding or amending ADR 0991), lands as a PR through the release train like any other change,
and is never merged by hand.

## What stays out

- No lock, no new waiting. The one bounded wait stays where the user put it (openwop-app D9).
- No migration of history. Events are create-only and already sort together; old `state.json` files
  are left alone and expire.
- No secrets on the bus, in either program: notes and failure packets keep their credential scan.

## Decisions (2026-12-19, by the person who owns both)

- **No shared `queue.json`: Step A only, for now.** tracegate keeps its leases in its own record under
  its own prefix of the same bucket, and the two are only *read* together (the dashboard already does;
  Step A gives tracegate the same view). Step B is not taken: tracegate would be writing into the
  record openwop-app's trains and deploys depend on, and a separate prefix gives the same combined
  picture and is easy to undo.
- **Targets stay whatever the caller passes.** tracegate does not learn them from a project's deploy
  config: that would tie it to every project's deploy tooling, against its zero-dependency, works-
  anywhere promise to outside adopters. A project that wants matching names passes them.
- **Step C waits.** Moving openwop-app's own bus onto tracegate's needs its own openwop-app ADR and a
  train; it is revisited after shared reading (Step A) has run cleanly for a couple of weeks.
