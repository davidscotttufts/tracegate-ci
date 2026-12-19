// `tracegate land-all` — land every open PR of the host repository as ONE batch:
// one integration branch, one gate, one PR, one deploy, then the next batch.
// See docs/land-all.md.
//
// The steps, each idempotent (it skips what is already done), with the batch's
// state in `<stateDir>/<batch>/` (default `.tracegate/land/<batch>/`):
//   1 inventory    open PRs minus drafts and holds, each pinned to its head SHA
//                  in batch.tsv (`pr base headOid`)
//   2 integrate    a fresh worktree on <remote>/<base>, branch land/<date>[-n];
//                  `git merge --no-ff <oid>` per PR (an ancestor is skipped, so it
//                  resumes). Conflicts: list-like files by union (hunks, never a
//                  whole side), generated files "ours", JSON by key; every unioned
//                  .ts/.tsx/.json is parsed before moving on. Anything else stops
//                  with `CODE: <file>`. Then the installs.
//   3 regenerate   the host's generators (committed), then its admission checks
//   4 gate-quick   statics, typechecks, lint, builds
//   5 gate-full    once, every entry even after a red; each red file's class from
//                  the red packets (red.mjs): `real` is auto-fixed or stops, `load`
//                  is recorded and does not block. Fixed files re-run alone only.
//   6 land         push (no hook), ONE PR, merge with --match-head-commit, then
//                  close the batch PRs whose heads moved only by a merge of main
//   7 deploy       a clean detached worktree at <remote>/<base>; the host's deploy
//                  steps, then its verifier
//   8 cleanup      only what this batch created (recorded in state.json)
//   9 report       one block, every evidence gap named
//  10 loop         new eligible PRs → the next batch
//
// It stops only for (a) a CODE conflict, (b) a red it cannot fix or classify,
// (c) a deploy or verifier failure, and every stop prints `next: <command>`.
// Hard limits, enforced by the guards below whatever the caller asks: no force
// push and no reset or clean outside a worktree this batch made; no branch,
// worktree or remote branch deleted unless this batch made it; no
// `--delete-branch` on a branch another PR is stacked on (and never on a PR it
// closes); never merge a draft; no `--set-*`/`--clear-*` env or secret flag on a
// deploy command.
// `--plan` reads config and state only: no GitHub, no git writes, no files.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { ctx } from './config.mjs';
import { allPackets } from './red.mjs';

export const STEPS = Object.freeze(['inventory', 'integrate', 'regenerate', 'gate-quick', 'gate-full', 'land', 'deploy', 'cleanup', 'report', 'loop']);
export const EXIT = Object.freeze({ OK: 0, STOPPED: 1, ERROR: 2, REFUSED: 3 });
const CLI = 'tracegate land-all';

// ── configuration ─────────────────────────────────────────────────────────────

const list = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
/** A command entry: a string, or { name, run, … }. */
const cmdOf = (c, i, what) => {
  if (typeof c === 'string') return { name: `${what} ${i + 1}`, run: c };
  if (!c || typeof c.run !== 'string' || !c.run.trim()) throw new Error(`landAll.${what}[${i}]: needs "run"`);
  return { ...c, name: c.name ?? `${what} ${i + 1}` };
};
const cmds = (v, what) => list(v).map((c, i) => cmdOf(c, i, what));

/** The `landAll` block of tracegate.config.json, with defaults. Pure. */
export function settings(raw = {}) {
  raw = raw ?? {};
  const d = raw.deploy ?? {};
  const regex = (s, what) => { try { return new RegExp(s); } catch (e) { throw new Error(`landAll.${what}: not a regular expression (${e.message})`); } };
  return {
    remote: raw.remote ?? 'origin',
    base: raw.base ?? 'main',
    repo: raw.repo ?? null, // gh --repo; null: gh resolves it from the remote
    branchPrefix: raw.branchPrefix ?? 'land/',
    stateDir: raw.stateDir ?? '.tracegate/land',
    worktreeDir: raw.worktreeDir ?? null, // default: beside the checkout
    holdLabels: list(raw.holdLabels ?? ['hold']),
    holdPrs: list(raw.holdPrs).map(Number),
    install: cmds(raw.install, 'install'),
    union: list(raw.union),
    ours: list(raw.ours),
    generators: cmds(raw.generators, 'generators'),
    admission: cmds(raw.admission, 'admission'),
    quickGate: cmds(raw.quickGate, 'quickGate'),
    fullGate: cmds(raw.fullGate, 'fullGate'),
    autoFix: list(raw.autoFix).map((f, i) => {
      const c = cmdOf(f, i, 'autoFix');
      return { ...c, match: regex(c.match ?? '.', `autoFix[${i}].match`), stages: list(c.stages ?? ['admission', 'gate-quick', 'gate-full']) };
    }),
    wideReach: list(raw.wideReach),
    recheckTimeoutS: Number(raw.recheckTimeoutS ?? 1800),
    commandTimeoutS: Number(raw.commandTimeoutS ?? 4 * 3600),
    deploy: {
      install: d.install === undefined ? null : cmds(d.install, 'deploy.install'),
      envFiles: list(d.envFiles),
      env: d.env ?? {},
      windowOffEnv: d.windowOffEnv ?? {},
      steps: cmds(d.steps, 'deploy.steps'),
      skipCertifyEnv: d.skipCertifyEnv ?? null,
      certifyPaths: list(d.certifyPaths),
      verify: d.verify ? cmdOf(d.verify, 0, 'deploy.verify') : null,
      evidence: d.evidence ? cmdOf(d.evidence, 0, 'deploy.evidence') : null,
    },
    cleanup: cmds(raw.cleanup, 'cleanup'),
    loop: raw.loop !== false,
    maxBatches: Number(raw.maxBatches ?? 10),
  };
}

/** A path glob: `**` any depth, `*` and `?` within a segment; no `/` = the base name. Pure. */
export function globRe(pat) {
  const anchored = pat.includes('/');
  let s = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '*' && pat[i + 1] === '*') { if (pat[i + 2] === '/') { s += '(?:.*/)?'; i += 2; } else { s += '.*'; i++; } }
    else if (c === '*') s += '[^/]*';
    else if (c === '?') s += '[^/]';
    else s += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(anchored ? `^${s.replace(/^\//, '')}$` : `(?:^|/)${s}$`);
}
export const matchesAny = (file, pats) => pats.some((p) => globRe(p).test(file));

// ── the hard limits ───────────────────────────────────────────────────────────

export class Refused extends Error { constructor(m) { super(m); this.refused = true; this.exitCode = EXIT.REFUSED; } }
const created = (state) => state?.created ?? { branches: [], worktrees: [], remoteBranches: [] };
const samePath = (a, b) => { try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return path.resolve(a) === path.resolve(b); } };

/**
 * Refuse a git command that would break a hard limit. `dir` is where it runs,
 * `state` says what this batch created. Pure but for path resolution.
 */
