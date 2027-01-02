// Trial merges and containment, all local (docs/design/drafts.md §1).
//
// Conflicts come from `git merge-tree --write-tree`, never from GitHub's `mergeable`: that can
// report conflicts in files that merge cleanly under .gitattributes rules, and it is computed
// lazily (often UNKNOWN). merge-tree writes objects only; it touches no ref, index or worktree.
//
// Containment counts only what is certain: the draft's head is an ancestor of the other PR's
// head, or every commit of the draft has a patch-equivalent commit there (`git cherry` prints
// no `+` line). Nothing fuzzier: a false "close" suggestion costs more than a missed one.
import { run } from './fetch.mjs';

export const MERGE_TREE_MIN = [2, 38];

/** git's version as [major, minor], or null when it cannot be read. */
export function gitVersion(dir, { timeoutMs = 30_000 } = {}) {
  const r = run('git', ['version'], { cwd: dir, timeoutMs });
  const m = r.status === 0 ? /git version (\d+)\.(\d+)/.exec(r.stdout) : null;
  return m ? [Number(m[1]), Number(m[2])] : null;
}
export const mergeTreeSupported = (v) => !!v && (v[0] > MERGE_TREE_MIN[0] || (v[0] === MERGE_TREE_MIN[0] && v[1] >= MERGE_TREE_MIN[1]));

/**
 * Merge `head` into `base` in memory. Returns { state: 'clean' } | { state: 'conflict', files }
 * | { state: 'unknown', why }. `version` is gitVersion()'s answer.
 */
export function trialMerge(dir, baseOid, headOid, { version, timeoutMs = 60_000 } = {}) {
  if (!mergeTreeSupported(version)) return { state: 'unknown', why: `git ${version ? version.join('.') : '(unreadable version)'} has no \`merge-tree --write-tree\` (needs ${MERGE_TREE_MIN.join('.')})` };
  const r = run('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', baseOid, headOid], { cwd: dir, timeoutMs });
  if (r.timedOut) return { state: 'unknown', why: `git merge-tree timed out after ${Math.round(timeoutMs / 1000)} s` };
  if (r.status === 0) return { state: 'clean' };
  if (r.status === 1) {
    const lines = r.stdout.split('\n');
    const files = [];
    for (const l of lines.slice(1)) { if (!l) break; if (!files.includes(l)) files.push(l); }
    if (/^[0-9a-f]{40}$/.test(lines[0]) && files.length) return { state: 'conflict', files };
    return { state: 'unknown', why: 'git merge-tree reported a conflict it did not name' };
  }
  return { state: 'unknown', why: `git merge-tree failed (exit ${r.status ?? '?'})` };
}

/**
 * The commits and touched files of `base..head`, cached by the pair. Returns
 * { ok, commits: Set, files: Set } (ok: false when git could not read it).
 */
export function makeRangeReader(dir, { timeoutMs = 60_000 } = {}) {
  const cache = new Map();
  return (baseOid, headOid) => {
    const key = `${baseOid}..${headOid}`;
    if (cache.has(key)) return cache.get(key);
    const r = run('git', ['log', '--format=%x00%H', '--name-only', headOid, `^${baseOid}`], { cwd: dir, timeoutMs });
    let v = { ok: false, commits: new Set(), files: new Set() };
    if (r.status === 0) {
      v = { ok: true, commits: new Set(), files: new Set() };
      for (const l of r.stdout.split('\n')) {
        if (!l) continue;
        if (l.startsWith('\0')) v.commits.add(l.slice(1)); else v.files.add(l);
      }
    }
    cache.set(key, v);
    return v;
  };
}

/** True when `git cherry upstream head` prints lines and none of them is `+`; null if git failed. */
export function patchContained(dir, upstreamOid, headOid, { timeoutMs = 60_000 } = {}) {
  const r = run('git', ['cherry', upstreamOid, headOid], { cwd: dir, timeoutMs });
  if (r.status !== 0) return null;
  const lines = r.stdout.split('\n').filter(Boolean);
  return lines.length > 0 && lines.every((l) => l.startsWith('- '));
}

/**
 * Is `d` contained in `o`? Both are { number, headRefOid, headRefName, baseRefName } with
 * `baseOid` = d's base. Returns { contained: true, how: 'ancestor'|'patch' } | { contained:
 * false } | { contained: null, why }. `range` is makeRangeReader()'s reader.
 */
export function containedIn(dir, d, o, baseOid, range, opts = {}) {
  if (d.number === o.number) return { contained: false };
  const mine = range(baseOid, d.headRefOid);
  if (!mine.ok) return { contained: null, why: `could not read #${d.number}'s commits` };
  if (!mine.commits.size) return { contained: false }; // nothing of its own: not "in" anything
  const theirs = range(baseOid, o.headRefOid);
  if (!theirs.ok) return { contained: null, why: `could not read #${o.number}'s commits` };
  if (o.headRefOid === d.headRefOid || theirs.commits.has(d.headRefOid)) return { contained: true, how: 'ancestor' };
  // Patch-equivalent commits touch the same files, so a draft touching a file #o never does
  // cannot be patch-contained in it: only then is it worth asking git cherry.
  for (const f of mine.files) if (!theirs.files.has(f)) return { contained: false };
  const p = patchContained(dir, o.headRefOid, d.headRefOid, opts);
  if (p === null) return { contained: null, why: `git cherry #${o.number} #${d.number} failed` };
  return p ? { contained: true, how: 'patch' } : { contained: false };
}

/**
 * The open PR `d` is contained in, if any. Never a PR stacked on `d` (directly or further up
 * the stack): that one contains d by construction, and closing the base of a stack strands
 * it. When two PRs contain each other, only the newer (higher number) is the duplicate.
 * Prefers a PR that is ready over a draft, then the lowest number. Returns
 * { pr, how } | null | { unknown: why }.
 */
export function findContainer(dir, d, open, baseOid, range, opts = {}) {
  const byHead = new Map(open.map((p) => [p.headRefName, p]));
  const stackedOnD = (o) => { const seen = new Set(); for (let b = o.baseRefName; byHead.has(b) && !seen.has(b); b = byHead.get(b).baseRefName) { if (b === d.headRefName) return true; seen.add(b); } return false; };
  const hits = []; let unknown = null;
  for (const o of open) {
    if (o.number === d.number || stackedOnD(o) || !opts.present?.(o.headRefOid)) continue;
    const c = containedIn(dir, d, o, baseOid, range, opts);
    if (c.contained === null) { unknown ??= c.why; continue; }
    if (!c.contained) continue;
    if (o.number > d.number) { // mutual containment: the newer one is the duplicate
      const back = containedIn(dir, o, d, baseOid, range, opts);
      if (back.contained) continue;
    }
    hits.push({ pr: o.number, how: c.how, isDraft: o.isDraft });
  }
  if (hits.length) { hits.sort((a, b) => Number(a.isDraft) - Number(b.isDraft) || a.pr - b.pr); return { pr: hits[0].pr, how: hits[0].how }; }
  return unknown ? { unknown } : null;
}
