---
name: tracegate-gate
description: How to run tests in a repository that uses Tracegate CI (it has a tracegate.config.json). Use whenever you are about to run the test suite, check whether a change is green, or read why a run went red.
---

# Running tests under Tracegate

This repository gates changes with Tracegate. It runs only the test files your change can
affect, but only once that has been proven safe for the lane, and it queues every agent's
test runs on this machine so they do not starve each other.

## Run tests

- `npx tracegate run -- <vitest args>` is the normal way. It selects what must run, runs
  it with the recorder, checks the prediction, and records what it learned. The exit code
  is Vitest's.
- To run a test command exactly as written, put it in the queue:
  `npx tracegate lease --class adhoc --tokens 2 -- <command>`.
- Don't start `vitest` or `npm test` outside a lease. A hook blocks it here, and on a busy
  machine it slows everyone's runs and causes false reds.
- `npx tracegate queue` (or the `queue_status` MCP tool) shows what is running. Check it
  before starting something large.

## Read the result

- `npx tracegate status` shows each lane's mode:
  - `shadow`: everything runs and Tracegate only logs what it could have skipped;
  - `enforce`: it skips proven-unaffected files and re-runs a random audit share of them.
- Each run prints `why N file(s) must run` with its top reasons. When a run is slow,
  quote that line in your report. If one reason covers most of the lane, the change
  touched something most tests load. That is a correct decision, not a fault to work
  around.
- A **MISS** is a file Tracegate predicted safe to skip that then failed. Report it. Don't
  dismiss it.
- A red run leaves a packet: `npx tracegate red list` and `red show <id>`, or the
  `red_runs` / `read_red` MCP tools. Each failing file was re-run alone; its `class`
  says `real`, `load`, `unexplained-pass-alone` (escalate, never a flake) or
  `unchecked`. Before bisecting a red merge train, read `npx tracegate red verdict
  <id>` (or the `red_verdict` tool): `do-not-bisect` means no PR can be isolated
  (`do-not-bisect:base`: the train's base is already red on those files).

## Landing changes

- If the repository lands through the merge train, queue your branch with
  `npx tracegate train add --pr <id>=<branch>` (or the `train_add` MCP tool) and let a
  person or the gate run `tracegate train run`. Don't merge into the target yourself.
- `npx tracegate train status` (or `train_status`) shows what is queued, landed and
  rejected, and why.
- If the repository has a release bus (`"bus"` in `tracegate.config.json`), read
  `npx tracegate bus status` (or `bus_status`) before a train, deploy or release. A live
  lease from another machine means it is busy: tell the person, and don't start a deploy
  on top of it. A `STALE` lease is not busy.

## Across projects

- `npx tracegate fleet status` (or the `fleet_status` MCP tool) reads every project
  registered on this machine: its tracegate-ci version against the newest one here, each
  lane's mode and misses, red runs, the train and the broker. Read it when asked how the
  projects stand, and before you raise a lane or upgrade tracegate-ci in one. It only
  reads; it changes nothing.
- `npx tracegate floor` opens the same picture as a dashboard in the browser, when the
  person has Tracegate UI installed.

## What you must not do

- Don't turn a red into a green by editing tests. That includes adding `.skip`, `.only` or
  `.todo`, deleting a test, loosening an assertion, or raising a timeout. Fix the code,
  or report that you could not. The silence guard reports skipped, focused and deleted
  tests on every run (`npx tracegate silence check`), and in enforce mode it keeps the
  run red. Only a person can allow one (`tracegate silence allow`); don't run it, ask.
- Don't triage a failure as `flake` yourself. Only a person records triage
  (`tracegate triage`). Passing when re-run alone is not proof of a flake.
- If you have read the code and believe a red is real, say so. The `red-reader` subagent
  records an escalate-only opinion that can make the gate stricter, never more lenient.
