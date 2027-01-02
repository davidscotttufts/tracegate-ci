// `tracegate drafts`: a read-only report over the open drafts (docs/design/drafts.md §1).
// One next action per draft, blockers ranked. It only suggests: it never merges, marks ready,
// closes or converts a draft, never pushes, and prints the command a person would run.
//
//   drafts [--json] [--owner <o>] [--repo <owner/name>] [--include-ready]
//
// Exit 0 when the report is complete; 2 when any part is unknown (the report is still printed,
// with those parts marked). A failed page prints no list at all.
import { ctx } from '../config.mjs';
import { readTsv } from '../ledger.mjs';
import { buildGraph, findCycles, longestChain, rankBlockers, resolveTargets, waitsOf } from './deps.mjs';
import { SAFE_REF, fetchHeads, fetchOpenPrs, resolveRepo } from './fetch.mjs';
import { findContainer, gitVersion, makeRangeReader, trialMerge } from './merge.mjs';

export const SCHEMA_ID = 'tracegate.drafts/v1';
// In this order: the first that applies is the draft's next action.
export const ACTIONS = ['ask the owner', 'close', 'waiting on', 'merge main', 'run checks', 'ready for review'];
export const DEFAULTS = Object.freeze({ staleDays: 14, remote: 'origin', fetchTimeoutS: 120, gitTimeoutS: 300 });

const DAY = 86_400_000;

/**
 * Print untrusted text (a title, a branch name, an owner) safely: control characters, C1
 * codes and bidirectional overrides are shown as escapes, never sent to the terminal, and
 * the text is cut to `max` characters.
 */
export function esc(s, max = 80) {
  let out = '';
  for (const ch of String(s ?? '')) {
    const c = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (c < 0x20 || c === 0x7f || (c >= 0x80 && c < 0xa0) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0x200e || c === 0x200f || c === 0x061c) {
      out += c <= 0xff ? `\\x${c.toString(16).padStart(2, '0')}` : `\\u{${c.toString(16)}}`;
    } else out += ch;
  }
  return [...out].length > max ? `${[...out].slice(0, max - 1).join('')}…` : out;
}

const sameSha = (a, b) => !!a && !!b && a.length >= 12 && b.length >= 12 && (a.startsWith(b) || b.startsWith(a));

/** The `drafts` block of tracegate.config.json, with defaults. */
export function settings(raw) {
  const s = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
  for (const k of ['staleDays', 'fetchTimeoutS', 'gitTimeoutS']) if (!(Number(s[k]) > 0)) throw new Error(`drafts.${k} must be a positive number`);
  return s;
}

/** The checks on the exact head: from the rollup only when its oid is the head's. Pure. */
export function checksOnHead(pr) {
  const r = pr.rollup;
  if (!r?.readable) return { state: 'unknown', on: null, why: r?.why ?? 'the rollup is unreadable' };
  if (r.oid !== pr.headRefOid) return { state: 'none', on: 'older-head', rollupOid: r.oid, why: `none on this head (the last result is for ${r.oid.slice(0, 12)}, an older head)` };
  if (r.state === null) return { state: 'none', on: 'head', why: 'none on this head' };
  const state = r.state === 'SUCCESS' ? 'passed' : r.state === 'FAILURE' || r.state === 'ERROR' ? 'failed' : 'pending';
  return { state, on: 'head', contexts: r.contexts, total: r.total };
}

/**
 * What a merge of the base would void on the current head: its statuses, the approvals of
 * this head and its pre-checks. A merge moves the head, and each of these is tied to it. Pure.
 */
export function voidedBy(pr, checks, prechecks) {
  const statuses = checks.on === 'head' ? (checks.contexts ?? []).map((c) => `${c.name} (${c.state})`) : [];
  const more = checks.on === 'head' && checks.total > statuses.length ? checks.total - statuses.length : 0;
  if (more) statuses.push(`${more} more`);
  if (checks.on === 'head' && !statuses.length && checks.state !== 'none') statuses.push(`the combined status (${checks.state})`);
  const approvals = pr.approvals.filter((a) => a.oid === pr.headRefOid).map((a) => a.login);
  const precheck = prechecks.map((p) => `${p.job || 'pre-check'} (${p.verdict})`);
  return { statuses, approvals, precheck };
}

