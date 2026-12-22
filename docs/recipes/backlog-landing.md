# Landing a backlog that conflicts with itself

A merge train rejects a PR that doesn't merge cleanly. That is the right rule for a normal day. It stops working when many agent lanes have each built a feature for a week and every PR appends to the same few files: a string catalog, a route list, a registry, a lock file, a status table in the docs. Then most of the queue conflicts with the rest of the queue, each rebase is stale an hour later, and nothing lands.

This recipe is what worked once, in December 2026, for 162 open PRs of which 81 conflicted with the target branch or with each other. One combined tree was built, checked and landed in a day on an 8 GB laptop. Tracegate's train was not the tool for the merge step; its lanes, leases and ledger did the checking.

[`tracegate land-all`](../land-all.md) now does the merge step: it builds the combined tree, resolves the conflicts it can, gates it and lands it. This recipe is what that run taught, which still applies whether you use `land-all` or merge by hand: what to resolve how, what only the combined tree shows, and how to stop the jam forming again.

## Build the tree one PR at a time

With tracegate, start with `tracegate land-all run --plan`, then `run`. It merges one PR per merge commit in order, regenerates generated files after the merges, and stops on a conflict it can't settle with the file and the command to resume.

By hand, the same loop is:

```sh
# Resumable. One PR per merge commit, in PR-number order.
while read -r pr sha; do
  git merge-base --is-ancestor "$sha" HEAD && continue     # already in
  if ! git merge --no-ff -m "combined: #$pr" "$sha"; then
    for f in $(git diff --name-only --diff-filter=U); do
      ./resolve "$f" || { echo "stop at #$pr: $f"; exit 2; }   # your resolver, by class (below)
      git add -- "$f"
    done
    git commit --no-edit
  fi
  ./regenerate && git add -A                              # your generators && git commit -m "combined: generated files after #$pr"
done < prs.tsv
```

Keep a log of every resolution, with the base, ours and theirs text of anything the resolver was unsure about. A stop names one PR and one file, and the loop resumes there. 160 merges took about 25 minutes.

## Resolve by class

| Class | Examples | Rule |
|---|---|---|
| Generated | manifests, lock files, censuses, counts | Never merge. Run the generator after each merge. |
| Structured data | JSON registers, pin lists, eval suites | Merge as data: objects by key, arrays of objects by an identity field, arrays of strings as an ordered set, two versions to the higher. Refuse a file whose formatting can't be reproduced exactly. |
| Both sides appended | catalogs, route lists, import blocks, test lists | Keep both blocks, ours then theirs. |
| One line, two edits | a prose list that gained an item on each side, a status line | Word-level three-way merge. If it can't settle, keep both lines and log the hunk. |
| Real overlap | two PRs changed the same function | A person or an agent reads it. |

In `land-all`'s config, generated files go in `ours` and their commands in `generators`; appended-to files go in `union`; JSON is merged key by key. Everything else, including one line with two edits, stops for a person.

One rule cost a full rebuild: **when both sides append, drop a line as a duplicate only if it is a whole one-line declaration**, such as a catalog entry or an import. Dropping any line that also appears on the other side removes lines like `items.push({` and `});` from code that needed them, and the result still looks merged. `land-all` keeps both sides and parses every unioned `.ts` and `.json` file before the next merge for the same reason.

## What no single PR's check can see

A clean text merge is not a correct tree. This run found, only on the combined tree:

- Two PRs that added the same keys to a catalog, with different text.
- Code that one PR moved and another edited in its old place, so both copies survived: duplicate declarations, a component with two `return` statements.
- A permission rule from one PR that the test fixtures of forty files from other PRs didn't meet.
- Two PRs that each took the next version of the same versioned test suite.
- A bundle that passed its size budget until all the new screens were in it.
- Defects that belonged to one PR alone and had passed its light checks: a config file the loader rejected, lint errors, test files that didn't typecheck.

## Check in the order that fails fastest

1. Static boundary and format checks (seconds).
2. Typecheck. Duplicate declarations and stale call sites show here first.
3. The production build, with its own gates.
4. A [first lane](first-lane.md): the tests of the directories the PRs touched.
5. The quick static gate (lint, test typecheck, import rules).
6. The full gate, if there is time for it. Say plainly in the release note if there wasn't.

Each step stops at its first red, so expect several rounds. This run needed three of the typecheck, four of the build and three of the first lane. Run them under one lease each (`tracegate lease --class gate ...`) so they don't fight other sessions for memory. `land-all` runs steps 1 to 5 as its `quickGate` and step 6 as its `fullGate`, and takes no lease: on a machine other sessions share, run it when they are idle.

Sixty failing test files had about six causes. Group by cause before fixing, give each cause to one worker, and hold to one rule: fix the code or the fixture, never weaken the assertion. List every ratchet or allowlist that had to grow in the release note.

## Land it

- Retarget stacked PRs (a PR whose base is another PR's branch) to the target branch.
- Land exactly the checked commit. `land-all` opens one PR for the batch and merges it with `--match-head-commit`. By hand, fast-forward the target to it with one push. Either way each PR is then marked merged, because its head is contained in its base.
- Check the deploy machine's cloud sign-ins before the merge. This run landed and then stopped at the first deploy step, on a login that needed a person.
- Draw a line. PRs opened after the last check go in the next release. Two arrived in the last hour of this run, and including the first cost another 40 minutes of checks.

## Then go back to trains

This is a way out of a jam, not a way to work. What keeps the jam from forming:

- Generated files regenerated by the train, never committed by a PR.
- Append-only hot spots split per feature, so two PRs don't touch the same file.
- Versions allocated at landing time, not chosen by the author.
- A first lane and the quick static gate run on each PR before it is called ready.