export function guardGit(args, { dir = null, state = null } = {}) {
  let a = args.filter((x) => typeof x === 'string');
  // Skip git's own options (`-c k=v`, `-C dir`) to find the subcommand.
  while (a.length && a[0].startsWith('-')) a = a.slice(a[0] === '-c' || a[0] === '-C' ? 2 : 1);
  const gitCmd = a[0] ?? '';
  const mine = created(state);
  const ownDir = dir && mine.worktrees.some((w) => samePath(w, dir));
  if (gitCmd === 'push') {
    const bad = a.find((x) => x === '--force' || x === '-f' || x.startsWith('--force-with-lease') || x === '--force-if-includes' || x === '--mirror' || x === '--prune' || /^\+/.test(x));
    if (bad) throw new Refused(`refused: \`git push ${bad}\` (land-all never force-pushes)`);
    const del = a.includes('--delete') || a.includes('-d') ? a.slice(a.indexOf('push') + 1).filter((x) => !x.startsWith('-')).slice(1) : a.filter((x) => /^:/.test(x)).map((x) => x.slice(1));
    for (const r of del) {
      const b = r.replace(/^refs\/heads\//, '');
      if (!mine.remoteBranches.includes(b)) throw new Refused(`refused: deleting remote branch ${b}: this batch did not push it`);
    }
  }
  if (gitCmd === 'reset' || gitCmd === 'clean') {
    if (!ownDir) throw new Refused(`refused: \`git ${gitCmd}\` in ${dir ?? 'the checkout'}: not a worktree this batch created`);
  }
  if (gitCmd === 'checkout' && a.includes('--theirs')) throw new Refused('refused: `git checkout --theirs` takes a whole side of a file that may carry earlier merges; resolve the hunk (`git checkout -m`)');
  if (gitCmd === 'checkout' && (a.includes('-f') || a.includes('--force')) && !ownDir) throw new Refused(`refused: \`git checkout --force\` in ${dir ?? 'the checkout'}`);
  if (gitCmd === 'branch' && a.some((x) => ['-D', '-d', '--delete'].includes(x))) {
    for (const b of a.slice(a.indexOf('branch') + 1).filter((x) => !x.startsWith('-'))) {
      if (!mine.branches.includes(b)) throw new Refused(`refused: deleting branch ${b}: this batch did not create it`);
    }
  }
  if (gitCmd === 'worktree' && a.includes('remove')) {
    const target = a[a.length - 1];
    if (!mine.worktrees.some((w) => samePath(w, target))) throw new Refused(`refused: removing worktree ${target}: this batch did not create it`);
  }
  if (gitCmd === 'update-ref' && a.includes('-d')) throw new Refused('refused: `git update-ref -d`');
}

/**
 * Refuse a gh command that would break a hard limit. `openPrs` is the open PR
 * list ({ number, headRefName, baseRefName, isDraft }), `pr` the one acted on.
 */
export function guardGh(args, { openPrs = [], pr = null } = {}) {
  const [noun, verb] = args;
  if (noun !== 'pr') return;
  if ((verb === 'close' || verb === 'merge') && args.includes('--delete-branch')) {
    if (verb === 'close') throw new Refused('refused: `gh pr close --delete-branch` (another session owns that branch)');
    const stacked = openPrs.filter((p) => pr && p.baseRefName === pr.headRefName && p.number !== pr.number);
    if (stacked.length) throw new Refused(`refused: \`gh pr merge --delete-branch\` on #${pr.number}: ${stacked.map((p) => `#${p.number}`).join(', ')} ${stacked.length > 1 ? 'are' : 'is'} stacked on ${pr.headRefName}`);
  }
  if (verb === 'merge') {
    if (!pr) throw new Refused('refused: `gh pr merge` without the PR\'s state (is it a draft?)');
    if (pr.isDraft) throw new Refused(`refused: #${pr.number} is a draft; land-all never merges a draft`);
    if (!args.some((x) => x === '--match-head-commit' || x.startsWith('--match-head-commit='))) throw new Refused(`refused: merging #${pr.number} without --match-head-commit`);
  }
}

/** Refuse a deploy command that would overwrite production config. Pure. */
export function guardDeploy(cmd) {
  const m = /(^|\s)(--(?:set|clear|remove|update)-(?:[\w-]*env[\w-]*|[\w-]*secret[\w-]*)|--set-[\w-]+|--clear-[\w-]+)(?=[\s=]|$)/.exec(String(cmd));
  if (m) throw new Refused(`refused: deploy command carries ${m[2]}; land-all never sets or clears production env or secrets: ${cmd}`);
}

// ── processes ─────────────────────────────────────────────────────────────────

const isoNow = () => new Date().toISOString();
const say = (m) => console.log(`land-all: ${m}`);

function gitRaw(dir, args, opts = {}) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') + (r.error ? r.error.message : '') };
}
/** git, through the guard. */
function G(dir, state, ...args) { guardGit(args, { dir, state }); return gitRaw(dir, args); }
function Gok(dir, state, ...args) {
  const r = G(dir, state, ...args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${dir}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}
const isAncestor = (dir, a, b) => gitRaw(dir, ['merge-base', '--is-ancestor', a, b]).status === 0;
const hasCommit = (dir, sha) => gitRaw(dir, ['cat-file', '-e', `${sha}^{commit}`]).status === 0;

/** An identity for commits this tool makes, only when the repository has none. */
function identity(dir) {
  const email = gitRaw(dir, ['config', 'user.email']).stdout.trim();
  return email ? [] : ['-c', 'user.name=tracegate land-all', '-c', 'user.email=land-all@tracegate.invalid'];
}

function gh(args, s) {
  const full = [...args, ...(s.repo ? ['--repo', s.repo] : [])];
  const r = spawnSync('gh', full, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], cwd: ctx().root });
  if (r.error || r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}
const ghJson = (args, s) => JSON.parse(gh(args, s) || 'null');
const PR_FIELDS = 'number,title,baseRefName,headRefName,headRefOid,isDraft,labels,state';
const openPrs = (s) => ghJson(['pr', 'list', '--state', 'open', '--limit', '500', '--json', PR_FIELDS], s) ?? [];
const viewPr = (n, s) => ghJson(['pr', 'view', String(n), '--json', `${PR_FIELDS},mergeCommit`], s);

/**
 * Run a host command (sh -c) in `cwd`, its output to `log`. Returns { rc, out
 * (the tail), ms, timedOut }. The command and its exit code are printed.
 */
export function runCmd(cmd, { cwd, env = {}, log, timeoutS = 4 * 3600, quiet = false } = {}) {
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const fd = fs.openSync(log, 'a');
  fs.writeSync(fd, `\n$ ${cmd}   # ${isoNow()} in ${cwd}\n`);
  const e = { ...process.env, ...env };
  delete e.TRACEGATE_ROOT; // a command in a worktree works on that worktree
  const t0 = Date.now();
  if (!quiet) say(`run: ${cmd}  (log ${log})`);
  const r = spawnSync('sh', ['-c', cmd], { cwd, env: e, stdio: ['ignore', fd, fd], timeout: timeoutS * 1000, killSignal: 'SIGTERM' });
  fs.closeSync(fd);
  const ms = Date.now() - t0;
  const text = fs.readFileSync(log, 'utf8');
  const start = text.lastIndexOf(`\n$ ${cmd}   # `);
  const out = text.slice(start + 1).split('\n').slice(1).join('\n').slice(-64 * 1024);
  const timedOut = r.error?.code === 'ETIMEDOUT' || (r.signal === 'SIGTERM' && ms >= timeoutS * 1000 - 50);
  const rc = r.status ?? (timedOut ? 124 : 1);
  if (!quiet) say(`  → exit ${rc}${timedOut ? ' (timed out)' : ''} in ${Math.round(ms / 1000)} s`);
  return { rc, out, ms, timedOut };
}
const fill = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? shq(vars[k]) : m));
const shq = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);

// ── state ─────────────────────────────────────────────────────────────────────

export const BATCH_HEADER = ['pr', 'base', 'headOid'];
const stateRoot = (s) => path.resolve(ctx().root, s.stateDir);
const batchDir = (s, b) => path.join(stateRoot(s), b);
const currentFile = (s) => path.join(stateRoot(s), 'current');

function readState(s, b) {
  const d = batchDir(s, b);
  if (!fs.existsSync(path.join(d, 'state.json'))) return null;
  const st = JSON.parse(fs.readFileSync(path.join(d, 'state.json'), 'utf8'));
  st.rows = readBatchTsv(d);
  try { st.step = fs.readFileSync(path.join(d, 'step'), 'utf8').trim() || null; } catch { st.step = null; }
  return st;
}
function saveState(st) {
  const d = st.dir;
  fs.mkdirSync(d, { recursive: true });
  const { rows, step, ...rest } = st;
  fs.writeFileSync(path.join(d, 'state.json.tmp'), JSON.stringify(rest, null, 1));
  fs.renameSync(path.join(d, 'state.json.tmp'), path.join(d, 'state.json'));
}
function mark(st, step) { st.step = step; fs.writeFileSync(path.join(st.dir, 'step'), `${step}\n`); saveState(st); }
export function readBatchTsv(d) {
  let text = ''; try { text = fs.readFileSync(path.join(d, 'batch.tsv'), 'utf8'); } catch { return null; }
  const lines = text.split('\n').filter(Boolean);
  if (lines[0]?.split('\t')[0] === 'pr') lines.shift();
  return lines.map((l) => { const [pr, base, headOid] = l.split('\t'); return { pr: Number(pr), base, headOid }; });
}
function writeBatchTsv(d, rows) {
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'batch.tsv'), [BATCH_HEADER.join('\t'), ...rows.map((r) => `${r.pr}\t${r.base}\t${r.headOid}`)].join('\n') + '\n');
}

/** A new batch name: the date, with -2, -3 … when that name is taken. */
function newBatchName(s, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const taken = (n) => fs.existsSync(batchDir(s, n))
    || gitRaw(ctx().root, ['rev-parse', '--verify', '--quiet', `refs/heads/${s.branchPrefix}${n}`]).status === 0
    || gitRaw(ctx().root, ['rev-parse', '--verify', '--quiet', `refs/remotes/${s.remote}/${s.branchPrefix}${n}`]).status === 0;
  for (let i = 1; ; i++) { const n = i === 1 ? day : `${day}-${i}`; if (!taken(n)) return n; }
}
function worktreePath(s, batch, kind) {
  const root = ctx().root;
  const base = s.worktreeDir ? path.resolve(root, s.worktreeDir) : path.dirname(root);
  return path.join(base, `${path.basename(root)}-${kind}-${batch.replace(/[^\w.-]/g, '_')}`);
}

function newState(s, batch) {
  return {
    v: 1, batch, branch: `${s.branchPrefix}${batch}`, dir: batchDir(s, batch), createdAt: isoNow(),
    created: { branches: [], worktrees: [], remoteBranches: [] },
    worktrees: {}, prs: {}, excluded: [], baseSha: null,
    merged: [], resolutions: [], autoFixes: [], installedFor: null,
    regenerated: [], admission: [], quick: [], full: null,
    land: {}, outcomes: [], duplicates: [], deploy: null, cleanup: null,
    actions: [], gaps: [], done: false,
  };
}
/** An outward act: printed exactly, and recorded. */
function did(st, what) { say(`did: ${what}`); st.actions.push({ at: isoNow(), what }); saveState(st); }

// ── stops ─────────────────────────────────────────────────────────────────────

export class Stop extends Error {
  constructor(kind, lines, next) { super(lines.join('\n')); this.stop = true; this.kind = kind; this.lines = lines; this.next = next; }
}
const resumeCmd = (st, from = null) => `${CLI} resume --batch ${st.batch}${from ? ` --from ${from}` : ''}`;

// ── step 1: inventory ─────────────────────────────────────────────────────────

/**
 * Which open PRs go into a batch. Pure. A PR goes in when it is not a draft, not
 * held (a hold label, `holdPrs`, or `exclude`), and its base is the target or the
 * head branch of another PR that goes in (a stack). Parents come before children,
 * otherwise by number. Returns { take, excluded: [{ pr, why }] }.
 */
export function pick(prs, { base = 'main', holdLabels = ['hold'], holdPrs = [], exclude = [] } = {}) {
  const excluded = []; const cand = [];
  for (const p of [...prs].sort((a, b) => a.number - b.number)) {
    const labels = (p.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
    const held = labels.find((l) => holdLabels.includes(l));
    if (p.isDraft) excluded.push({ pr: p.number, why: 'draft' });
    else if (held) excluded.push({ pr: p.number, why: `hold label "${held}"` });
    else if (holdPrs.includes(p.number)) excluded.push({ pr: p.number, why: 'held by landAll.holdPrs' });
    else if (exclude.includes(p.number)) excluded.push({ pr: p.number, why: 'excluded by --exclude' });
    else cand.push(p);
  }
  const take = []; const inSet = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of cand) {
      if (inSet.has(p.number)) continue;
      if (p.baseRefName === base || take.some((t) => t.headRefName === p.baseRefName)) { take.push(p); inSet.add(p.number); grew = true; }
    }
  }
  for (const p of cand) if (!inSet.has(p.number)) excluded.push({ pr: p.number, why: `base ${p.baseRefName} is neither ${base} nor a batched PR's branch` });
  return { take, excluded: excluded.sort((a, b) => a.pr - b.pr) };
}

