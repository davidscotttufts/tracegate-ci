// The drafts report's input, in bulk (docs/design/drafts.md §1):
//   - ONE paginated GraphQL query for the open PRs (`gh api graphql --paginate`, 100 a page,
//     until hasNextPage is false), never a fixed --limit and never a call per PR;
//   - ONE `git fetch` of refs/pull/*/head (and the PRs' bases) into refs/tracegate/.
// Any failed, refused, timed-out or unreadable page makes the whole list `unknown`: a partial
// list is never returned, because it would read as complete.
//
// Everything here only reads. Every command goes through guard(), which admits only the reads
// the report needs, so the code cannot merge, mark ready, close, convert, comment or push.
import { spawnSync } from 'node:child_process';

export const PAGE_SIZE = 100;
export const SHA = /^[0-9a-f]{40}$/;
// A branch name is data from GitHub. Only plain names are used in a refspec or a command.
export const SAFE_REF = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/;
export const SAFE_REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const SAFE_REMOTE = /^[A-Za-z0-9_.-]{1,100}$/;

export class ReadOnlyViolation extends Error {}

const GIT_READS = new Set(['fetch', 'merge-tree', 'rev-list', 'log', 'cherry', 'cat-file', 'for-each-ref', 'version', 'merge-base', 'rev-parse']);

/**
 * Throws unless `cmd args` only reads. gh: `api graphql` with a query (never a mutation, never
 * another endpoint or method) and `repo view`. git: the reads above; a fetch only into
 * refs/tracegate/ and never with a push or delete.
 */
