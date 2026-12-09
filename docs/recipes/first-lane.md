# A first lane on a small machine

A long gate reports a red only at the end. On an 8 GB laptop running two test workers, one backend lane took 97 to 108 minutes, and a red train cost that much before anyone knew. A first lane runs the tests most likely to be red before the gate starts, and stops there if they fail.

```sh
#!/usr/bin/env bash
# first-lane.sh: the likeliest reds, before the full gate.
set -euo pipefail
FIRST=(test/features)                 # the directory your changes mostly touch
EXTRA=(                               # one line per past red: the date and the cause
  test/access-ratchet.test.ts         # 2026-12-08: a new caller the ratchet didn't list
)
npx tracegate lease --class gate --tokens 2 --label first-lane -- \
  npx vitest run "${FIRST[@]}" "${EXTRA[@]}"
```

Call it from your own wrapper, then start the gate you already have.

Measured on that machine (December 2026, about 430 test files in the first lane):
- A red in the first lane stopped the run after about 17.5 minutes. The same red used to appear after the full backend lane.
- A green first lane added about 17.6 minutes to the gate, because the full gate runs those files again.

Rules that kept it honest:
- **It adds to the gate and replaces nothing.** A green first lane proves nothing about the rest. The full gate still decides.
- **Each red that reached the full gate adds a line to `EXTRA`**, with the date and the cause. A red that the first lane could have caught and didn't is the signal to grow it.
- **It runs under the same queue as the gate** (`tracegate lease`), so it doesn't start beside another heavy job and cause load reds.
- **It needs a switch to turn it off** for runs that execute no tests at all.

Try [Conductor's fail-first order](../guide.md#conductor) first: it ranks recent failures to the front inside one lane, from recorded history, and costs nothing on green. A first lane is for a gate you can't reorder, such as a shared script that typechecks and builds for ten minutes before any test runs, or a repository that carries another project's gate unchanged.