function stepInventory(st, s, o) {
  if (st.rows) { say(`inventory: already taken (${st.rows.length} PR(s)): ${st.rows.map((r) => `#${r.pr}`).join(' ') || 'none'}`); return; }
  const prs = openPrs(s);
  const exclude = String(o.exclude && o.exclude !== true ? o.exclude : '').split(',').filter(Boolean).map(Number);
  const { take, excluded } = pick(prs, { base: s.base, holdLabels: s.holdLabels, holdPrs: s.holdPrs, exclude });
  st.excluded = excluded;
  for (const p of take) st.prs[p.number] = { title: p.title, headRefName: p.headRefName, baseRefName: p.baseRefName };
  st.rows = take.map((p) => ({ pr: p.number, base: p.baseRefName, headOid: p.headRefOid }));
  writeBatchTsv(st.dir, st.rows);
  say(`inventory: ${take.length} PR(s) pinned: ${take.map((p) => `#${p.number}@${p.headRefOid.slice(0, 9)}`).join(' ') || 'none'}`);
  for (const e of excluded) say(`  excluded #${e.pr}: ${e.why}`);
}

// ── step 2: integrate ─────────────────────────────────────────────────────────

/** Load TypeScript: from the worktree, the checkout, then this package (NODE_PATH too). */
function typescript(dirs) {
  for (const d of dirs) {
    try { return createRequire(path.join(d, 'package.json'))('typescript'); } catch { /* next */ }
  }
  try { return createRequire(import.meta.url)('typescript'); } catch { return null; }
}

/**
 * Syntax errors of a .ts/.tsx/.mts/.cts or .json text, as strings; [] when it
 * parses; null when no parser is available (TypeScript is not installed).
 */
export function parseCheck(file, text, dirs = []) {
  if (/\.json$/.test(file)) { try { JSON.parse(text); return []; } catch (e) { return [e.message]; } }
  if (!/\.[cm]?tsx?$/.test(file)) return [];
  const ts = typescript(dirs);
  if (!ts) return null;
  const kind = file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  return (sf.parseDiagnostics ?? []).map((d) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
    return `${line + 1}:${character + 1} ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`;
  });
}

const deq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
/**
 * Three-way merge of JSON values where both sides only added (an i18n catalog, a
 * list). Keys either side added are kept; a key both sides changed differently is
 * a conflict. Arrays: ours, then theirs' items ours lacks. Pure. Returns { ok, value, why }.
 */
export function jsonMerge3(base, ours, theirs, at = '$') {
  if (deq(ours, theirs)) return { ok: true, value: ours };
  if (deq(base, theirs)) return { ok: true, value: ours };
  if (deq(base, ours)) return { ok: true, value: theirs };
  if (Array.isArray(ours) && Array.isArray(theirs)) return { ok: true, value: [...ours, ...theirs.filter((t) => !ours.some((x) => deq(x, t)))] };
  if (isObj(ours) && isObj(theirs)) {
    const b = isObj(base) ? base : {};
    const out = {};
    for (const k of Object.keys(ours)) {
      if (!(k in theirs)) { if (k in b && deq(b[k], ours[k])) continue; if (k in b) return { ok: false, why: `${at}.${k}: deleted on one side, changed on the other` }; out[k] = ours[k]; continue; }
      const r = jsonMerge3(b[k], ours[k], theirs[k], `${at}.${k}`);
      if (!r.ok) return r;
      out[k] = r.value;
    }
    for (const k of Object.keys(theirs)) {
      if (k in ours) continue;
      if (k in b && deq(b[k], theirs[k])) continue; // ours deleted it
      if (k in b) return { ok: false, why: `${at}.${k}: deleted on one side, changed on the other` };
      out[k] = theirs[k];
    }
    return { ok: true, value: out };
  }
  return { ok: false, why: `${at}: both sides changed it` };
}

/**
 * Resolve the conflicted files of a merge in progress in `wt`. Generated files
 * (`ours`) keep the integration side (step 3 regenerates them); list-like files
 * (`union`) are merged hunk by hunk (`git merge-file --union`, JSON by key) and
 * then parsed; everything else, and any union that does not parse, is CODE and
 * is left with its conflict markers (`git checkout -m`).
 * Returns { resolved: [{ file, how }], code: [{ file, why }] }.
 */
export function resolveConflicts(wt, files, s, st) {
  const resolved = []; const code = [];
  const show = (stage, f) => { const r = gitRaw(wt, ['show', `:${stage}:${f}`]); return r.status === 0 ? r.stdout : null; };
  for (const f of files) {
    if (matchesAny(f, s.ours)) {
      const r = G(wt, st, 'checkout', '--ours', '--', f);
      if (r.status !== 0) { code.push({ file: f, why: `could not take ours: ${r.stderr.trim()}` }); continue; }
      Gok(wt, st, 'add', '--', f);
      resolved.push({ file: f, how: 'ours (a generated file; step 3 regenerates it)' });
      continue;
    }
    if (!matchesAny(f, s.union)) { code.push({ file: f, why: 'not a list-like or generated file' }); continue; }
    const base = show(1, f) ?? ''; const ours = show(2, f); const theirs = show(3, f);
    if (ours === null || theirs === null) { code.push({ file: f, why: 'deleted on one side' }); continue; }
    let text = null; let how = 'union';
    if (/\.json$/.test(f)) {
      let parsed = null; try { parsed = [base ? JSON.parse(base) : {}, JSON.parse(ours), JSON.parse(theirs)]; } catch { /* not JSON on a side */ }
      if (!parsed) { code.push({ file: f, why: 'a side is not valid JSON' }); continue; }
      const r = jsonMerge3(...parsed);
      if (!r.ok) { code.push({ file: f, why: `JSON merge: ${r.why}` }); G(wt, st, 'checkout', '-m', '--', f); continue; }
      const indent = /^[{[]\n([ \t]+)/.exec(ours)?.[1] ?? 2;
      text = JSON.stringify(r.value, null, indent) + (ours.endsWith('\n') ? '\n' : '');
      how = 'JSON merge by key';
    } else {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-land-union-'));
      try {
        const [pb, po, pt] = ['base', 'ours', 'theirs'].map((n) => path.join(tmp, n));
        fs.writeFileSync(pb, base); fs.writeFileSync(po, ours); fs.writeFileSync(pt, theirs);
        const r = gitRaw(wt, ['merge-file', '-p', '--union', po, pb, pt]);
        if (r.status < 0 || r.status > 127) { code.push({ file: f, why: `merge-file failed: ${r.stderr.trim()}` }); continue; }
        text = r.stdout;
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
    // KNOWN HAZARD: a union can drop a closing `];` or duplicate a loop or `it(`
    // header. Parse every unioned source file before moving on.
    const errs = parseCheck(f, text, [wt, ctx().root]);
    if (errs === null) { code.push({ file: f, why: 'unioned, but TypeScript is not installed to parse it; resolve by hand' }); G(wt, st, 'checkout', '-m', '--', f); continue; }
    if (errs.length) { code.push({ file: f, why: `the union does not parse (${errs.slice(0, 3).join('; ')}); resolve the hunk by hand` }); G(wt, st, 'checkout', '-m', '--', f); continue; }
    fs.writeFileSync(path.join(wt, f), text);
    Gok(wt, st, 'add', '--', f);
    resolved.push({ file: f, how: /\.[cm]?tsx?$/.test(f) ? `${how}, parsed` : how });
  }
  return { resolved, code };
}

const unmerged = (wt) => gitRaw(wt, ['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean);
const mergeInProgress = (wt) => gitRaw(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status === 0;

function codeStop(st, wt, code, pr) {
  return new Stop('code', [
    `merge of #${pr} into ${st.branch} has conflicts it will not resolve on its own:`,
    ...code.map((c) => `CODE: ${c.file}  (${c.why})`),
    `resolve each hunk keeping both sides' intent (both imports, both params, both routes), never a whole side, in ${wt}`,
  ], `cd ${shq(wt)} && git add <files> && git commit --no-edit && ${resumeCmd(st)}`);
}

function fetchHead(s, st, pr, oid) {
  const root = ctx().root;
  if (hasCommit(root, oid)) return;
  G(root, st, 'fetch', '--quiet', '--no-tags', s.remote, `refs/pull/${pr}/head`);
  if (!hasCommit(root, oid)) G(root, st, 'fetch', '--quiet', '--no-tags', s.remote, oid);
  if (!hasCommit(root, oid)) throw new Stop('code', [`#${pr}: its pinned head ${oid} cannot be fetched from ${s.remote}`], `${CLI} abandon --batch ${st.batch} && ${CLI} run`);
}

function stepIntegrate(st, s) {
  const root = ctx().root;
  let wt = st.worktrees.integration;
  if (!wt || !fs.existsSync(wt)) {
    Gok(root, st, 'fetch', '--quiet', '--no-tags', s.remote, s.base);
    const baseSha = Gok(root, st, 'rev-parse', `refs/remotes/${s.remote}/${s.base}`);
    wt = worktreePath(s, st.batch, 'land');
    if (fs.existsSync(wt)) throw new Error(`integration worktree path ${wt} exists and this batch did not record it; move it or set landAll.worktreeDir`);
    const exists = gitRaw(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${st.branch}`]).status === 0;
    if (exists && !st.created.branches.includes(st.branch)) throw new Error(`branch ${st.branch} exists and this batch did not create it`);
    // A worktree of this batch that went missing is re-added on its own branch.
    if (exists) Gok(root, st, 'worktree', 'add', '--quiet', wt, st.branch);
    else { Gok(root, st, 'worktree', 'add', '--quiet', '-b', st.branch, wt, baseSha); st.created.branches.push(st.branch); }
    if (!st.created.worktrees.includes(wt)) st.created.worktrees.push(wt);
    st.worktrees.integration = wt; st.baseSha = st.baseSha ?? baseSha;
    saveState(st);
    say(`integrate: worktree ${wt} on ${st.branch} at ${s.remote}/${s.base} ${baseSha.slice(0, 12)}`);
  }
  // A merge left in progress by a CODE stop: unresolved files stop again; a
  // resolved one is committed as it stands (the person resolved it).
  if (mergeInProgress(wt)) {
    const left = unmerged(wt);
    const pr = st.pending ?? '?';
    if (left.length) throw codeStop(st, wt, left.map((f) => ({ file: f, why: 'still unresolved' })), pr);
    Gok(wt, st, ...identity(wt), '-c', 'commit.gpgsign=false', 'commit', '--no-edit', '--quiet');
    say(`integrate: committed the resolved merge of #${pr}`);
  }
  for (const r of st.rows) {
    if (isAncestor(wt, r.headOid, 'HEAD')) { if (!st.merged.includes(r.pr)) st.merged.push(r.pr); continue; }
    fetchHead(s, st, r.pr, r.headOid);
    st.pending = r.pr; saveState(st);
    const m = G(wt, st, ...identity(wt), '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--no-edit', '-m', `land-all ${st.batch}: merge #${r.pr} (${r.headOid.slice(0, 12)})`, r.headOid);
    if (m.status !== 0) {
      const files = unmerged(wt);
      if (!files.length) throw new Error(`merge of #${r.pr} failed: ${(m.stderr || m.stdout).trim()}`);
      const { resolved, code } = resolveConflicts(wt, files, s, st);
      for (const x of resolved) st.resolutions.push({ pr: r.pr, ...x });
      saveState(st);
      if (code.length) throw codeStop(st, wt, code, r.pr);
      Gok(wt, st, ...identity(wt), '-c', 'commit.gpgsign=false', 'commit', '--no-edit', '--quiet');
      say(`integrate: #${r.pr} merged; resolved ${resolved.map((x) => `${x.file} (${x.how})`).join(', ')}`);
    } else say(`integrate: #${r.pr} merged`);
    st.merged.push(r.pr); delete st.pending; saveState(st);
  }
  // Installs, from the MERGED lockfiles (a PR may change one), once per tree of them.
  const lockKey = gitRaw(wt, ['ls-tree', '-r', 'HEAD']).stdout.split('\n').filter((l) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json|package\.json)$/.test(l)).join('\n');
  if (s.install.length && st.installedFor !== lockKey) {
    for (const c of s.install) {
      const r = runCmd(c.run, { cwd: wt, log: path.join(st.dir, 'logs', 'install.log'), timeoutS: s.commandTimeoutS });
      if (r.rc !== 0) throw new Stop('red', [`install "${c.name}" failed (exit ${r.rc}):`, ...tail(r.out)], resumeCmd(st, 'integrate'));
    }
    st.installedFor = lockKey; saveState(st);
  }
}
const tail = (out, n = 15) => out.trimEnd().split('\n').slice(-n).map((l) => `  | ${l}`);

// ── auto-fixes ────────────────────────────────────────────────────────────────

/** Commit whatever changed in `wt`; returns the commit or null. */
function commitAll(wt, st, msg) {
  Gok(wt, st, 'add', '-A');
  if (gitRaw(wt, ['diff', '--cached', '--quiet']).status === 0) return null;
  Gok(wt, st, ...identity(wt), '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify', '-m', msg);
  return Gok(wt, st, 'rev-parse', 'HEAD');
}

/** The auto-fixers for a stage whose `match` hits `text`. */
const fixersFor = (s, stage, text) => s.autoFix.filter((f) => f.stages.includes(stage) && f.match.test(text));

/** Try each matching fixer: run it, commit, re-check. Returns the fixer that worked, or null. */
function tryFixes(st, s, wt, stage, text, recheck, vars = {}) {
  for (const f of fixersFor(s, stage, text)) {
    const r = runCmd(fill(f.run, vars), { cwd: wt, log: path.join(st.dir, 'logs', `${stage}-fix.log`), timeoutS: s.commandTimeoutS });
    if (r.rc !== 0) continue;
    const c = commitAll(wt, st, `land-all ${st.batch}: auto-fix ${f.name}${vars.file ? ` (${vars.file})` : ''}`);
    if (recheck()) { st.autoFixes.push({ stage, fix: f.name, file: vars.file ?? null, commit: c }); saveState(st); return f; }
  }
  return null;
}

// ── step 3: regenerate + admission ────────────────────────────────────────────

function stepRegenerate(st, s) {
  const wt = st.worktrees.integration;
  const env = { TRACEGATE_LAND_ALL: st.batch, TRACEGATE_LAND_BASE: st.baseSha };
  for (const c of s.generators) {
    const r = runCmd(c.run, { cwd: wt, env, log: path.join(st.dir, 'logs', 'regenerate.log'), timeoutS: s.commandTimeoutS });
    if (r.rc !== 0) throw new Stop('red', [`generator "${c.name}" failed (exit ${r.rc}):`, ...tail(r.out)], `fix it in ${wt}, commit, then ${resumeCmd(st, 'regenerate')}`);
  }
  if (s.generators.length) {
    const c = commitAll(wt, st, `land-all ${st.batch}: regenerate derived files (${s.generators.map((g) => g.name).join(', ')})`);
    if (c) { st.regenerated.push({ commit: c, generators: s.generators.map((g) => g.name) }); say(`regenerate: committed ${c.slice(0, 12)}`); }
    else say('regenerate: derived files already current');
    saveState(st);
  }
  for (const c of s.admission) {
    const runIt = () => runCmd(c.run, { cwd: wt, env: { ...env, TRACEGATE_LAND_HEAD: gitRaw(wt, ['rev-parse', 'HEAD']).stdout.trim() }, log: path.join(st.dir, 'logs', 'admission.log'), timeoutS: s.commandTimeoutS });
    let r = runIt();
    if (r.rc !== 0 && c.fix) {
      const fr = runCmd(c.fix, { cwd: wt, env, log: path.join(st.dir, 'logs', 'admission-fix.log'), timeoutS: s.commandTimeoutS });
      if (fr.rc === 0) {
        const cm = commitAll(wt, st, `land-all ${st.batch}: auto-fix for admission check ${c.name}`);
        const r2 = runIt();
        if (r2.rc === 0) st.autoFixes.push({ stage: 'admission', fix: `${c.name} (its "fix")`, file: null, commit: cm });
        r = r2;
      }
    }
    if (r.rc !== 0 && tryFixes(st, s, wt, 'admission', r.out, () => runIt().rc === 0)) r = { rc: 0 };
    st.admission.push({ name: c.name, result: r.rc === 0 ? 'passed' : 'failed' }); saveState(st);
    if (r.rc !== 0) throw new Stop('red', [`admission check "${c.name}" is red and no auto-fixer cleared it:`, ...tail(r.out)], `fix it on ${st.branch} in ${wt} and commit, then ${resumeCmd(st, 'regenerate')}`);
  }
}

// ── step 4: quick gate ────────────────────────────────────────────────────────

/** A tsc output with syntax errors (TS1xxx) and no semantic ones: semantic errors are still hidden. Pure. */
export const syntaxOnly = (out) => /error TS1\d{3}:/.test(out) && !/error TS[2-9]\d{3}:/.test(out);

function stepQuick(st, s) {
  const wt = st.worktrees.integration;
  st.quick = [];
  for (const c of s.quickGate) {
    const runIt = () => runCmd(c.run, { cwd: wt, env: { TRACEGATE_LAND_ALL: st.batch }, log: path.join(st.dir, 'logs', 'gate-quick.log'), timeoutS: s.commandTimeoutS });
    let r = runIt();
    if (r.rc !== 0 && tryFixes(st, s, wt, 'gate-quick', r.out, () => runIt().rc === 0)) r = { rc: 0, out: '' };
    st.quick.push({ name: c.name, result: r.rc === 0 ? 'passed' : 'failed' }); saveState(st);
    if (r.rc !== 0) {
      const lines = [`quick gate "${c.name}" is red (exit ${r.rc}):`, ...tail(r.out, 25)];
      if (syntaxOnly(r.out)) lines.push('these are SYNTAX errors only: tsc reports semantic errors after the syntax is fixed, so the resume runs it again');
      throw new Stop('red', lines, `fix it on ${st.branch} in ${wt} and commit, then ${resumeCmd(st, 'gate-quick')}`);
    }
  }
}

// ── step 5: full gate ─────────────────────────────────────────────────────────

/**
 * Decide each red file of the full gate. Pure over injected effects:
 * `rerunAlone(file) → bool` re-runs one file alone (long timeout), `fix(file,
 * text) → fixer name | null` tries the auto-fixers (each re-runs the file).
 * `real` → fixed or blocking; `load` → recorded, not blocking; `unchecked` →
 * re-run alone (a pass is `passed-alone`, a failure is `real`); an
 * `unexplained-pass-alone` is reported as such, never as load.
 * Returns { files: [{ file, lane, class, outcome, fix? }], blocking: [...] }.
 */
export function judgeReds(reds, { rerunAlone, fix }) {
  const files = [];
  for (const red of reds) {
    let { class: cls } = red;
    const e = { file: red.file, lane: red.lane ?? null, class: cls, message: red.message ?? '' };
    if (cls === 'unchecked') {
      if (rerunAlone(red.file)) { e.outcome = 'passed-alone'; files.push(e); continue; }
      cls = 'real'; e.class = 'real';
    }
    if (cls === 'load') e.outcome = 'load';
    else if (cls === 'unexplained-pass-alone') e.outcome = 'unexplained';
    else {
      const f = fix(red.file, `${red.file}\n${red.message ?? ''}`);
      if (f) { e.outcome = 'fixed'; e.fix = f; } else e.outcome = 'blocking';
    }
    files.push(e);
  }
  return { files, blocking: files.filter((f) => f.outcome === 'blocking') };
}

/** The red files at `head` from its packets (one per lane, newest), with their class. */
function redsAt(head, since) {
  const ps = allPackets().filter((p) => p.head === head && (!since || p.at >= since)).sort((a, b) => (a.at < b.at ? -1 : 1));
  const byLane = new Map(); for (const p of ps) byLane.set(p.lane, p);
  const out = [];
  for (const p of byLane.values()) {
    for (const f of p.failed ?? []) out.push({ file: f.file, lane: p.lane, class: f.class ?? 'unchecked', message: String(f.message ?? f.errors ?? '').slice(0, 2000), packet: p.id, machine: p.machine ?? null });
    for (const f of p.moreFailed ?? []) out.push({ file: f, lane: p.lane, class: p.moreClasses?.[f] ?? 'unchecked', message: '', packet: p.id, machine: p.machine ?? null });
  }
  return { reds: out, lanes: [...byLane.keys()], packets: [...byLane.values()].map((p) => p.id) };
}
const load1 = () => { const [l] = os.loadavg(); return { load1: Math.round(l * 100) / 100, cores: os.cpus().length }; };

function stepFull(st, s, o) {
  const wt = st.worktrees.integration;
  const head = () => gitRaw(wt, ['rev-parse', 'HEAD']).stdout.trim();
  const log = path.join(st.dir, 'logs', 'gate-full.log');
  const aloneOf = (lane) => s.fullGate.find((g) => g.alone && (!lane || !g.lane || g.lane === lane))?.alone ?? null;
  const rerunAlone = (file, lane) => {
    const tpl = aloneOf(lane);
    if (!tpl) return false;
    return runCmd(fill(tpl, { file }), { cwd: wt, env: { TRACEGATE_LAND_ALL: st.batch }, log, timeoutS: s.recheckTimeoutS }).rc === 0;
  };
  if (!s.fullGate.length) {
    st.full = { ran: false, skipped: 'no landAll.fullGate configured', files: [], loads: [], rerunFull: 'n/a', e2e: 'not run (no full gate)' };
    // What lands is still exactly this head; the report says the full gate was skipped.
    st.gatedHead = head(); saveState(st); say('gate-full: SKIPPED (no landAll.fullGate configured)'); return;
  }
  // Resume after a stop: re-run only the files that blocked, alone.
  if (st.full?.ran && st.full.blocking?.length) {
    const still = [];
    for (const b of st.full.blocking) {
      if (rerunAlone(b.file, b.lane)) { const f = st.full.files.find((x) => x.file === b.file && x.lane === b.lane); if (f) { f.outcome = 'fixed'; f.fix = 'by hand on the branch'; } }
      else still.push(b);
    }
    st.full.blocking = still; saveState(st);
    if (still.length) throw blockStop(st, wt, still);
  } else if (!st.full?.ran) {
    const since = isoNow();
    st.full = { ran: true, head: head(), startedAt: since, machine: { start: load1() }, results: [], files: [], blocking: [], rerunFull: 'no', e2e: null, rerunDone: !!st.full?.rerunDone, previous: st.full?.previous ?? null };
    saveState(st);
    for (const g of s.fullGate) {
      // Every entry runs, even after a red one: the frontend's reds arrive in the same run.
      const r = runCmd(g.run, { cwd: wt, env: { TRACEGATE_LAND_ALL: st.batch, ...(g.env ?? {}) }, log, timeoutS: s.commandTimeoutS });
      st.full.results.push({ name: g.name, lane: g.lane ?? null, rc: r.rc, e2e: !!g.e2e, timedOut: r.timedOut });
      saveState(st);
    }
    st.full.machine.end = load1();
    const { reds, packets } = redsAt(st.full.head, since);
    st.full.packets = packets;
    const peaks = reds.map((x) => x.machine?.load1).filter(Number.isFinite);
    if (peaks.length) st.full.machine.atRed = Math.max(...peaks);
    // A red entry with no red packet cannot be classified: stop.
    const silentRed = st.full.results.filter((x) => x.rc !== 0 && !reds.some((rd) => !x.lane || rd.lane === x.lane));
    const judged = judgeReds(reds, {
      rerunAlone: (file) => rerunAlone(file, reds.find((x) => x.file === file)?.lane),
      fix: (file, text) => tryFixes(st, s, wt, 'gate-full', text, () => rerunAlone(file, reds.find((x) => x.file === file)?.lane), { file })?.name ?? null,
    });
    st.full.files = judged.files.map(({ message, ...f }) => f);
    st.full.blocking = judged.blocking.map(({ file, lane, message }) => ({ file, lane, message: message.slice(0, 400) }));
    const e2e = st.full.results.filter((x) => x.e2e);
    st.full.e2e = e2e.length ? e2e.map((x) => `${x.name}: ${x.rc === 0 ? 'ran, green' : 'ran, red'}`).join('; ') : 'not run (no fullGate entry has "e2e": true)';
    saveState(st);
    if (silentRed.length) {
      throw new Stop('red', [
        ...silentRed.map((x) => `full gate "${x.name}" exited ${x.rc}${x.timedOut ? ' (timed out)' : ''} and left no red packet, so its reds cannot be classified (run it through \`tracegate run\` so a red run leaves a packet)`),
        `log: ${log}`,
      ], `fix it on ${st.branch} in ${wt} and commit, then ${resumeCmd(st, 'gate-full')} --rerun-full`);
    }
    if (judged.blocking.length) throw blockStop(st, wt, st.full.blocking);
  }
  // Fixed: the full gate is re-run only when a fix touched wide-reach code.
  const fixCommits = gitRaw(wt, ['diff', '--name-only', st.full.head, 'HEAD']).stdout.split('\n').filter(Boolean);
  const anyFix = st.full.files.some((f) => f.outcome === 'fixed');
  const wide = fixCommits.filter((f) => matchesAny(f, s.wideReach));
  if (anyFix && wide.length && !st.full.rerunDone) {
    say(`gate-full: a fix touched wide-reach code (${wide.slice(0, 5).join(', ')}): re-running the full gate once`);
    st.full = { ...st.full, ran: false, rerunDone: true, previous: { files: st.full.files } };
    saveState(st);
    stepFull(st, s, o);
    st.full.rerunFull = `yes (a fix touched ${wide.slice(0, 3).join(', ')})`;
  } else if (anyFix) {
    st.full.rerunFull = 'no';
    say('gate-full: the full gate was NOT re-run after the fixes (only the fixed files, alone); no fix touched landAll.wideReach');
  } else st.full.rerunFull = st.full.rerunFull === 'no' ? 'n/a (no fixes)' : st.full.rerunFull;
  st.gatedHead = head(); saveState(st);
  const loads = st.full.files.filter((f) => f.outcome === 'load');
  say(`gate-full: done at ${st.gatedHead.slice(0, 12)}; ${st.full.files.length} red file(s): ${st.full.files.map((f) => `${f.file} ${f.outcome}`).join(', ') || 'none'}${loads.length ? `; ${loads.length} judged load, not fixed` : ''}`);
}
function blockStop(st, wt, blocking) {
  return new Stop('red', [
    `full gate: ${blocking.length} file(s) fail alone too (\`real\`) and no auto-fixer cleared them:`,
    ...blocking.map((b) => `REAL: ${b.file}${b.lane ? ` (${b.lane})` : ''}${b.message ? `  ${b.message.split('\n')[0].slice(0, 160)}` : ''}`),
    'read the Received diff and fix the cause on the branch; the resume re-runs only these files, alone',
  ], `cd ${shq(wt)} && git commit -am "fix …" && ${resumeCmd(st)}`);
}

// ── step 6: land ──────────────────────────────────────────────────────────────

/**
 * What became of one batch PR after the batch PR merged. Uses git in `dir`.
 * Returns { action: 'done' | 'close' | 'leave', why }.
 *  MERGED by GitHub → done. OPEN at its pinned head inside the merge → close.
 *  OPEN at a new head → close when the new commits are only merges of main
 *  (`git diff-tree --cc` shows no change of their own) or main already carries
 *  their content; otherwise leave it for the next batch.
 */
export function classifyAfterLand({ dir, view, pinned, mergeSha, mainRef, mainLabel = mainRef }) {
  if (view.state === 'MERGED') return { action: 'done', why: 'merged by GitHub (its head is in the batch merge)' };
  if (view.state === 'CLOSED') return { action: 'done', why: 'closed by someone else' };
  const head = view.headRefOid;
  if (head === pinned) return isAncestor(dir, head, mergeSha) ? { action: 'close', why: 'its pinned head is in the batch merge' } : { action: 'leave', why: 'its head is not in the batch merge' };
  if (!hasCommit(dir, head)) return { action: 'leave', why: `its new head ${head.slice(0, 12)} could not be fetched` };
  if (!isAncestor(dir, pinned, head)) return { action: 'leave', why: `history rewritten after the batch took ${pinned.slice(0, 12)}` };
  // Its own new commits: not in the pinned head, not already on main.
  const commits = gitRaw(dir, ['rev-list', head, `^${pinned}`, `^${mainRef}`]).stdout.split('\n').filter(Boolean);
  const onlyMainMerges = commits.every((c) => {
    const parents = gitRaw(dir, ['rev-list', '--parents', '-n', '1', c]).stdout.trim().split(' ').slice(1);
    if (parents.length < 2) return false;
    if (!parents.slice(1).every((p) => isAncestor(dir, p, mainRef))) return false;
    const cc = gitRaw(dir, ['diff-tree', '--cc', '--no-commit-id', c]).stdout.trim();
    return cc === '';
  });
  if (onlyMainMerges) return { action: 'close', why: `its new commit(s) only merge ${mainLabel}` };
  const touched = gitRaw(dir, ['diff', '--name-only', pinned, head]).stdout.split('\n').filter(Boolean);
  if (touched.length && gitRaw(dir, ['diff', '--quiet', head, mainRef, '--', ...touched]).status === 0) return { action: 'close', why: `${mainLabel} already carries the content of its ${commits.length} new commit(s)` };
  return { action: 'leave', why: `${commits.length} new commit(s) after the batch took it; for the next batch` };
}

function stepLand(st, s) {
  const root = ctx().root; const wt = st.worktrees.integration;
  if (!st.rows.length) { say('land: nothing to land'); return; }
  const head = Gok(wt, st, 'rev-parse', 'HEAD');
  if (head !== st.gatedHead) throw new Stop('red', [`${st.branch} is at ${head.slice(0, 12)} but the gate passed ${String(st.gatedHead).slice(0, 12)}; only a gated head lands`], resumeCmd(st, 'gate-full'));
  // Never merge a draft: a batch PR turned into a draft (or held) since the inventory stops the land.
  const open = openPrs(s);
  if (!st.land.merged) {
    const turned = st.rows.map((r) => open.find((p) => p.number === r.pr)).filter(Boolean)
      .map((p) => ({ p, why: p.isDraft ? 'is now a draft' : (p.labels ?? []).map((l) => l.name ?? l).find((l) => s.holdLabels.includes(l)) ? 'now has a hold label' : null })).filter((x) => x.why);
    if (turned.length) {
      const e = new Refused(`refused: ${turned.map((x) => `#${x.p.number} ${x.why}`).join(', ')} since the batch took it; land-all never merges a draft or a held PR`);
      e.next = `${CLI} abandon --batch ${st.batch} && ${CLI} run`;
      throw e;
    }
  }
  if (!st.land.pushed) {
    Gok(wt, st, 'push', '--no-verify', s.remote, `${head}:refs/heads/${st.branch}`);
    st.land.pushed = head; st.created.remoteBranches.push(st.branch);
    did(st, `pushed ${head.slice(0, 12)} to ${s.remote}/${st.branch} (git push --no-verify, no force)`);
  }
  if (!st.land.pr) {
    const body = [
      `Batch \`${st.batch}\` from \`tracegate land-all\`: ${st.rows.length} PR(s), each pinned to the head that was gated.`, '',
      ...st.rows.map((r) => `- #${r.pr} at ${r.headOid.slice(0, 12)}${st.prs[r.pr]?.title ? ` — ${st.prs[r.pr].title}` : ''}`), '',
      ...(st.excluded.length ? ['Not in this batch:', ...st.excluded.map((e) => `- #${e.pr}: ${e.why}`), ''] : []),
      `Gated head: ${head}`,
    ].join('\n');
    const url = gh(['pr', 'create', '--base', s.base, '--head', st.branch, '--title', `land-all ${st.batch}: ${st.rows.length} PR(s) (${st.rows.map((r) => `#${r.pr}`).join(' ')})`, '--body', body], s).trim().split('\n').pop();
    const n = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
    if (!n) throw new Error(`gh pr create gave no PR number: ${url}`);
    st.land.pr = n; st.land.url = url;
    did(st, `opened PR #${n} ${url} (${st.branch} → ${s.base})`);
  }
  if (!st.land.merged) {
    const v = viewPr(st.land.pr, s);
    if (v.state === 'MERGED') st.land.merged = v.mergeCommit?.oid ?? true;
    else {
      const args = ['pr', 'merge', String(st.land.pr), '--merge', '--match-head-commit', head];
      guardGh(args, { openPrs: open, pr: v });
      // A refusal (branch protection, required checks, a moved head) is a stop, not a crash.
      try { gh(args, s); } catch (e) { throw new Stop('red', [`gh pr merge #${st.land.pr} was refused: ${e.message}`, 'nothing was merged; the batch PR stays open'], resumeCmd(st, 'land')); }
      const after = viewPr(st.land.pr, s);
      if (after.state !== 'MERGED') throw new Stop('red', [`gh pr merge #${st.land.pr} returned but the PR is ${after.state}`], resumeCmd(st, 'land'));
      st.land.merged = after.mergeCommit?.oid ?? null;
      did(st, `merged PR #${st.land.pr} with --match-head-commit ${head.slice(0, 12)} → ${String(st.land.merged).slice(0, 12)}`);
    }
  }
  // What became of each batch PR.
  Gok(root, st, 'fetch', '--quiet', '--no-tags', s.remote, s.base);
  const mainRef = `refs/remotes/${s.remote}/${s.base}`;
  const mergeSha = st.land.merged && st.land.merged !== true ? st.land.merged : Gok(root, st, 'rev-parse', mainRef);
  const doneOutcomes = new Set(st.outcomes.map((x) => x.pr));
  for (const r of st.rows) {
    if (doneOutcomes.has(r.pr)) continue;
    const v = viewPr(r.pr, s);
    if (v.state === 'OPEN' && v.headRefOid !== r.headOid && !hasCommit(root, v.headRefOid)) G(root, st, 'fetch', '--quiet', '--no-tags', s.remote, `refs/pull/${r.pr}/head`);
    const c = classifyAfterLand({ dir: root, view: v, pinned: r.headOid, mergeSha, mainRef, mainLabel: `${s.remote}/${s.base}` });
    if (c.action === 'close') {
      const args = ['pr', 'close', String(r.pr), '--comment', `Landed in #${st.land.pr} (${mergeSha.slice(0, 12)}) by \`tracegate land-all\` batch ${st.batch}: ${c.why}.`];
      guardGh(args, { openPrs: open, pr: v });
      gh(args, s);
      did(st, `closed #${r.pr} with a comment pointing at #${st.land.pr} (${c.why})`);
    }
    st.outcomes.push({ pr: r.pr, action: c.action === 'close' ? 'closed' : c.action === 'done' ? (v.state === 'MERGED' ? 'merged' : 'closed-elsewhere') : 'left-open', why: c.why });
    saveState(st);
  }
  // Exact duplicates among the other open PRs: main already carries all they change.
  if (!st.duplicatesDone) {
    for (const p of openPrs(s)) {
      if (st.rows.some((r) => r.pr === p.number) || p.isDraft || (p.labels ?? []).some((l) => s.holdLabels.includes(l.name ?? l)) || s.holdPrs.includes(p.number) || p.baseRefName !== s.base) continue;
      if (!hasCommit(root, p.headRefOid)) G(root, st, 'fetch', '--quiet', '--no-tags', s.remote, `refs/pull/${p.number}/head`);
      if (!hasCommit(root, p.headRefOid)) continue;
      const mb = gitRaw(root, ['merge-base', p.headRefOid, mainRef]).stdout.trim();
      const touched = mb ? gitRaw(root, ['diff', '--name-only', mb, p.headRefOid]).stdout.split('\n').filter(Boolean) : [];
      if (!touched.length || gitRaw(root, ['diff', '--quiet', p.headRefOid, mainRef, '--', ...touched]).status !== 0) continue;
      const args = ['pr', 'close', String(p.number), '--comment', `Closed as a duplicate: ${s.base} already carries every change in it, after #${st.land.pr} (\`tracegate land-all\` batch ${st.batch}).`];
      guardGh(args, { openPrs: open, pr: p });
      gh(args, s);
      st.duplicates.push(p.number);
      did(st, `closed #${p.number} as an exact duplicate (${s.base} already carries its change)`);
    }
    st.duplicatesDone = true; saveState(st);
  }
}

// ── step 7: deploy ────────────────────────────────────────────────────────────

/** key: value / key=value lines a verifier prints (revision, commit, canary …). Pure. */
export function parseVerifier(out) {
  const r = {};
  for (const l of String(out).split('\n')) {
    const m = /^\s*(revision|commit|canary|smoke|backend|frontend)\s*[:=]\s*(.+?)\s*$/i.exec(l);
    if (m) r[m[1].toLowerCase()] = m[2];
  }
  return r;
}

function stepDeploy(st, s, o) {
  const d = s.deploy;
  if (st.deploy?.verified) { say('deploy: already deployed and verified'); return; }
  if (!st.rows.length || !st.land.merged) { st.deploy = { skipped: 'nothing landed' }; saveState(st); return; }
  if (o['no-deploy']) { st.deploy = { skipped: '--no-deploy' }; saveState(st); say('deploy: SKIPPED (--no-deploy)'); return; }
  if (!d.steps.length) { st.deploy = { skipped: 'no landAll.deploy.steps configured' }; saveState(st); say('deploy: SKIPPED (no landAll.deploy.steps)'); return; }
  for (const c of [...d.steps, ...(d.verify ? [d.verify] : []), ...(d.evidence ? [d.evidence] : [])]) guardDeploy(c.run);
  const root = ctx().root;
  st.deploy = st.deploy ?? {};
  // Certify: skipped only on request, only with a declared hang area, and only when no changed file touches it.
  let certifyEnv = {};
  if (o['skip-certify']) {
    if (!d.skipCertifyEnv || !d.certifyPaths.length) throw new Refused('refused: --skip-certify needs landAll.deploy.skipCertifyEnv and landAll.deploy.certifyPaths (the area whose certify hangs)');
    const changed = gitRaw(root, ['diff', '--name-only', st.baseSha, st.gatedHead]).stdout.split('\n').filter(Boolean);
    const hit = changed.filter((f) => matchesAny(f, d.certifyPaths));
    if (hit.length) throw new Refused(`refused: --skip-certify: the batch changes the certify area (${hit.slice(0, 5).join(', ')}); certify must run`);
    certifyEnv = d.skipCertifyEnv;
    st.deploy.certify = `SKIPPED (--skip-certify; no changed file touches ${d.certifyPaths.join(', ')})`;
  } else st.deploy.certify = 'ran with the deploy (not skipped)';
  let dir = st.worktrees.deploy;
  if (!dir || !fs.existsSync(dir)) {
    Gok(root, st, 'fetch', '--quiet', '--no-tags', s.remote, s.base);
    const at = Gok(root, st, 'rev-parse', `refs/remotes/${s.remote}/${s.base}`);
    const merged = st.land.merged === true ? at : st.land.merged;
    if (!isAncestor(root, merged, at)) throw new Stop('deploy', [`${s.remote}/${s.base} (${at.slice(0, 12)}) does not contain the batch merge ${merged.slice(0, 12)}`], resumeCmd(st, 'deploy'));
    dir = worktreePath(s, st.batch, 'deploy');
    if (fs.existsSync(dir)) throw new Error(`deploy worktree path ${dir} exists and this batch did not record it`);
    Gok(root, st, 'worktree', 'add', '--quiet', '--detach', dir, at);
    st.created.worktrees.push(dir); st.worktrees.deploy = dir; st.deploy.commit = at; saveState(st);
    say(`deploy: clean worktree ${dir} at ${at.slice(0, 12)}`);
    for (const c of d.install ?? s.install) {
      const r = runCmd(c.run, { cwd: dir, log: path.join(st.dir, 'logs', 'deploy.log'), timeoutS: s.commandTimeoutS });
      if (r.rc !== 0) throw new Stop('deploy', [`deploy install "${c.name}" failed (exit ${r.rc}):`, ...tail(r.out)], resumeCmd(st, 'deploy'));
    }
    for (const f of d.envFiles) {
      const from = path.resolve(root, f); const to = path.join(dir, f);
      if (!fs.existsSync(from)) throw new Stop('deploy', [`deploy env file ${f} is missing in ${root}`], resumeCmd(st, 'deploy'));
      fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to);
      say(`deploy: copied ${f} into the deploy worktree`);
    }
  }
  const env = { ...d.env, ...d.windowOffEnv, ...certifyEnv, TRACEGATE_LAND_ALL: st.batch };
  st.deploy.steps = st.deploy.steps ?? [];
  for (const c of d.steps) {
    if (st.deploy.steps.some((x) => x.name === c.name && x.rc === 0)) continue;
    const r = runCmd(c.run, { cwd: dir, env, log: path.join(st.dir, 'logs', 'deploy.log'), timeoutS: s.commandTimeoutS });
    st.deploy.steps.push({ name: c.name, rc: r.rc }); saveState(st);
    did(st, `ran deploy step "${c.name}": ${c.run} (exit ${r.rc})`);
    if (r.rc !== 0) throw new Stop('deploy', [`deploy step "${c.name}" failed (exit ${r.rc}):`, ...tail(r.out)], resumeCmd(st, 'deploy'));
  }
  if (d.verify) {
    const r = runCmd(fill(d.verify.run, { sha: st.deploy.commit }), { cwd: dir, env, log: path.join(st.dir, 'logs', 'verify.log'), timeoutS: s.commandTimeoutS });
    st.deploy.verifier = { rc: r.rc, ...parseVerifier(r.out) }; saveState(st);
    did(st, `ran the deploy verifier: exit ${r.rc}`);
    if (r.rc !== 0) throw new Stop('deploy', ['the deploy verifier failed:', ...tail(r.out, 25)], `investigate the deploy of ${st.deploy.commit.slice(0, 12)}, then ${resumeCmd(st, 'deploy')}`);
    st.deploy.verified = true;
  } else st.deploy.verified = 'not verified (no landAll.deploy.verify)';
  if (d.evidence) {
    const r = runCmd(fill(d.evidence.run, { sha: st.deploy.commit }), { cwd: dir, env, log: path.join(st.dir, 'logs', 'deploy.log'), timeoutS: s.commandTimeoutS });
    st.deploy.evidence = r.rc === 0 ? 'published' : `pending (the evidence command exited ${r.rc})`;
    did(st, `ran the evidence step: exit ${r.rc}`);
  } else st.deploy.evidence = 'pending (no landAll.deploy.evidence configured)';
  saveState(st);
}

// ── step 8: cleanup ───────────────────────────────────────────────────────────

function stepCleanup(st, s) {
  const root = ctx().root;
  const out = st.cleanup ?? { removed: [], kept: [] };
  for (const w of [...st.created.worktrees]) {
    if (!fs.existsSync(w)) continue;
    const r = G(root, st, 'worktree', 'remove', '--force', w);
    if (r.status === 0) { out.removed.push(w); did(st, `removed worktree ${w}`); } else out.kept.push(`${w}: ${r.stderr.trim()}`);
  }
  if (st.created.branches.includes(st.branch) && gitRaw(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${st.branch}`]).status === 0) {
    const r = G(root, st, 'branch', '-D', st.branch);
    if (r.status === 0) did(st, `deleted local branch ${st.branch}`); else out.kept.push(`${st.branch}: ${r.stderr.trim()}`);
  }
  if (st.created.remoteBranches.includes(st.branch) && !out.remoteDeleted) {
    const stacked = ghJson(['pr', 'list', '--state', 'open', '--base', st.branch, '--json', 'number'], s) ?? [];
    if (stacked.length) out.kept.push(`${s.remote}/${st.branch}: ${stacked.map((p) => `#${p.number}`).join(', ')} stacked on it`);
    else {
      const r = G(root, st, 'push', '--no-verify', s.remote, '--delete', st.branch);
      if (r.status === 0 || /remote ref does not exist/.test(r.stderr)) { out.remoteDeleted = true; did(st, `deleted remote branch ${s.remote}/${st.branch} (git push --no-verify --delete)`); }
      else out.kept.push(`${s.remote}/${st.branch}: ${r.stderr.trim()}`);
    }
  }
  gitRaw(root, ['worktree', 'prune']);
  for (const c of s.cleanup) {
    const r = runCmd(c.run, { cwd: root, log: path.join(st.dir, 'logs', 'cleanup.log'), timeoutS: 600 });
    did(st, `ran cleanup "${c.name}" (exit ${r.rc})`);
  }
  st.cleanup = out; saveState(st);
}

// ── step 9: report ────────────────────────────────────────────────────────────

/** The report, one block. Pure over the state. A skipped check says skipped, never passed. */
export function renderReport(st) {
  const L = [];
  const outc = (a) => st.outcomes.filter((x) => x.action === a);
  L.push(`== tracegate land-all report: batch ${st.batch} (${st.branch}) ==`);
  if (!st.rows?.length) L.push('merged: nothing (no eligible open PR)');
  else if (st.land?.merged) L.push(`merged: batch PR #${st.land.pr}${st.land.url ? ` ${st.land.url}` : ''} at ${String(st.land.merged).slice(0, 12)}, ${st.rows.length} PR(s): ${st.rows.map((r) => `#${r.pr}@${r.headOid.slice(0, 9)}`).join(' ')}`);
  else L.push(`merged: NOTHING YET (stopped before the merge; last step ${st.step ?? 'none'})`);
  L.push(`merged by GitHub: ${outc('merged').map((x) => `#${x.pr}`).join(' ') || 'none'}`);
  L.push(`closed as merged-by-batch: ${outc('closed').map((x) => `#${x.pr} (${x.why})`).join('; ') || 'none'}`);
  L.push(`still open: ${outc('left-open').map((x) => `#${x.pr} (${x.why})`).join('; ') || 'none'}`);
  L.push(`not in the batch: ${st.excluded.map((e) => `#${e.pr} (${e.why})`).join('; ') || 'none'}`);
  L.push(`duplicates closed: ${st.duplicates.map((n) => `#${n}`).join(' ') || 'none'}`);
  const fixes = [
    ...st.resolutions.map((r) => `#${r.pr} ${r.file}: ${r.how}`),
    ...st.regenerated.map((r) => `regenerated ${r.generators.join(', ')} (${r.commit.slice(0, 9)})`),
    ...st.autoFixes.map((f) => `${f.stage}: ${f.fix}${f.file ? ` on ${f.file}` : ''}${f.commit ? ` (${f.commit.slice(0, 9)})` : ''}`),
    ...(st.full?.files ?? []).filter((f) => f.outcome === 'fixed' && f.fix === 'by hand on the branch').map((f) => `gate-full: ${f.file} fixed by hand`),
  ];
  L.push(`auto-resolutions and fixes (${fixes.length}):${fixes.length ? '' : ' none'}`);
  for (const f of fixes) L.push(`  - ${f}`);
  const dep = st.deploy;
  if (!dep || dep.skipped) L.push(`deployed: NO — deploy skipped (${dep?.skipped ?? 'not reached'})`);
  else {
    const v = dep.verifier ?? {};
    L.push(`deployed: commit ${String(dep.commit ?? '?').slice(0, 12)}${v.revision ? `, revision ${v.revision}` : ''}; steps ${(dep.steps ?? []).map((x) => `${x.name} exit ${x.rc}`).join(', ') || 'none'}`);
    L.push(`verifier: ${dep.verified === true ? 'passed' : dep.verified ? dep.verified : v.rc !== undefined ? `FAILED (exit ${v.rc})` : 'not run'}${v.canary ? `; canary ${v.canary}` : ''}${v.smoke ? `; smoke ${v.smoke}` : ''}`);
  }
  L.push('evidence gaps:');
  L.push(`  certify: ${!dep || dep.skipped ? 'not run (no deploy)' : dep.certify ?? 'unknown'}`);
  L.push(`  certification evidence: ${!dep || dep.skipped ? 'pending (no deploy)' : dep.evidence ?? 'pending'}`);
  const full = st.full;
  L.push(`  full gate: ${!full ? 'not run' : full.skipped ? `SKIPPED (${full.skipped})` : `ran once at ${String(full.head).slice(0, 12)}: ${full.results.map((r) => `${r.name} exit ${r.rc}`).join(', ')}`}`);
  L.push(`  full gate re-run after fixes: ${!full || full.skipped ? 'n/a' : full.rerunFull ?? 'no'}`);
  const loads = (full?.files ?? []).filter((f) => f.outcome === 'load');
  L.push(`  reds judged load (not fixed): ${loads.map((f) => `${f.file}${f.lane ? ` (${f.lane})` : ''}`).join(', ') || 'none'}`);
  const unex = (full?.files ?? []).filter((f) => f.outcome === 'unexplained' || f.outcome === 'passed-alone');
  if (unex.length) L.push(`  reds that passed alone on a machine that was NOT contended (unexplained, not called load): ${unex.map((f) => f.file).join(', ')}`);
  L.push(`  e2e: ${full?.e2e ?? 'not run'}`);
  const m = full?.machine;
  L.push(`  machine load during the gate: ${m ? `1-min load ${m.start?.load1} at start, ${m.end?.load1 ?? '?'} at end${m.atRed !== undefined ? `, ${m.atRed} when a red was recorded` : ''}, on ${m.start?.cores} cores` : 'n/a (no full gate)'}`);
  L.push(`  quick gate: ${s0(st.quick)}; admission: ${s0(st.admission)}`);
  if (st.cleanup?.kept?.length) L.push(`  cleanup left: ${st.cleanup.kept.join('; ')}`);
  for (const g of st.gaps ?? []) L.push(`  ${g}`);
  return L.join('\n');
}
const s0 = (xs) => (!xs?.length ? 'none configured (skipped)' : xs.map((x) => `${x.name} ${x.result}`).join(', '));

function stepReport(st) {
  const text = renderReport(st);
  fs.writeFileSync(path.join(st.dir, 'report.txt'), text + '\n');
  console.log(text);
}

// ── the driver ────────────────────────────────────────────────────────────────

const STEP_FN = { inventory: stepInventory, integrate: stepIntegrate, regenerate: stepRegenerate, 'gate-quick': stepQuick, 'gate-full': stepFull, land: stepLand, deploy: stepDeploy, cleanup: stepCleanup, report: stepReport };

function currentBatch(s) { try { return fs.readFileSync(currentFile(s), 'utf8').trim() || null; } catch { return null; } }

/** What each step would do, from config and state only. Touches nothing. */
export function plan(o = {}) {
  const s = settings(ctx().landAll);
  const b = o.batch && o.batch !== true ? o.batch : currentBatch(s);
  const st = b ? readState(s, b) : null;
  const from = o.from && o.from !== true ? o.from : st?.step ? STEPS[STEPS.indexOf(st.step) + 1] : 'inventory';
  const L = [`${CLI} --plan: ${st ? `batch ${st.batch}, last completed step ${st.step ?? 'none'}` : 'a new batch'}; nothing below is run, and GitHub is not called`];
  const cmd = (xs) => (xs.length ? xs.map((c) => `${c.name}: ${c.run}`).join(' | ') : 'none configured');
  const W = {
    inventory: st?.rows ? `done: ${st.rows.map((r) => `#${r.pr}@${r.headOid.slice(0, 9)}`).join(' ')}` : `gh pr list --state open${s.repo ? ` --repo ${s.repo}` : ''}; exclude drafts, labels [${s.holdLabels.join(', ')}], PRs [${s.holdPrs.join(', ')}]${o.exclude ? `, --exclude ${o.exclude}` : ''}; base ${s.base} or a batched PR's branch; pin each head in batch.tsv`,
    integrate: `worktree ${st?.worktrees?.integration ?? worktreePath(s, st?.batch ?? '<date>', 'land')} on ${st?.branch ?? `${s.branchPrefix}<date>`} from ${s.remote}/${s.base}; git merge --no-ff <headOid> per PR; union [${s.union.join(', ')}]; ours [${s.ours.join(', ')}]; anything else stops as CODE; install: ${cmd(s.install)}`,
    regenerate: `generators: ${cmd(s.generators)}; admission: ${cmd(s.admission)}`,
    'gate-quick': cmd(s.quickGate),
    'gate-full': `${cmd(s.fullGate)}; red files classed from red packets (real → auto-fix ${s.autoFix.map((f) => f.name).join(', ') || 'none'} or stop; load → recorded); re-run alone with a ${s.recheckTimeoutS} s timeout`,
    land: `git push --no-verify ${s.remote} <gated head>:${st?.branch ?? `${s.branchPrefix}<date>`}; gh pr create --base ${s.base}; gh pr merge --merge --match-head-commit <gated head>; close batch PRs whose heads moved only by a merge of ${s.base}; close exact duplicates`,
    deploy: o['no-deploy'] ? 'skipped (--no-deploy)' : s.deploy.steps.length ? `clean detached worktree at ${s.remote}/${s.base}; install; copy [${s.deploy.envFiles.join(', ')}]; env ${JSON.stringify({ ...s.deploy.env, ...s.deploy.windowOffEnv })}; ${cmd(s.deploy.steps)}${o['skip-certify'] ? `; certify SKIPPED via ${JSON.stringify(s.deploy.skipCertifyEnv)} if no change touches [${s.deploy.certifyPaths.join(', ')}]` : ''}; verify: ${s.deploy.verify?.run ?? 'none configured'}` : 'skipped (no landAll.deploy.steps)',
    cleanup: `remove only this batch's worktrees and branch (${st ? JSON.stringify(st.created) : 'none created yet'}); delete the remote land branch unless a PR is stacked on it; git worktree prune; ${cmd(s.cleanup)}`,
    report: `one block to stdout and ${st?.dir ?? batchDir(s, '<date>')}/report.txt`,
    loop: o.once || !s.loop ? 'off' : `new eligible PRs → the next batch (at most ${s.maxBatches} per run)`,
  };
  for (const step of STEPS.slice(Math.max(0, STEPS.indexOf(from)))) L.push(`  ${step.padEnd(10)} ${W[step]}`);
  const text = L.join('\n');
  console.log(text);
  return text;
}

/**
 * Run (or resume) batches until nothing is left. Returns an exit code:
 * 0 done, 1 stopped for judgment (with `next:`), 3 refused by a hard limit.
 */
export function runBatches(o = {}) {
  const s = settings(ctx().landAll);
  if (o.plan) { plan(o); return EXIT.OK; }
  const max = o.once ? 1 : s.loop ? s.maxBatches : 1;
  let resumeName = o.batch && o.batch !== true ? o.batch : (o.resume ? currentBatch(s) : null);
  if (o.resume && !resumeName) throw new Error('resume: no current batch; start one with `tracegate land-all run`');
  if (!o.resume && !resumeName) {
    const cur = currentBatch(s); const cs = cur ? readState(s, cur) : null;
    if (cs && !cs.done) throw new Error(`batch ${cur} is not finished (last step ${cs.step ?? 'none'}); continue it with \`${CLI} resume\`, or end it with \`${CLI} abandon --batch ${cur}\``);
  }
  for (let n = 0; n < max; n++) {
    let st = resumeName ? readState(s, resumeName) : null;
    if (resumeName && !st) throw new Error(`no batch ${resumeName} under ${stateRoot(s)}`);
    if (!st) {
      st = newState(s, newBatchName(s));
      fs.mkdirSync(st.dir, { recursive: true }); saveState(st); st.rows = null;
      fs.writeFileSync(currentFile(s), `${st.batch}\n`);
      say(`batch ${st.batch}: state in ${st.dir}`);
    }
    const from = n === 0 && o.from && o.from !== true ? o.from : null;
    if (from && !STEPS.includes(from)) throw new Error(`--from: ${from} is not one of ${STEPS.join('|')}`);
    if (from === 'gate-full' && o['rerun-full'] && st.full) st.full.ran = false;
    let i = from ? STEPS.indexOf(from) : st.step ? STEPS.indexOf(st.step) + 1 : 0;
    const until = o.to && o.to !== true ? STEPS.indexOf(o.to) : STEPS.length - 1;
    try {
      for (; i < STEPS.length && i <= until; i++) {
        const step = STEPS[i];
        if (step === 'loop') break;
        say(`── step ${i + 1}/${STEPS.length}: ${step}`);
        STEP_FN[step](st, s, o);
        mark(st, step);
        if (step === 'inventory' && !st.rows.length) { say('nothing to land: no eligible open PR'); i = STEPS.indexOf('cleanup') - 1; }
      }
    } catch (e) {
      if (e.stop || e.refused) {
        saveState(st);
        console.log(`land-all: STOPPED at ${STEPS[i]} (${e.refused ? 'refused by a hard limit' : e.kind})`);
        for (const l of e.lines ?? [e.message]) console.log(l);
        console.log(`next: ${e.next ?? resumeCmd(st, STEPS[i])}`);
        return e.refused ? EXIT.REFUSED : EXIT.STOPPED;
      }
      throw e;
    }
    if (i < STEPS.indexOf('loop')) { console.log(`land-all: stopped after ${STEPS[i - 1]} (--to)`); console.log(`next: ${resumeCmd(st)}`); return EXIT.OK; }
    st.done = true; mark(st, 'report');
    if (!st.rows.length) return EXIT.OK;
    // 10. loop: PRs opened (or left open with new commits) during the run form the next batch.
    if (n + 1 >= max) { if (max > 1) say(`loop: ${max} batch(es) this run (landAll.maxBatches); run again for more`); return EXIT.OK; }
    const next = pick(openPrs(s), { base: s.base, holdLabels: s.holdLabels, holdPrs: s.holdPrs, exclude: String(o.exclude && o.exclude !== true ? o.exclude : '').split(',').filter(Boolean).map(Number) }).take;
    if (!next.length) { say('loop: no eligible open PR left'); return EXIT.OK; }
    say(`loop: ${next.length} eligible PR(s) open (${next.map((p) => `#${p.number}`).join(' ')}): next batch`);
    resumeName = null;
  }
  return EXIT.OK;
}

export function statusOf(o = {}) {
  const s = settings(ctx().landAll);
  const b = o.batch && o.batch !== true ? o.batch : currentBatch(s);
  const st = b ? readState(s, b) : null;
  if (!st) return { batch: null, next: `${CLI} run` };
  return {
    batch: st.batch, branch: st.branch, dir: st.dir, step: st.step, done: st.done,
    prs: st.rows ?? [], merged: st.merged, excluded: st.excluded, landPr: st.land?.pr ?? null, mergeSha: st.land?.merged ?? null,
    created: st.created, outcomes: st.outcomes,
    next: st.done ? `${CLI} run` : resumeCmd(st),
  };
}

/** End a batch: remove only what it created (as the cleanup step does). */
export function abandon(o = {}) {
  const s = settings(ctx().landAll);
  const b = o.batch && o.batch !== true ? o.batch : currentBatch(s);
  const st = b ? readState(s, b) : null;
  if (!st) throw new Error('abandon: --batch <name> (see `tracegate land-all status`)');
  if (st.land?.merged) throw new Error(`abandon: batch ${b} already merged (#${st.land.pr}); finish it with \`${CLI} resume --batch ${b}\``);
  stepCleanup(st, s);
  st.done = true; st.abandoned = isoNow(); mark(st, st.step ?? 'inventory');
  say(`batch ${b} abandoned; removed what it created`);
  return EXIT.OK;
}

export function landAll(sub, o = {}) {
  if (sub === 'run') return runBatches(o);
  if (sub === 'resume') return runBatches({ ...o, resume: true });
  if (sub === 'plan') { plan(o); return EXIT.OK; }
  if (sub === 'status') {
    const r = statusOf(o);
    if (o.json) console.log(JSON.stringify(r, null, 2));
    else if (!r.batch) console.log(`land-all: no batch yet\nnext: ${r.next}`);
    else {
      console.log(`land-all: batch ${r.batch} (${r.branch}), last completed step ${r.step ?? 'none'}${r.done ? ', done' : ''}`);
      for (const p of r.prs) console.log(`  #${p.pr}\t${p.base}\t${p.headOid}${r.merged.includes(p.pr) ? '\tmerged into the branch' : ''}`);
      for (const e of r.excluded) console.log(`  #${e.pr}\texcluded: ${e.why}`);
      if (r.landPr) console.log(`  batch PR #${r.landPr}${r.mergeSha ? ` merged at ${String(r.mergeSha).slice(0, 12)}` : ''}`);
      console.log(`next: ${r.next}`);
    }
    return EXIT.OK;
  }
  if (sub === 'abandon') return abandon(o);
  throw new Error('land-all: run [--plan] [--once] [--to <step>] [--exclude n,m] [--no-deploy] [--skip-certify] | resume [--batch b] [--from <step>] [--rerun-full] | status [--batch b] [--json] | plan | abandon --batch b');
}
