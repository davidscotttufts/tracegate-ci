# Land every open PR: tracegate land-all

`tracegate land-all run` lands every open PR of a repository as **one batch**: one
integration branch, one gate, one PR, one deploy. Then it starts the next batch with
whatever was opened meanwhile. It is for the moment someone says "merge and deploy all
the PRs, now": it skips the queue, the release bus and the broker's heavy-slot lease,
and stops only where a person has to decide.

It is not the [merge train](guide.md#merge-train). The train gates each batch and
bisects a red one, and lands only what passed. `land-all` gates one batch once, fixes
what it can on the integration branch, and lands everything together.

```sh
npx tracegate land-all run --plan     # what each step would do; touches nothing, calls no GitHub
npx tracegate land-all run            # inventory → … → report, then the next batch
npx tracegate land-all status         # the batch, its pinned PRs, and the next command
npx tracegate land-all resume         # carry on after a stop
npx tracegate land-all resume --from gate-full --rerun-full
npx tracegate land-all abandon --batch 2026-12-19   # remove only what that batch made
```

Exit codes: 0 done, 1 stopped for a person (the last line is `next: <command>`),
2 error, 3 refused by a hard limit.

## The steps

Each step is idempotent: it skips the work already done, so `resume` (or
`resume --from <step>`) can run at any point. Its state is in
`.tracegate/land/<batch>/`: `batch.tsv`, a `step` marker (the last step done),
`state.json`, `logs/` and `report.txt`. Add `.tracegate/` to the repository's
`.gitignore`.

| # | Step | What it does |
|---|---|---|
| 1 | `inventory` | Lists open PRs (`gh pr list`). Leaves out drafts, PRs with a hold label (`holdLabels`), PRs in `holdPrs` or `--exclude`, and PRs whose base is neither `base` nor the branch of another batched PR. Writes `batch.tsv`: `pr base headOid`, one row per PR. Landing proves that exactly these heads went in. |
| 2 | `integrate` | Fetches `<remote>/<base>` and adds a worktree on a new branch `land/<date>` (`-2`, `-3` … when taken). Runs `git merge --no-ff <headOid>` for each PR in order, skipping a head that is already an ancestor. Conflicts are resolved as described below, or the step stops with `CODE: <file>`. Then it runs `install`, from the merged lockfiles. |
| 3 | `regenerate` | Runs every command in `generators` and commits what they change. Then it runs every `admission` check. A red check runs its `fix` (or a matching `autoFix`), commits the result and runs again. |
| 4 | `gate-quick` | Runs each `quickGate` command: statics, typechecks including test files, lint, builds. tsc reports syntax errors before semantic ones, so when a run shows only `TS1xxx` errors the stop says so, and the resume runs it again. |
| 5 | `gate-full` | Runs every `fullGate` command once, and keeps going after a red. Reads the class of each red file from the [red packets](guide.md#red-reader) that run left (see below). |
| 6 | `land` | Pushes the gated head (`git push --no-verify`, never forced). Opens one PR that lists every batched PR, and merges it with `gh pr merge --merge --match-head-commit <gated head>`. Then it checks each batched PR (below), and closes exact duplicates. |
| 7 | `deploy` | Adds a clean, detached worktree at `<remote>/<base>`, which must contain the batch merge. Runs the deploy `install` and copies `deploy.envFiles` in. Runs each `deploy.steps` command in order, with `deploy.windowOffEnv` set, then `deploy.verify`. |
| 8 | `cleanup` | Removes the worktrees this batch created and deletes its land branch, locally and on the remote. The remote branch stays when an open PR is stacked on it. Then `git worktree prune` and each `cleanup` command. |
| 9 | `report` | Prints one block (below) and writes it to `report.txt`. |
| 10 | `loop` | Lists open PRs again. Any that are eligible form the next batch, including PRs left open in step 6 because they have new commits. `--once` or `"loop": false` turns this off; `maxBatches` (default 10) bounds one run. |

`--to <step>` stops after that step. `--no-deploy` skips step 7, and the report says
"deploy skipped".

### Conflicts (step 2)

- **Generated files** (`ours`) keep the integration branch's side, because step 3
  regenerates them.
- **List-like files** (`union`) are files both sides only appended to: changelogs,
  i18n catalogs, append-only test arrays, ADRs. Each conflicting hunk keeps both sides
  (`git merge-file --union`). A whole side of a file is never taken: it may already
  carry earlier merges, so `git checkout --theirs` is refused. A JSON file is merged key
  by key. A key both sides changed differently is a conflict.
- **The parse check.** A union can corrupt a test file: it can drop a closing `];` or
  duplicate a loop or `it(` header. So every unioned `.ts`/`.tsx` file is parsed with
  TypeScript, and every unioned `.json` file with `JSON.parse`, before the next PR is
  merged. A file that does not parse is put back with its conflict markers
  (`git checkout -m`) and stops as `CODE:`. When TypeScript is not installed, a unioned
  `.ts` file always stops.
- **Everything else** stops:

  ```
  CODE: src/routes.ts  (not a list-like or generated file)
  next: cd ../app-land-2026-12-19 && git add <files> && git commit --no-edit && tracegate land-all resume --batch 2026-12-19
  ```

  Resolve each hunk and keep both sides' intent: both imports, both params, both routes.
  Then commit and resume. The resume skips every head that is already merged. If the
  merge is resolved but not committed, the resume commits it.

### The full gate's reds (step 5)

A red `tracegate run` re-runs each failing file alone and gives it a class
(`real`, `load`, `unexplained-pass-alone` or `unchecked`). `land-all` reads these classes
from the packets the gate left at the integration head:

| Class | What `land-all` does |
|---|---|
| `real` | Tries each `autoFix` whose `match` hits the file name or the failure text, for example regenerating a fixture, updating a snapshot or regenerating sabotage patches. It commits the fix and re-runs the file alone. If no fixer clears the file, it stops and lists `REAL: <file>`. Fix the cause on the branch and resume; the resume re-runs only those files, alone. |
| `load` | Passes alone, and the machine was busy. Recorded, does not block. The report lists it under "reds judged load". |
| `unchecked` | Not re-run (a cap was hit). Re-run alone now: a pass is reported as such, and a failure is `real`. |
| `unexplained-pass-alone` | Passes alone on a quiet machine. It does not block, and the report lists it as unexplained. It is never called load. |

A fullGate command that exits non-zero and leaves no packet cannot be classified, so
`land-all` stops. Run the gate through `tracegate run`, so that a red run leaves a
packet. A fixed file re-runs alone with `recheckTimeoutS` (default 1800 s). After fixes,
the whole full gate is **not** re-run, and the output and report say so. The exception is
a fix that touches a `wideReach` path: then the full gate runs once more.

Nothing here deletes, skips or weakens a test. A red is either fixed on the branch or
classed `load`.

### After the merge (step 6)

For each batched PR:

- **merged by GitHub:** its head is in the batch merge. Done.
- **still open at a new head:** someone pushed after the batch took it. If the new
  commits only merge `<base>` (each one is a merge whose other parents are on `<base>`,
  and `git diff-tree --cc` shows no change of its own), or `<base>` already carries their
  content, the PR is closed. Its comment points at the batch PR. Otherwise it stays open
  for the next batch.
- **history rewritten** (the pinned head is no longer in the branch): it stays open.

An open PR outside the batch whose every change `<base>` already carries is closed as a
duplicate, with a pointer. Drafts and held PRs are never touched.

### Deploy (step 7)

It runs without waiting for a window or an approval. A deploy step that fails, or a
verifier that fails, stops with `next:`.

The verifier's `revision:`, `commit:`, `canary:` and `smoke:` lines go into the report.
`deploy.evidence`, if set, publishes the certification evidence. Without it the report
says "pending".

`--skip-certify` is for a certify step that hangs under load. It applies
`deploy.skipCertifyEnv`, but only when `deploy.certifyPaths` names the area that hangs
and no file the batch changed is under it. Otherwise it is refused. The report says
"certify: SKIPPED" and gives the reason.

## The report

One block, every time. A check that did not run says "skipped" or "not run", never
"passed":

```
== tracegate land-all report: batch 2026-12-19 (land/2026-12-19) ==
merged: batch PR #7 https://github.com/o/r/pull/7 at e88383204c47, 3 PR(s): #1@07038bef8 #2@e0bc0b98a #3@e465a7b7b
merged by GitHub: #1
closed as merged-by-batch: #2 (its new commit(s) only merge origin/main)
still open: #3 (1 new commit(s) after the batch took it; for the next batch)
not in the batch: #4 (draft); #5 (hold label "hold")
duplicates closed: #6
auto-resolutions and fixes (6):
  - #2 CHANGELOG.md: union
  - #2 gen/manifest.json: ours (a generated file; step 3 regenerates it)
  - #2 i18n/en.json: JSON merge by key
  - regenerated manifest (30ccea28b)
  - admission: unique-kill (its "fix") (a1d3f009a)
  - gate-full: snapshots on test/snap.test.ts (338e41071)
deployed: commit e88383204c47, revision rev-e883832; steps backend exit 0, frontend exit 0
verifier: passed; canary 0 errors in 1000 requests; smoke ok
evidence gaps:
  certify: ran with the deploy (not skipped)
  certification evidence: pending (no landAll.deploy.evidence configured)
  full gate: ran once at a1d3f009a429: unit exit 1
  full gate re-run after fixes: no
  reds judged load (not fixed): test/load.test.ts (app)
  e2e: not run (no fullGate entry has "e2e": true)
  machine load during the gate: 1-min load 3.2 at start, 5.1 at end, 9.5 when a red was recorded, on 8 cores
  quick gate: quick passed; admission: unique-kill passed
```

## Hard limits

These hold in every mode. The guards in `src/landall.mjs` enforce them on each command
before it runs, and `test/landall.mjs` tests each one:

- **No force push:** `--force`, `--force-with-lease`, `-f` and `+refspec` are refused.
  No `git reset` or `git clean` runs outside a worktree this batch created.
- **Only what this batch created is deleted.** `state.json` records every branch,
  worktree and remote branch the batch made, and only those can be removed. Other
  sessions' branches and worktrees cannot.
- **No `--delete-branch`** on a PR another PR is stacked on, and never on a PR that
  `land-all` closes. The land branch itself is deleted in step 8, and only when no open
  PR targets it.
- **No draft is merged.** Drafts are left out of the inventory. A batched PR that becomes
  a draft or gets a hold label before the merge stops the land (exit 3), with
  `next: tracegate land-all abandon --batch <b> && tracegate land-all run`. Every merge
  needs `--match-head-commit`.
- **Production config is never wiped:** a deploy, verify or evidence command containing
  `--set-*`, `--clear-*`, `--remove-env-vars`/`--remove-secrets` or
  `--update-env-vars`/`--update-secrets` is refused before anything is deployed.

`--plan` runs no GitHub call, no git write and no command, and writes no file.

## Configuration

Everything specific to the host repository is in a `landAll` block in
`tracegate.config.json`. A command is either a string or
`{ "name": "…", "run": "…" }`. Commands run with `sh -c` in the integration worktree, and
their output goes to `.tracegate/land/<batch>/logs/`. Each one gets `TRACEGATE_LAND_ALL`
(the batch name). Generators and admission checks also get `TRACEGATE_LAND_BASE` (the
base commit), and admission checks get `TRACEGATE_LAND_HEAD`, for checks that read
commits rather than the worktree.

```json
{
  "landAll": {
    "remote": "origin",
    "base": "main",
    "holdLabels": ["hold", "do-not-merge"],
    "holdPrs": [],
    "install": ["corepack enable && pnpm install --frozen-lockfile"],
    "union": ["CHANGELOG.md", "**/i18n/*.json", "docs/adr/*.md", "test/**/*.test.ts"],
    "ours": ["**/generated/manifest.json"],
    "generators": [
      { "name": "manifests", "run": "pnpm gen:manifests" },
      { "name": "served set", "run": "pnpm gen:served-set" }
    ],
    "admission": [
      { "name": "pack versions", "run": "pnpm check:pack-versions", "fix": "pnpm fix:pack-versions" },
      { "name": "test admission", "run": "pnpm check:test-admission" }
    ],
    "quickGate": ["pnpm -r typecheck", "pnpm -r typecheck:tests", "pnpm lint", "pnpm -r build"],
    "fullGate": [
      { "name": "backend", "lane": "api", "run": "npx tracegate run --lane api", "alone": "npx vitest run {file}" },
      { "name": "frontend", "lane": "web", "run": "npx tracegate run --lane web", "alone": "npx vitest run {file}" },
      { "name": "e2e", "e2e": true, "run": "pnpm e2e" }
    ],
    "autoFix": [
      { "name": "snapshots", "match": "Snapshot .* mismatched", "stages": ["gate-full"], "run": "npx vitest run -u {file}" },
      { "name": "sabotage patches", "match": "sabotage", "run": "pnpm gen:sabotage" }
    ],
    "wideReach": ["packages/core/src/**"],
    "deploy": {
      "envFiles": [".env.deploy"],
      "windowOffEnv": { "DEPLOY_IGNORE_WINDOW": "1" },
      "steps": [
        { "name": "backend", "run": "bash scripts/deploy.sh backend" },
        { "name": "frontend", "run": "bash scripts/deploy.sh frontend" }
      ],
      "certifyPaths": ["packages/conformance/**"],
      "skipCertifyEnv": { "DEPLOY_SKIP_CERTIFY": "1" },
      "verify": "bash scripts/verify-deploy.sh {sha}",
      "evidence": "bash scripts/publish-evidence.sh {sha}"
    },
    "cleanup": ["pnpm store prune"]
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `remote` | `origin` | The remote to fetch, push and deploy from. |
| `base` | `main` | The branch PRs land on. |
| `repo` | (from the remote) | `owner/name`, passed to `gh` as `--repo`. |
| `branchPrefix` | `land/` | The integration branch is `<prefix><date>[-n]`. |
| `stateDir` | `.tracegate/land` | Where batch state lives, relative to the checkout. |
| `worktreeDir` | the checkout's parent | Where the integration and deploy worktrees go (`<repo>-land-<batch>`, `<repo>-deploy-<batch>`). |
| `holdLabels` | `["hold"]` | A PR with one of these labels is left out. |
| `holdPrs` | `[]` | PR numbers to leave out. |
| `install` | `[]` | Commands run in the integration worktree after the merges, from the merged lockfiles, and again only when a lockfile changes. Pin the package manager here (for example `corepack enable`). |
| `union` | `[]` | Globs of list-like files, resolved hunk by hunk. |
| `ours` | `[]` | Globs of generated files, resolved to the integration side. |
| `generators` | `[]` | Commands that rewrite derived files; their output is committed. |
| `admission` | `[]` | Checks that read commits (pack version bumps, test admission, allowlist ceilings). Each may have a `fix`. |
| `quickGate` | `[]` | Statics, typechecks, lint, builds. |
| `fullGate` | `[]` | The full gate. `lane` ties an entry to its red packets. `alone` re-runs one file (`{file}`). `e2e: true` marks an e2e suite for the report. `env` adds variables. With no entries the full gate is reported as SKIPPED. |
| `autoFix` | `[]` | Known-drift fixers: `match` (a regex over the file name and failure text), `stages` (`admission`, `gate-quick`, `gate-full`), `run` (`{file}` is filled in). Each fix is committed and listed in the report. |
| `wideReach` | `[]` | Globs. A fix that touches one of them makes the full gate run once more. |
| `recheckTimeoutS` | `1800` | The timeout for re-running one file alone. |
| `commandTimeoutS` | `14400` | The timeout for any other command. |
| `deploy.install` | `install` | Installs in the deploy worktree. |
| `deploy.envFiles` | `[]` | Gitignored files copied from the checkout into the deploy worktree. |
| `deploy.env`, `deploy.windowOffEnv` | `{}` | Environment for the deploy steps. Use `windowOffEnv` to turn the hour-window check off. |
| `deploy.steps` | `[]` | Run in order (backend first). With none, the deploy is reported as skipped. |
| `deploy.certifyPaths`, `deploy.skipCertifyEnv` | none | What `--skip-certify` needs (above). |
| `deploy.verify` | none | The verifier (`{sha}`). Without it the report says "not verified". |
| `deploy.evidence` | none | Publishes the certification evidence (`{sha}`). |
| `cleanup` | `[]` | Commands run in the checkout after cleanup, for example pruning dangling pack links. |
| `loop`, `maxBatches` | `true`, `10` | Start the next batch, and at most how many per run. |

## Timing

On one 8-core machine under load, expect 15–30 minutes for the merges and conflicts,
about 10 for the quick gate, 60–150 for the full gate, and about 35 for the deploy,
including a 15-minute canary. Each command logs to its own file, so
`tail -f .tracegate/land/<batch>/logs/gate-full.log` shows a long step as it runs.