/** The first of the six next actions that applies. Pure. */
export function nextAction(d) {
  const ask = [
    ...d.unknownParts.map((u) => `unknown: ${u}`),
    ...(d.cycle ? [`in a wait cycle: ${d.cycle.map((n) => `#${n}`).join(' → ')}`] : []),
    ...d.waits.filter((w) => w.state === 'closed').map((w) => `waits on #${w.pr}, which was closed unmerged`),
    ...(d.staleDays !== null && d.idleDays >= d.staleDays ? [`no push for ${Math.floor(d.idleDays)} days`] : []),
  ];
  if (ask.length) return { action: 'ask the owner', detail: ask.join('; ') };
  if (d.containedIn) {
    return { action: 'close', pr: d.containedIn.pr, detail: `contained in #${d.containedIn.pr} (${d.containedIn.how === 'ancestor' ? 'its head is an ancestor' : 'every commit is patch-equivalent'})`,
      command: `gh pr close ${d.number} --comment "Contained in #${d.containedIn.pr}"` };
  }
  if (d.chain.length) {
    return { action: 'waiting on', pr: d.chain[0], detail: `waiting on #${d.chain[0]}${d.chainConfirmed ? '' : ' (unconfirmed)'}${d.chain.length > 1 ? `, chain ${d.chain.map((n) => `#${n}`).join(' → ')}` : ''}` };
  }
  if (d.merge.state === 'conflict') {
    const v = d.voids;
    const lost = [`statuses: ${v.statuses.join(', ') || 'none'}`, `approvals: ${v.approvals.join(', ') || 'none'}`, `pre-check: ${v.precheck.join(', ') || 'none'}`];
    return { action: 'merge main', detail: `conflicts with ${d.baseRefName} in ${d.merge.files.join(', ')}; a merge moves the head and voids its ${lost.join('; ')}`,
      voids: v, command: SAFE_REF.test(d.baseRefName) ? `git fetch origin ${d.baseRefName} && git merge origin/${d.baseRefName}` : null };
  }
  const passed = d.checks.state === 'passed' || (d.checks.state === 'none' && d.precheck?.verdict === 'passed');
  if (!passed) {
    const why = d.checks.state === 'failed' ? 'checks failed on this head' : d.checks.state === 'pending' ? 'checks still running on this head'
      : d.precheck?.verdict === 'failed' ? 'the pre-check failed on this head' : d.checks.why;
    return { action: 'run checks', detail: why, command: 'tracegate pr --post-status' };
  }
  const stale = d.waits.filter((w) => w.state === 'merged').map((w) => `#${w.pr}`);
  return { action: 'ready for review', detail: `checks passed on this head and it waits for nothing${stale.length ? ` (drop the stale wait on ${stale.join(', ')})` : ''}`, command: `gh pr ready ${d.number}` };
}

/** Build the whole report. Reads GitHub once (plus one batched lookup) and git locally. */
export function buildReport(o = {}, { now = Date.now() } = {}) {
  const c = ctx(); const s = settings(c.drafts);
  const dir = c.root; const fetchMs = s.fetchTimeoutS * 1000; const gitMs = s.gitTimeoutS * 1000;
  const rep = { schema: SCHEMA_ID, generatedAt: new Date(now).toISOString(), repo: null, complete: false, unknown: [], pages: 0, counts: { open: 0, drafts: 0, listed: 0 }, owner: o.owner && o.owner !== true ? String(o.owner) : null, includeReady: !!o['include-ready'], drafts: [], blockers: [], cycles: [], staleWaits: [], malformed: [] };

  const repo = resolveRepo(o.repo, { cwd: dir, timeoutMs: fetchMs });
  if (!repo.ok) { rep.unknown.push(repo.why); return rep; }
  rep.repo = `${repo.owner}/${repo.name}`;
  const got = fetchOpenPrs({ owner: repo.owner, name: repo.name, cwd: dir, timeoutMs: fetchMs });
  if (!got.ok) { rep.unknown.push(...got.unknown); return rep; } // never a partial list

  const prs = got.prs;
  rep.pages = got.pages;
  const open = new Set(prs.map((p) => p.number));
  const g = buildGraph(prs);
  const { inCycle, cycles } = findCycles(g);
  const targets = [...g.values()].flatMap((e) => [...e.waits, ...e.hints]).filter((t) => !open.has(t));
  const resolved = targets.length ? resolveTargets(targets, { owner: repo.owner, name: repo.name, cwd: dir, timeoutMs: fetchMs }) : { states: new Map(), unknown: new Map() };

  const version = gitVersion(dir);
  const heads = fetchHeads(dir, prs, { remote: s.remote, timeoutMs: gitMs });
  if (!heads.ok) rep.unknown.push(heads.why);
  const range = makeRangeReader(dir, { timeoutMs: gitMs });
  const prechecks = readTsv('precheck-');

  const ownerOf = (p) => g.get(p.number).owner ?? p.author;
  const inScope = prs.filter((p) => (p.isDraft || rep.includeReady) && (!rep.owner || ownerOf(p) === rep.owner));
  rep.counts = { open: prs.length, drafts: prs.filter((p) => p.isDraft).length, listed: inScope.length };

  for (const p of inScope) {
    const e = g.get(p.number);
    const unknownParts = [];
    const baseOid = heads.ok && SAFE_REF.test(p.baseRefName) ? heads.bases.get(p.baseRefName) ?? null : null;
    const present = heads.ok && heads.present.has(p.headRefOid);
    const checks = checksOnHead(p);
    if (checks.state === 'unknown') unknownParts.push(`checks (${checks.why})`);
    const rows = baseOid ? prechecks.filter((r) => sameSha(r.head, p.headRefOid) && sameSha(r.base, baseOid)) : [];
    const precheck = rows.sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] ?? null;

    let merge;
    if (!heads.ok) merge = { state: 'unknown', why: 'the PR heads were not fetched' };
    else if (!SAFE_REF.test(p.baseRefName)) merge = { state: 'unknown', why: 'the base branch name is not a plain name' };
    else if (!baseOid) merge = { state: 'unknown', why: `base ${p.baseRefName} was not fetched` };
    else if (!present) merge = { state: 'unknown', why: 'this head was not fetched (it may have moved since the query)' };
    else merge = trialMerge(dir, baseOid, p.headRefOid, { version, timeoutMs: gitMs });
    const github = p.mergeable;
    const disagrees = (merge.state === 'clean' && github === 'CONFLICTING') || (merge.state === 'conflict' && github === 'MERGEABLE');
    if (merge.state === 'unknown') unknownParts.push(`merge (${merge.why})`);

    let containedIn = null;
    if (p.isDraft && baseOid && present) {
      const f = findContainer(dir, p, prs, baseOid, range, { timeoutMs: gitMs, present: (oid) => heads.present.has(oid) });
      if (f?.unknown) unknownParts.push(`containment (${f.unknown})`);
      else containedIn = f;
    } else if (p.isDraft && heads.ok) unknownParts.push('containment (the head or base was not fetched)');

    const lastCommitAt = heads.dates.get(p.headRefOid) ?? null;
    if (!lastCommitAt) unknownParts.push('last push (the head commit was not read)');
    const idleDays = lastCommitAt ? (now - Date.parse(lastCommitAt)) / DAY : 0;

    const waits = waitsOf(g, p.number, open, resolved.states);
    for (const w of waits.filter((x) => x.state === 'unknown')) unknownParts.push(`wait on #${w.pr} (${resolved.unknown.get(w.pr) ?? 'not resolved'})`);
    const conf = longestChain(g, p.number, open, inCycle);
    const chain = conf.length ? conf : longestChain(g, p.number, open, inCycle, { hints: true });
    const cyc = inCycle.has(p.number) ? (cycles.find((x) => x.path.includes(p.number))?.path ?? [p.number]) : null;

    const d = {
      number: p.number, title: p.title, isDraft: p.isDraft, author: p.author, owner: ownerOf(p), ownerFrom: e.owner ? 'block' : 'author',
      reason: e.reason, createdAt: p.createdAt, ageDays: Math.max(0, Math.floor((now - Date.parse(p.createdAt)) / DAY)),
      lastCommitAt, idleDays: Math.floor(idleDays), headRefOid: p.headRefOid, baseRefName: p.baseRefName, headRefName: p.headRefName,
      size: p.additions !== null && p.deletions !== null ? p.additions + p.deletions : null,
      checks, precheck: precheck ? { at: precheck.at, verdict: precheck.verdict, job: precheck.job ?? null } : null,
      merge: { ...merge, ...(disagrees ? { github } : {}) },
      waits, staleWaits: waits.filter((w) => w.state === 'merged').map((w) => w.pr),
      cycle: cyc, containedIn, chain, chainConfirmed: !!conf.length, malformed: e.malformed,
      unknownParts, staleDays: s.staleDays,
    };
    d.voids = voidedBy(p, checks, rows);
    d.next = nextAction({ ...d, idleDays });
    for (const w of d.staleWaits) rep.staleWaits.push({ pr: p.number, on: w });
    if (e.malformed.length) rep.malformed.push({ pr: p.number, lines: e.malformed });
    if (unknownParts.length) rep.unknown.push(`#${p.number}: ${unknownParts.join('; ')}`);
    delete d.staleDays; delete d.voids;
    rep.drafts.push(d);
  }

  const order = (a) => ACTIONS.indexOf(a.next.action);
  rep.drafts.sort((a, b) => order(a) - order(b) || b.ageDays - a.ageDays || a.number - b.number);
  const byNum = new Map(prs.map((p) => [p.number, p]));
  rep.blockers = rankBlockers(g, inScope.map((p) => p.number), open)
    .map((b) => ({ ...b, title: byNum.get(b.pr)?.title ?? '', isDraft: byNum.get(b.pr)?.isDraft ?? false }));
  const scoped = new Set(inScope.map((p) => p.number));
  rep.cycles = cycles.filter((x) => x.path.some((n) => scoped.has(n)));
  rep.complete = !rep.unknown.length;
  return rep;
}

/** The report as text: a table sorted by next action, then age, with the blockers below. */
export function renderTable(rep) {
  const out = [];
  const state = rep.complete ? 'complete' : `UNKNOWN: ${rep.unknown.length} part(s) could not be read`;
  out.push(`drafts in ${rep.repo ?? '(unknown repository)'}: ${rep.counts.listed} listed (${rep.counts.drafts} drafts of ${rep.counts.open} open PRs)${rep.owner ? `, owner ${esc(rep.owner, 60)}` : ''} — ${state}`);
  if (!rep.repo || (!rep.counts.open && !rep.complete)) {
    for (const u of rep.unknown) out.push(`  unknown: ${esc(u, 300)}`);
    out.push('  no list is printed: a partial list would read as complete.');
    return out.join('\n');
  }
  if (rep.drafts.length) {
    out.push('');
    out.push(`  ${'PR'.padEnd(7)} ${'age'.padStart(4)}  ${'owner'.padEnd(16)} ${'next action'.padEnd(17)} detail`);
    for (const d of rep.drafts) {
      const act = d.next.action === 'close' ? `close #${d.next.pr}` : d.next.action === 'waiting on' ? `waiting on #${d.next.pr}` : d.next.action;
      out.push(`  ${`#${d.number}`.padEnd(7)} ${`${d.ageDays}d`.padStart(4)}  ${esc(d.owner, 16).padEnd(16)} ${act.padEnd(17)} ${esc(d.title, 50)}`);
      out.push(`  ${''.padEnd(7)} ${''.padStart(4)}  ${''.padEnd(16)} ${''.padEnd(17)} ${esc(d.next.detail, 400)}`);
      if (d.merge.github) out.push(`  ${''.padEnd(48)} (GitHub's mergeable says ${d.merge.github}; merge-tree says ${d.merge.state})`);
      if (d.next.command) out.push(`  ${''.padEnd(48)} a person would run: ${d.next.command}`);
    }
  } else out.push('  no drafts.');
  if (rep.blockers.length) {
    out.push('', 'blockers (drafts each frees: confirmed, then unconfirmed):');
    for (const b of rep.blockers) out.push(`  #${String(b.pr).padEnd(6)} frees ${b.confirmed}${b.hints ? ` (+${b.hints} unconfirmed)` : ''}${b.isDraft ? ' [draft]' : ''}  ${esc(b.title, 60)}`);
  }
  if (rep.cycles.length) { out.push('', 'wait cycles (each draft in one: ask the owner):'); for (const x of rep.cycles) out.push(`  ${x.path.map((n) => `#${n}`).join(' → ')}${x.confirmed ? '' : ' (through an unconfirmed hint)'}`); }
  if (rep.staleWaits.length) { out.push('', 'stale waits (already merged: drop them from the block):'); for (const w of rep.staleWaits) out.push(`  #${w.pr}: stale wait on #${w.on} (merged)`); }
  if (rep.malformed.length) { out.push('', 'malformed block lines (ignored):'); for (const m of rep.malformed) out.push(`  #${m.pr}: ${m.lines.map((l) => esc(l, 60)).join('; ')}`); }
  if (!rep.complete) { out.push('', 'unknown (not read as fine):'); for (const u of rep.unknown) out.push(`  ${esc(u, 300)}`); }
  return out.join('\n');
}

/** The CLI entry. Exit 0 complete, 2 when any part is unknown. */
export function draftsCli(o = {}) {
  const rep = buildReport(o);
  console.log(o.json ? JSON.stringify(rep, null, 2) : renderTable(rep));
  return rep.complete ? 0 : 2;
}
