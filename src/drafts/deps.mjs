// Dependencies between PRs (docs/design/drafts.md §2).
//
// A PR body may carry a block, matched case-sensitively at the start of a line:
//   Tracegate-Waits-For: #123, #456
//   Tracegate-Owner: <session or login>
//   Tracegate-Draft-Reason: <one line>
// Older prose ("Waits for #123", "Depends on #123", "Blocked by #123", "after #123") is a HINT:
// shown as unconfirmed, counted separately, never used to say a PR is ready.
//
// PR text is data. It is parsed only with the fixed patterns below and returned as plain
// values; nothing in it is run, fetched or followed. Only `#<digits>` in this repository counts.
import { firstLine, run } from './fetch.mjs';

// Enough for any real block; a huge body is not scanned past it.
export const MAX_BODY = 65_536;
const NUM = /^#([1-9]\d{0,8})$/;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9._@:/-]{0,99}$/;
const HINT = /(?:^|[^A-Za-z0-9_])(waits? for|depends on|blocked by|after)[ \t]+#([1-9]\d{0,8})(?![\w/#])/gi;

/** The block and the hints in one PR body. Pure. */
export function parseBody(body, self) {
  const text = typeof body === 'string' ? body.slice(0, MAX_BODY) : '';
  const waits = new Set(); const hints = new Set(); const malformed = [];
  let owner = null; let reason = null;
  for (const m of text.matchAll(/^Tracegate-Waits-For:(.*)$/gm)) {
    const toks = m[1].split(/[,\s]+/).filter(Boolean);
    if (!toks.length) malformed.push('Tracegate-Waits-For: (empty)');
    for (const tok of toks) {
      const n = NUM.exec(tok);
      if (!n) malformed.push(`Tracegate-Waits-For: ${tok.slice(0, 40)}`);
      else if (Number(n[1]) === self) malformed.push(`Tracegate-Waits-For: #${self} (itself)`);
      else waits.add(Number(n[1]));
    }
  }
  const o = /^Tracegate-Owner:(.*)$/m.exec(text);
  if (o) { const v = o[1].trim(); if (OWNER.test(v)) owner = v; else malformed.push(`Tracegate-Owner: ${v.slice(0, 40) || '(empty)'}`); }
  const r = /^Tracegate-Draft-Reason:(.*)$/m.exec(text);
  if (r) reason = r[1].trim().slice(0, 200) || null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('Tracegate-')) continue;
    for (const h of line.matchAll(HINT)) { const n = Number(h[2]); if (n !== self && !waits.has(n)) hints.add(n); }
  }
  return { waits: [...waits].sort((a, b) => a - b), hints: [...hints].sort((a, b) => a - b), owner, reason, malformed };
}

/** Map number → { waits, hints, owner, reason, malformed } for every open PR. Pure. */
export function buildGraph(prs) {
  const g = new Map();
  for (const p of prs) g.set(p.number, parseBody(p.body, p.number));
  return g;
}

const edgesOf = (g, n, { hints = true } = {}) => { const e = g.get(n); return e ? (hints ? [...e.waits, ...e.hints] : e.waits) : []; };

/**
 * Cycles in the combined graph (confirmed and hints), by DFS (Tarjan's strongly connected
 * components). Returns { inCycle: Set, cycles: [{ path: [a, b, …, a], confirmed }] }: every
 * PR in any cycle, and one shortest cycle through the lowest PR of each component. Pure.
 */
export function findCycles(g) {
  const index = new Map(); const low = new Map(); const onStack = new Set(); const stack = []; const sccs = []; let i = 0;
  const visit = (v) => {
    index.set(v, i); low.set(v, i); i++; stack.push(v); onStack.add(v);
    for (const w of edgesOf(g, v)) {
      if (!g.has(w)) continue;
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
    }
    if (low.get(v) === index.get(v)) { const c = []; let w; do { w = stack.pop(); onStack.delete(w); c.push(w); } while (w !== v); if (c.length > 1) sccs.push(c); }
  };
  for (const v of [...g.keys()].sort((a, b) => a - b)) if (!index.has(v)) visit(v);
  const inCycle = new Set(sccs.flat());
  const cycles = sccs.map((c) => {
    const set = new Set(c); const s = Math.min(...c);
    const prev = new Map([[s, null]]); const q = [s]; let end = null;
    while (q.length && end === null) {
      const u = q.shift();
      for (const w of edgesOf(g, u).filter((x) => set.has(x)).sort((a, b) => a - b)) {
        if (w === s) { end = u; break; }
        if (!prev.has(w)) { prev.set(w, u); q.push(w); }
      }
    }
    const path = []; for (let u = end; u !== null; u = prev.get(u)) path.unshift(u);
    path.push(s);
    const confirmed = path.slice(0, -1).every((u, k) => g.get(u).waits.includes(path[k + 1]));
    return { path, confirmed };
  }).sort((a, b) => a.path[0] - b.path[0]);
  return { inCycle, cycles };
}