export function guard(cmd, args) {
  let ok = false;
  if (cmd === 'gh') {
    if (args[0] === 'repo' && args[1] === 'view') ok = true;
    else if (args[0] === 'api' && args[1] === 'graphql') {
      const q = args.find((a) => a.startsWith('query='));
      const method = args.findIndex((a) => a === '-X' || a === '--method' || a.startsWith('--method=') || a.startsWith('-X'));
      ok = !!q && /^query=\s*query\b/.test(q) && !/\bmutation\b/.test(q) && method < 0;
    }
  } else if (cmd === 'git') {
    const sub = args[0];
    ok = GIT_READS.has(sub);
    if (sub === 'fetch') {
      const specs = args.slice(1).filter((a) => a.includes(':'));
      ok = specs.length > 0 && specs.every((s) => /^\+?refs\/[A-Za-z0-9._/*-]+:refs\/tracegate\/[A-Za-z0-9._/*-]+$/.test(s))
        && !args.some((a) => /^--(prune|delete|mirror|force)/.test(a) || a === '-d');
    }
  }
  if (!ok) throw new ReadOnlyViolation(`drafts: refused \`${cmd} ${args.slice(0, 2).join(' ')}\`: the drafts report only reads`);
}

/** Run a guarded command. Never throws for a failure: it returns it, so a caller can call it unknown. */
export function run(cmd, args, { cwd, timeoutMs = 120_000, input } = {}) {
  guard(cmd, args);
  const r = spawnSync(cmd, args, {
    cwd, input, encoding: 'utf8', maxBuffer: 1 << 30, timeout: timeoutMs, killSignal: 'SIGKILL',
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' },
  });
  const timedOut = r.error?.code === 'ETIMEDOUT';
  return { status: timedOut ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', timedOut, error: r.error && !timedOut ? r.error.message : null };
}

/** One line of a failure, safe to print (the text is another program's, so it is data). */
export const firstLine = (s) => String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean)?.replace(/[^\x20-\x7e]/g, '?').slice(0, 200) ?? '';

const failure = (what, r, timeoutMs) => (r.timedOut ? `${what} timed out after ${Math.round(timeoutMs / 1000)} s`
  : r.error ? `${what} could not start: ${firstLine(r.error)}` : `${what} failed (exit ${r.status}): ${firstLine(r.stderr) || 'no message'}`);

/**
 * Split gh's paginated output into its pages. `gh api --paginate` writes each page's JSON
 * back to back, with or without a newline between them. Throws on anything else.
 */
export function splitJson(text) {
  const out = []; let depth = 0; let start = -1; let inStr = false; let escd = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) { if (escd) escd = false; else if (ch === '\\') escd = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { if (depth === 0) throw new Error(`unexpected string at ${i}`); inStr = true; }
    else if (ch === '{' || ch === '[') { if (depth++ === 0) start = i; }
    else if (ch === '}' || ch === ']') { if (--depth < 0) throw new Error(`unbalanced at ${i}`); if (depth === 0) out.push(JSON.parse(text.slice(start, i + 1))); }
    else if (depth === 0 && !/\s/.test(ch)) throw new Error(`unexpected "${ch}" at ${i}`);
  }
  if (depth !== 0 || inStr) throw new Error('truncated');
  return out;
}

// The fields docs/design/drafts.md §1 lists. The rollup carries its commit oid, so a rollup
// for an older head is never read as the current one. `mergeable` is only shown beside
// merge-tree's answer when they disagree; no decision is made from it.
export const OPEN_PRS_QUERY = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: ${PAGE_SIZE}, after: $endCursor, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title isDraft author { login } createdAt updatedAt
        baseRefName headRefName headRefOid body additions deletions changedFiles mergeable
        commits(last: 1) { nodes { commit { oid statusCheckRollup { state
          contexts(first: 50) { totalCount nodes { __typename
            ... on StatusContext { context state }
            ... on CheckRun { name status conclusion } } } } } } }
        reviews(states: APPROVED, last: 30) { nodes { author { login } commit { oid } } }
        timelineItems(itemTypes: [READY_FOR_REVIEW_EVENT], last: 1) { nodes { ... on ReadyForReviewEvent { createdAt } } }
      }
    }
  }
}`;

const ROLLUP_STATES = new Set(['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED']);
const str = (x, max = 300) => (typeof x === 'string' ? x.slice(0, max) : null);

/** The head commit's rollup, or { readable: false } when it cannot be read. Pure. */
export function readRollup(node) {
  const nodes = node?.commits?.nodes;
  if (!Array.isArray(nodes) || nodes.length !== 1) return { readable: false, why: 'no head commit in the rollup' };
  const c = nodes[0]?.commit;
  if (!c || !SHA.test(c.oid ?? '')) return { readable: false, why: 'the rollup has no commit oid' };
  const r = c.statusCheckRollup;
  if (r === null || r === undefined) return { readable: true, oid: c.oid, state: null, contexts: [], total: 0 };
  if (!ROLLUP_STATES.has(r.state)) return { readable: false, why: 'the rollup state is unreadable' };
  const ctxNodes = Array.isArray(r.contexts?.nodes) ? r.contexts.nodes : [];
  const contexts = ctxNodes.map((n) => (n?.__typename === 'CheckRun'
    ? { name: str(n.name, 120) ?? '?', state: str(n.conclusion ?? n.status, 40) ?? '?' }
    : { name: str(n?.context, 120) ?? '?', state: str(n?.state, 40) ?? '?' }));
  return { readable: true, oid: c.oid, state: r.state, contexts, total: Number.isInteger(r.contexts?.totalCount) ? r.contexts.totalCount : contexts.length };
}

/** One GraphQL PR node as the report's PR. Returns null when the node is unreadable. Pure. */
export function normalizePr(n) {
  if (!n || !Number.isInteger(n.number) || n.number < 1 || !SHA.test(n.headRefOid ?? '') || typeof n.isDraft !== 'boolean'
    || typeof n.baseRefName !== 'string' || typeof n.headRefName !== 'string' || typeof n.createdAt !== 'string') return null;
  return {
    number: n.number,
    title: str(n.title) ?? '',
    isDraft: n.isDraft,
    author: str(n.author?.login, 100) ?? '(unknown)',
    createdAt: n.createdAt,
    updatedAt: str(n.updatedAt, 40),
    baseRefName: n.baseRefName.slice(0, 250),
    headRefName: n.headRefName.slice(0, 250),
    headRefOid: n.headRefOid,
    body: typeof n.body === 'string' ? n.body : '',
    additions: Number.isInteger(n.additions) ? n.additions : null,
    deletions: Number.isInteger(n.deletions) ? n.deletions : null,
    changedFiles: Number.isInteger(n.changedFiles) ? n.changedFiles : null,
    mergeable: ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'].includes(n.mergeable) ? n.mergeable : null,
    rollup: readRollup(n),
    approvals: (Array.isArray(n.reviews?.nodes) ? n.reviews.nodes : [])
      .map((r) => ({ login: str(r?.author?.login, 100) ?? '(unknown)', oid: SHA.test(r?.commit?.oid ?? '') ? r.commit.oid : null })),
    readyAt: str(n.timelineItems?.nodes?.[0]?.createdAt, 40),
  };
}

/**
 * Check gh's pages and turn them into PRs. Pure: returns { ok, prs, pages, unknown }. Any
 * error, missing connection, unreadable node, or a last page that says there are more makes
 * it `ok: false` with NO prs.
 */
export function readPages(pages) {
  const unknown = [];
  if (!pages.length) unknown.push('the open-PR query returned no page');
  const byNum = new Map();
  pages.forEach((p, i) => {
    if (Array.isArray(p?.errors) && p.errors.length) { unknown.push(`page ${i + 1} of the open-PR query has errors: ${firstLine(p.errors[0]?.message)}`); return; }
    const conn = p?.data?.repository?.pullRequests;
    if (!conn || !Array.isArray(conn.nodes) || typeof conn.pageInfo?.hasNextPage !== 'boolean') { unknown.push(`page ${i + 1} of the open-PR query is unreadable`); return; }
    const last = i === pages.length - 1;
    if (conn.pageInfo.hasNextPage === last) unknown.push(last ? `the open-PR query stopped after page ${i + 1}, which says more pages follow` : `page ${i + 1} says it is the last, but more pages followed`);
    conn.nodes.forEach((n, k) => {
      const pr = normalizePr(n);
      if (!pr) unknown.push(`PR ${k + 1} on page ${i + 1} is unreadable`);
      else byNum.set(pr.number, pr);
    });
  });
  if (unknown.length) return { ok: false, prs: [], pages: pages.length, unknown };
  return { ok: true, prs: [...byNum.values()].sort((a, b) => a.number - b.number), pages: pages.length, unknown: [] };
}

/** The repository as { owner, name }: --repo, else `gh repo view`. */
export function resolveRepo(repo, { cwd, timeoutMs }) {
  if (repo && repo !== true) {
    if (!SAFE_REPO.test(repo)) return { ok: false, why: `--repo must be <owner>/<name>, not "${firstLine(repo)}"` };
    const [owner, name] = repo.split('/');
    return { ok: true, owner, name };
  }
  const r = run('gh', ['repo', 'view', '--json', 'nameWithOwner'], { cwd, timeoutMs });
  if (r.status !== 0) return { ok: false, why: failure('`gh repo view`', r, timeoutMs) };
  let nwo = null; try { nwo = JSON.parse(r.stdout).nameWithOwner; } catch { /* below */ }
  if (typeof nwo !== 'string' || !SAFE_REPO.test(nwo)) return { ok: false, why: '`gh repo view` returned no readable repository name' };
  const [owner, name] = nwo.split('/');
  return { ok: true, owner, name };
}

/** Every open PR, in one paginated query. { ok, prs, pages, unknown }. */
export function fetchOpenPrs({ owner, name, cwd, timeoutMs = 120_000 }) {
  const r = run('gh', ['api', 'graphql', '--paginate', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${OPEN_PRS_QUERY}`], { cwd, timeoutMs });
  if (r.status !== 0) return { ok: false, prs: [], pages: 0, unknown: [failure('the open-PR query', r, timeoutMs)] };
  let pages;
  try { pages = splitJson(r.stdout); } catch (e) { return { ok: false, prs: [], pages: 0, unknown: [`the open-PR query's output is unreadable (${e.message})`] }; }
  return readPages(pages);
}