/**
 * Every wait target that is not an open PR, looked up in batched GraphQL queries (aliases of
 * issueOrPullRequest, up to `batch` a query; no call per PR). Returns Map number →
 * 'merged' | 'closed' | 'unknown', and Map number → why for each unknown.
 */
export function resolveTargets(numbers, { owner, name, cwd, timeoutMs = 60_000, batch = 100 }) {
  const out = new Map(); const unknown = new Map();
  const list = [...new Set(numbers)].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
  for (let k = 0; k < list.length; k += batch) {
    const chunk = list.slice(k, k + batch);
    const fields = chunk.map((n) => `p${n}: issueOrPullRequest(number: ${n}) { __typename ... on PullRequest { number state } ... on Issue { number state } }`).join('\n    ');
    const query = `query($owner: String!, $name: String!) {\n  repository(owner: $owner, name: $name) {\n    ${fields}\n  }\n}`;
    const r = run('gh', ['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${query}`], { cwd, timeoutMs });
    let repo = null;
    if (r.status === 0) { try { const j = JSON.parse(r.stdout); if (!j.errors?.length) repo = j.data?.repository ?? null; } catch { /* unknown below */ } }
    if (!repo) {
      const why = r.timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s` : r.status !== 0 ? `failed: ${firstLine(r.stderr) || `exit ${r.status}`}` : 'unreadable';
      for (const n of chunk) { out.set(n, 'unknown'); unknown.set(n, `the batched lookup ${why}`); }
      continue;
    }
    for (const n of chunk) {
      const v = repo[`p${n}`];
      if (v?.__typename === 'PullRequest' && v.state === 'MERGED') out.set(n, 'merged');
      else if (v?.__typename === 'PullRequest' && v.state === 'CLOSED') out.set(n, 'closed');
      else { out.set(n, 'unknown'); unknown.set(n, v?.__typename === 'Issue' ? 'an issue, not a PR' : v?.state === 'OPEN' ? 'open, but not in the open-PR list' : 'not found'); }
    }
  }
  return { states: out, unknown };
}

/**
 * Each open PR's waits, classified. `state` is 'open' | 'merged' | 'closed' | 'unknown'. Pure,
 * given the open set and the resolved states.
 */
export function waitsOf(g, n, open, resolved) {
  const e = g.get(n); if (!e) return [];
  const st = (t) => (open.has(t) ? 'open' : resolved.get(t) ?? 'unknown');
  return [...e.waits.map((t) => ({ pr: t, confirmed: true, state: st(t) })), ...e.hints.map((t) => ({ pr: t, confirmed: false, state: st(t) }))];
}

/**
 * The longest chain of OPEN confirmed waits from `n` (PRs in a cycle are not followed).
 * Returns [first, …, last]: the PR `n` waits on whose own chain is longest, then its chain.
 * Pure.
 */
export function longestChain(g, n, open, inCycle, { hints = false } = {}) {
  const memo = new Map();
  const depth = (v, seen) => {
    if (memo.has(v)) return memo.get(v);
    let best = [];
    for (const w of edgesOf(g, v, { hints }).filter((x) => open.has(x) && !inCycle.has(x) && !seen.has(x)).sort((a, b) => a - b)) {
      const c = [w, ...depth(w, new Set([...seen, w]))];
      if (c.length > best.length) best = c;
    }
    memo.set(v, best);
    return best;
  };
  return depth(n, new Set([n]));
}

/** Open PRs `n` reaches through open waits (transitively), confirmed-only or with hints. Pure. */
export function reach(g, n, open, { hints }) {
  const seen = new Set(); const q = [n];
  while (q.length) { const u = q.shift(); for (const w of edgesOf(g, u, { hints })) if (open.has(w) && w !== n && !seen.has(w)) { seen.add(w); q.push(w); } }
  return seen;
}

/**
 * Blockers: for every open PR any of `drafts` waits on, directly or transitively, the drafts
 * it frees. Confirmed edges and hints are counted separately; ranked by confirmed count, then
 * hints, then PR number. Pure.
 */
export function rankBlockers(g, drafts, open) {
  const conf = new Map(); const all = new Map();
  for (const d of drafts) {
    for (const b of reach(g, d, open, { hints: false })) conf.set(b, (conf.get(b) ?? new Set()).add(d));
    for (const b of reach(g, d, open, { hints: true })) all.set(b, (all.get(b) ?? new Set()).add(d));
  }
  return [...all.keys()].map((b) => {
    const c = conf.get(b) ?? new Set();
    const h = [...all.get(b)].filter((d) => !c.has(d));
    return { pr: b, confirmed: c.size, hints: h.length, frees: [...c].sort((x, y) => x - y), freesUnconfirmed: h.sort((x, y) => x - y) };
  }).sort((a, b) => b.confirmed - a.confirmed || b.hints - a.hints || a.pr - b.pr);
}