/**
 * ONE git fetch: every refs/pull/N/head into refs/tracegate/pr/N, and each PR base into
 * refs/tracegate/base/<base>. Then, locally: which heads are present, the base oids, and
 * each head's committer date. Returns { ok, why, present:Set, bases:Map, dates:Map }.
 */
export function fetchHeads(dir, prs, { remote = 'origin', timeoutMs = 300_000 } = {}) {
  const res = { ok: true, why: null, present: new Set(), bases: new Map(), dates: new Map() };
  if (!SAFE_REMOTE.test(remote)) return { ...res, ok: false, why: `drafts.remote "${firstLine(remote)}" is not a plain remote name` };
  const bases = [...new Set(prs.map((p) => p.baseRefName))].filter((b) => SAFE_REF.test(b));
  const specs = ['+refs/pull/*/head:refs/tracegate/pr/*', ...bases.map((b) => `+refs/heads/${b}:refs/tracegate/base/${b}`)];
  const f = run('git', ['fetch', '--no-tags', '--quiet', '--no-write-fetch-head', remote, ...specs], { cwd: dir, timeoutMs });
  if (f.status !== 0) return { ...res, ok: false, why: failure('the git fetch of the PR heads', f, timeoutMs) };
  const refs = run('git', ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/tracegate/base/'], { cwd: dir, timeoutMs });
  if (refs.status === 0) for (const l of refs.stdout.split('\n')) { const m = /^refs\/tracegate\/base\/(\S+) ([0-9a-f]{40})$/.exec(l); if (m) res.bases.set(m[1], m[2]); }
  const oids = [...new Set(prs.map((p) => p.headRefOid))];
  if (oids.length) {
    const cf = run('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { cwd: dir, timeoutMs, input: oids.join('\n') + '\n' });
    if (cf.status === 0) for (const l of cf.stdout.split('\n')) { const m = /^([0-9a-f]{40}) commit$/.exec(l); if (m) res.present.add(m[1]); }
    const have = oids.filter((o) => res.present.has(o));
    if (have.length) {
      const lg = run('git', ['log', '--no-walk=unsorted', '--stdin', '--format=%H %cI'], { cwd: dir, timeoutMs, input: have.join('\n') + '\n' });
      if (lg.status === 0) for (const l of lg.stdout.split('\n')) { const m = /^([0-9a-f]{40}) (\S+)$/.exec(l); if (m) res.dates.set(m[1], m[2]); }
    }
  }
  return res;
}
