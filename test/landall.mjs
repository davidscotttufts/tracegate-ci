#!/usr/bin/env node
// land-all tests: throwaway repositories (a bare "origin", an author clone and the
// host checkout) and a fake `gh` on PATH that keeps PRs in a JSON file and merges
// in the bare origin as GitHub would. Nothing here calls GitHub or deploys.
//   - the pure parts: pick, globs, the JSON merge, the guards, judgeReds, the report
//   - a full batch: inventory (draft/hold excluded, heads pinned), union + "ours" +
//     regenerate, a full gate whose reds are `load` and an auto-fixed `real`, the
//     land (one PR, --match-head-commit), moved heads (merge of main → closed; new
//     commits → left open), a duplicate closed, deploy + verifier, cleanup, the
//     report, and the loop into a second batch
//   - conflicts: the union hazard caught by the parse check, a CODE conflict, both
//     with `next:`, and the resume skipping heads already merged
//   - a red full gate with no packet stops; a batch PR turned draft is refused;
//     abandon removes only what the batch made; --plan touches nothing
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${String(detail).slice(0, 1500)}`}`); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(TOOL, 'src', 'cli.mjs');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-landall-test-')));
for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1', HOME: tmp });
fs.writeFileSync(path.join(tmp, '.gitconfig'), '[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');

const L = await import('../src/landall.mjs');

// ── the pure parts ──────────────────────────────────────────────────────────
console.log('pure');
{
  const prs = [
    { number: 1, baseRefName: 'main', headRefName: 'a', isDraft: false, labels: [] },
    { number: 2, baseRefName: 'main', headRefName: 'b', isDraft: true, labels: [] },
    { number: 3, baseRefName: 'main', headRefName: 'c', isDraft: false, labels: [{ name: 'hold' }] },
    { number: 4, baseRefName: 'e', headRefName: 'd', isDraft: false, labels: [] }, // stacked on #5
    { number: 5, baseRefName: 'main', headRefName: 'e', isDraft: false, labels: [] },
    { number: 6, baseRefName: 'release', headRefName: 'f', isDraft: false, labels: [] },
    { number: 7, baseRefName: 'main', headRefName: 'g', isDraft: false, labels: [] },
    { number: 8, baseRefName: 'main', headRefName: 'h', isDraft: false, labels: [] },
  ];
  const r = L.pick(prs, { base: 'main', holdLabels: ['hold'], holdPrs: [7], exclude: [8] });
  check('pick: drafts, hold labels, holdPrs, --exclude and foreign bases stay out', r.excluded.map((e) => e.pr).join() === '2,3,6,7,8', JSON.stringify(r.excluded));
  check('pick: a stacked PR comes after its parent', r.take.map((p) => p.number).join() === '1,5,4', r.take.map((p) => p.number).join());
  check('glob: ** spans directories, a bare name matches anywhere', L.matchesAny('a/b/i18n/en.json', ['**/i18n/*.json']) && L.matchesAny('pkg/CHANGELOG.md', ['CHANGELOG.md']) && !L.matchesAny('src/x.ts', ['test/**/*.ts']));
  const j = L.jsonMerge3({ a: 1 }, { a: 1, b: 2 }, { a: 1, c: 3 });
  check('JSON merge: keys added on both sides are both kept', j.ok && JSON.stringify(j.value) === '{"a":1,"b":2,"c":3}', JSON.stringify(j));
  check('JSON merge: one key changed differently on both sides is a conflict', !L.jsonMerge3({ a: 1 }, { a: 2 }, { a: 3 }).ok);
  check('parse check: valid TS has no errors, a dropped `];` has', L.parseCheck('x.ts', 'const a = [1];\n', [TOOL])?.length === 0 && L.parseCheck('x.ts', 'const a = [\n  1,\n];\n].map((r) => r);\n', [TOOL])?.length > 0);
  check('syntaxOnly: TS1xxx alone is a syntax pass, with TS2xxx it is not', L.syntaxOnly('a.ts(1,1): error TS1005: x') && !L.syntaxOnly('error TS1005: x\nerror TS2322: y'));
  check('parseVerifier reads revision and canary lines', JSON.stringify(L.parseVerifier('revision: r-7\ncanary = 0 errors / 900\n')) === '{"revision":"r-7","canary":"0 errors / 900"}');

  // The hard limits.
  const st = { created: { branches: ['land/x'], worktrees: [tmp], remoteBranches: ['land/x'] } };
  check('refused: git push --force', throws(() => L.guardGit(['push', '--force', 'origin', 'land/x'], { state: st }), /force/));
  check('refused: git push -c … --force-with-lease', throws(() => L.guardGit(['-c', 'a=b', 'push', '--force-with-lease', 'origin', 'x'], { state: st }), /force/));
  check('refused: git push +refspec', throws(() => L.guardGit(['push', 'origin', '+HEAD:main'], { state: st }), /force/));
  check('refused: deleting a remote branch this batch did not push', throws(() => L.guardGit(['push', 'origin', '--delete', 'feat/other'], { state: st }), /did not push/) && throws(() => L.guardGit(['push', 'origin', ':feat/other'], { state: st })));
  check('allowed: deleting its own remote land branch', !throws(() => L.guardGit(['push', '--no-verify', 'origin', '--delete', 'land/x'], { state: st })));
  check('refused: git reset in a checkout the batch did not create', throws(() => L.guardGit(['reset', '--hard', 'HEAD'], { dir: '/somewhere/shared', state: st }), /reset/));
  check('refused: git clean in a shared checkout', throws(() => L.guardGit(['clean', '-fdx'], { dir: '/somewhere/shared', state: st })));
  check('refused: deleting another session\'s branch', throws(() => L.guardGit(['branch', '-D', 'feat/theirs'], { state: st }), /did not create/) && !throws(() => L.guardGit(['branch', '-D', 'land/x'], { state: st })));
  check('refused: removing another session\'s worktree', throws(() => L.guardGit(['worktree', 'remove', '--force', '/elsewhere/wt'], { state: st }), /did not create/));
  check('refused: checkout --theirs of a whole file', throws(() => L.guardGit(['checkout', '--theirs', '--', 'f'], { dir: tmp, state: st }), /theirs/));
  const open = [{ number: 10, headRefName: 'base-pr', baseRefName: 'main' }, { number: 11, headRefName: 'child', baseRefName: 'base-pr' }];
  check('refused: gh pr merge --delete-branch on a PR another PR is stacked on', throws(() => L.guardGh(['pr', 'merge', '10', '--merge', '--match-head-commit', 'abc', '--delete-branch'], { openPrs: open, pr: { ...open[0], isDraft: false } }), /stacked/));
  check('refused: gh pr merge of a draft', throws(() => L.guardGh(['pr', 'merge', '10', '--merge', '--match-head-commit', 'abc'], { openPrs: open, pr: { ...open[0], isDraft: true } }), /draft/));
  check('refused: gh pr merge without --match-head-commit', throws(() => L.guardGh(['pr', 'merge', '10', '--merge'], { openPrs: open, pr: { ...open[0], isDraft: false } }), /match-head-commit/));
  check('refused: gh pr close --delete-branch', throws(() => L.guardGh(['pr', 'close', '11', '--delete-branch'], { openPrs: open, pr: open[1] })));
  check('refused: --set-env-vars / --set-secrets / --clear-env-vars on a deploy command', ['gcloud run deploy api --set-env-vars A=1', 'gcloud run deploy api --set-secrets=K=s:1', 'x --clear-env-vars', 'x --remove-secrets K'].every((c) => throws(() => L.guardDeploy(c), /never sets or clears/)));
  check('allowed: a deploy command without them', !throws(() => L.guardDeploy('bash scripts/deploy.sh --backend --update-traffic')));

  // Step 5's decisions.
  const reds = [
    { file: 'a.test.ts', class: 'load' }, { file: 'b.test.ts', class: 'real' }, { file: 'c.test.ts', class: 'real' },
    { file: 'd.test.ts', class: 'unchecked' }, { file: 'e.test.ts', class: 'unchecked' }, { file: 'f.test.ts', class: 'unexplained-pass-alone' },
  ];
  const j5 = L.judgeReds(reds, { rerunAlone: (f) => f === 'd.test.ts', fix: (f) => (f === 'b.test.ts' ? 'snapshots' : null) });
  const out = Object.fromEntries(j5.files.map((f) => [f.file, f.outcome]));
  check('judgeReds: load is recorded and does not block', out['a.test.ts'] === 'load' && !j5.blocking.some((b) => b.file === 'a.test.ts'));
  check('judgeReds: a real red an auto-fixer clears is fixed; one none clears blocks', out['b.test.ts'] === 'fixed' && out['c.test.ts'] === 'blocking');
  check('judgeReds: unchecked is re-run alone (pass → passed-alone, fail → real, blocking)', out['d.test.ts'] === 'passed-alone' && out['e.test.ts'] === 'blocking');
  check('judgeReds: unexplained-pass-alone is never called load', out['f.test.ts'] === 'unexplained');

  // The report never turns a skip into a pass.
  const rep = L.renderReport({ batch: 'b', branch: 'land/b', rows: [{ pr: 1, base: 'main', headOid: 'a'.repeat(40) }], land: { pr: 9, merged: 'f'.repeat(40) }, outcomes: [], excluded: [], duplicates: [], resolutions: [], regenerated: [], autoFixes: [], quick: [], admission: [],
    full: { skipped: 'no landAll.fullGate configured' }, deploy: { skipped: '--no-deploy' }, gaps: [] });
  check('report: a skipped deploy, certify and full gate say so', /deployed: NO — deploy skipped \(--no-deploy\)/.test(rep) && /certify: not run/.test(rep) && /full gate: SKIPPED/.test(rep) && /evidence: pending/.test(rep), rep);
  check('report: nothing skipped is called passed', !/passed/.test(rep), rep);
  check('report: unconfigured checks are "skipped"', /quick gate: none configured \(skipped\)/.test(rep));
}

// ── fixtures ────────────────────────────────────────────────────────────────
const GH = `#!/usr/bin/env node
// A fake gh: PRs in $FAKE_GH_STATE, merges in the bare origin $FAKE_GH_ORIGIN.
const fs = require('fs'); const { execFileSync, spawnSync } = require('child_process');
const S = process.env.FAKE_GH_STATE; const O = process.env.FAKE_GH_ORIGIN;
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
const st = JSON.parse(fs.readFileSync(S, 'utf8'));
const save = () => fs.writeFileSync(S, JSON.stringify(st, null, 1));
const git = (...a) => execFileSync('git', ['-C', O, ...a], { encoding: 'utf8' }).trim();
const anc = (a, b) => spawnSync('git', ['-C', O, 'merge-base', '--is-ancestor', a, b]).status === 0;
const live = (p) => { if (p.state === 'OPEN') { try { p.headRefOid = git('rev-parse', 'refs/heads/' + p.headRefName); } catch {} } return p; };
const a = process.argv.slice(2); const flag = (f) => { const i = a.indexOf(f); return i < 0 ? undefined : a[i + 1]; };
const out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
if (a[0] !== 'pr') { console.error('fake gh: only pr'); process.exit(1); }
const byNum = (n) => st.prs.find((p) => p.number === Number(n));
if (a[1] === 'list') {
  let ps = st.prs.map(live);
  if (flag('--state') === 'open') ps = ps.filter((p) => p.state === 'OPEN');
  if (flag('--base')) ps = ps.filter((p) => p.baseRefName === flag('--base'));
  save(); out(ps);
} else if (a[1] === 'view') { const p = byNum(a[2]); if (!p) process.exit(1); live(p); save(); out(p); }
else if (a[1] === 'create') {
  const n = Math.max(0, ...st.prs.map((p) => p.number)) + 1;
  st.prs.push(live({ number: n, title: flag('--title'), body: flag('--body'), baseRefName: flag('--base'), headRefName: flag('--head'), isDraft: false, labels: [], state: 'OPEN' }));
  save(); console.log('https://github.com/o/r/pull/' + n);
} else if (a[1] === 'merge') {
  const p = live(byNum(a[2]));
  if (p.isDraft) { console.error('draft'); process.exit(1); }
  if (flag('--match-head-commit') && flag('--match-head-commit') !== p.headRefOid) { console.error('head moved'); process.exit(1); }
  const base = git('rev-parse', 'refs/heads/' + p.baseRefName);
  const tree = git('merge-tree', '--write-tree', base, p.headRefOid).split('\\n')[0];
  const c = git('commit-tree', tree, '-p', base, '-p', p.headRefOid, '-m', 'Merge pull request #' + p.number);
  git('update-ref', 'refs/heads/' + p.baseRefName, c, base);
  p.state = 'MERGED'; p.mergeCommit = { oid: c };
  for (const q of st.prs) if (q.state === 'OPEN' && q.number !== p.number && (live(q), anc(q.headRefOid, c))) { q.state = 'MERGED'; q.mergeCommit = { oid: c }; }
  save();
} else if (a[1] === 'close') { const p = byNum(a[2]); live(p); p.state = 'CLOSED'; p.comments = [...(p.comments || []), flag('--comment')]; save(); }
else { console.error('fake gh: unknown ' + a.join(' ')); process.exit(1); }
`;

function setup(name, landAll) {
  const dir = path.join(tmp, name);
  const origin = path.join(dir, 'origin.git'); const dev = path.join(dir, 'dev'); const host = path.join(dir, 'host'); const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), GH, { mode: 0o755 });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, dev], { stdio: 'ignore' });
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dev, rel)), { recursive: true }); fs.writeFileSync(path.join(dev, rel), text); };
  const files = {
    'CHANGELOG.md': '# Changelog\n\n## Unreleased\n\n- base entry\n',
    'i18n/en.json': '{\n  "hello": "Hello"\n}\n',
    'gen/manifest.json': '["hello"]\n',
    'test/rows.test.ts': 'export const rows = [\n  [1, 2],\n];\n',
    'src/code.ts': 'export const answer = 1;\n',
    'scripts/gen.mjs': "import fs from 'node:fs'; fs.writeFileSync('gen/manifest.json', JSON.stringify(Object.keys(JSON.parse(fs.readFileSync('i18n/en.json','utf8'))).sort()) + '\\n');\n",
    'scripts/admit.mjs': "import fs from 'node:fs'; const bad = fs.readdirSync('test').filter((f) => f.startsWith('new-') && !fs.readFileSync('test/' + f, 'utf8').startsWith('// unique-kill:')); if (bad.length) { console.log('missing unique-kill header: ' + bad); process.exit(1); }\n",
    'scripts/quick.mjs': "import fs from 'node:fs'; if (fs.readFileSync('src/code.ts','utf8').includes('BROKEN')) process.exit(1);\n",
    'scripts/full.mjs': [
      "import fs from 'node:fs'; import path from 'node:path'; import { execSync } from 'node:child_process';",
      'const file = process.argv[2]; const mode = process.env.FULL_MODE ?? "green";',
      "if (file) process.exit(file === 'test/snap.test.ts' && !fs.existsSync('test/__snap__/rows.snap') ? 1 : 0);",
      "if (mode === 'silent') process.exit(1);",
      "if (mode === 'reds') {",
      "  const head = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim(); const at = new Date().toISOString();",
      "  const d = path.join(process.env.TG_LEDGER, 'red'); fs.mkdirSync(d, { recursive: true });",
      "  const id = 'app-' + head.slice(0, 12) + '-' + Date.now();",
      "  fs.writeFileSync(path.join(d, id + '.json'), JSON.stringify({ v: 2, id, at, lane: 'app', head, machine: { load1: 9.5 }, failed: [",
      "    { file: 'test/load.test.ts', class: 'load', message: 'timeout' },",
      "    { file: 'test/snap.test.ts', class: 'real', message: 'Snapshot rows mismatched' } ] }));",
      '  process.exit(1);',
      '}',
    ].join('\n') + '\n',
    'scripts/verify.mjs': "console.log('revision: rev-' + process.argv[2].slice(0, 7)); console.log('canary: 0 errors in 1000 requests'); console.log('smoke: ok');\n",
    'tracegate.config.json': JSON.stringify({ lanes: { app: { dir: '.', src: 'src' } }, landAll }, null, 2),
  };
  for (const [f, t] of Object.entries(files)) w(f, t);
  g(dev, 'add', '-A'); g(dev, 'commit', '-qm', 'base'); g(dev, 'push', '-q', 'origin', 'main');
  execFileSync('git', ['clone', '-q', origin, host], { stdio: 'ignore' });
  const ghState = path.join(dir, 'gh.json'); const ghLog = path.join(dir, 'gh.log');
  fs.writeFileSync(ghState, JSON.stringify({ prs: [] })); fs.writeFileSync(ghLog, '');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_GH_STATE: ghState, FAKE_GH_ORIGIN: origin, FAKE_GH_LOG: ghLog, TRACEGATE_ROOT: host, TRACEGATE_LEDGER: path.join(dir, 'ledger'), TG_LEDGER: path.join(dir, 'ledger'), TRACEGATE_HOST: 'landall', NODE_PATH: [path.join(TOOL, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter) };
  const gh = () => JSON.parse(fs.readFileSync(ghState, 'utf8'));
  const setGh = (s) => fs.writeFileSync(ghState, JSON.stringify(s, null, 1));
  /** A PR: a branch off origin/<base> with `edits`, pushed with refs/pull/<n>/head. */
  const pr = (n, branch, edits, { base = 'main', draft = false, labels = [], from = null } = {}) => {
    g(dev, 'fetch', '-q', 'origin');
    g(dev, 'checkout', '-q', '-B', branch, from ?? `origin/${base}`);
    for (const [f, t] of Object.entries(edits)) w(f, typeof t === 'function' ? t(fs.readFileSync(path.join(dev, f), 'utf8')) : t);
    g(dev, 'add', '-A'); g(dev, 'commit', '-qm', `pr ${n}`);
    pushPr(n, branch);
    const s = gh();
    s.prs.push({ number: n, title: `PR ${n}`, baseRefName: base, headRefName: branch, headRefOid: g(dev, 'rev-parse', 'HEAD'), isDraft: draft, labels: labels.map((l) => ({ name: l })), state: 'OPEN' });
    setGh(s);
    return g(dev, 'rev-parse', 'HEAD');
  };
  const pushPr = (n, branch) => { g(dev, 'push', '-q', '-f', 'origin', `${branch}:refs/heads/${branch}`); g(dev, 'push', '-q', '-f', 'origin', `${branch}:refs/pull/${n}/head`); };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [CLI, 'land-all', ...args], { cwd: host, env: { ...env, ...(process.env.FULL_MODE ? { FULL_MODE: process.env.FULL_MODE } : {}) }, encoding: 'utf8' });
    return { rc: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
  };
  const ghCalls = () => fs.readFileSync(ghLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { dir, origin, dev, host, g, w, pr, pushPr, cli, gh, setGh, ghCalls, env };
}
const prState = (S, n) => S.gh().prs.find((p) => p.number === n);

// ── a whole batch, then the loop ────────────────────────────────────────────
console.log('a batch: inventory → integrate → gates → land → deploy → cleanup → report → loop');
{
  const wtDir = path.join(tmp, 'A-wt'); const deployLog = path.join(tmp, 'A-deploy.log');
  const S = setup('A', {
    worktreeDir: wtDir,
    union: ['CHANGELOG.md', 'i18n/*.json', 'test/**/*.test.ts'],
    ours: ['gen/manifest.json'],
    generators: [{ name: 'manifest', run: 'node scripts/gen.mjs' }],
    admission: [{ name: 'unique-kill', run: 'node scripts/admit.mjs', fix: "node -e \"const fs=require('fs');for(const f of fs.readdirSync('test').filter(f=>f.startsWith('new-'))){const t=fs.readFileSync('test/'+f,'utf8');if(!t.startsWith('// unique-kill:'))fs.writeFileSync('test/'+f,'// unique-kill: added by land-all\\n'+t)}\"" }],
    quickGate: [{ name: 'quick', run: 'node scripts/quick.mjs' }],
    fullGate: [{ name: 'unit', lane: 'app', run: 'node scripts/full.mjs', alone: 'node scripts/full.mjs {file}' }],
    autoFix: [{ name: 'snapshots', match: 'Snapshot', stages: ['gate-full'], run: 'mkdir -p test/__snap__ && echo rows > test/__snap__/rows.snap' }],
    deploy: {
      envFiles: ['.env.deploy'], windowOffEnv: { DEPLOY_WINDOW: 'off' },
      steps: [{ name: 'backend', run: `echo "backend $DEPLOY_WINDOW $(cat .env.deploy)" >> ${deployLog}` }, { name: 'frontend', run: `echo frontend >> ${deployLog}` }],
      verify: 'node scripts/verify.mjs {sha}',
    },
  });
  fs.writeFileSync(path.join(S.host, '.env.deploy'), 'SECRET=1\n');
  // Another session's worktree and branch, which land-all must never touch.
  S.g(S.host, 'worktree', 'add', '-q', '-b', 'feat/other-session', path.join(tmp, 'A-other-session'));
  const h1 = S.pr(1, 'pr1', { 'CHANGELOG.md': (t) => t + '- one\n', 'i18n/en.json': '{\n  "hello": "Hello",\n  "one": "One"\n}\n', 'gen/manifest.json': '["hello","one"]\n', 'test/new-one.test.ts': 'export const one = 1;\n' });
  const h2 = S.pr(2, 'pr2', { 'CHANGELOG.md': (t) => t + '- two\n', 'i18n/en.json': '{\n  "hello": "Hello",\n  "two": "Two"\n}\n', 'gen/manifest.json': '["hello","two"]\n' });
  const h3 = S.pr(3, 'pr3', { 'test/rows.test.ts': 'export const rows = [\n  [1, 2],\n  [3, 4],\n];\n' });
  S.pr(4, 'pr4', { 'src/draft.ts': 'export const d = 1;\n' }, { draft: true });
  S.pr(5, 'pr5', { 'src/held.ts': 'export const h = 1;\n' }, { labels: ['hold'] });

  process.env.FULL_MODE = 'reds';
  const r1 = S.cli('run', '--to', 'gate-full');
  delete process.env.FULL_MODE;
  check('run --to gate-full exits 0', r1.rc === 0, r1.out);
  const stateRoot = path.join(S.host, '.tracegate', 'land');
  const batch = fs.readFileSync(path.join(stateRoot, 'current'), 'utf8').trim();
  const bdir = path.join(stateRoot, batch);
  const tsv = fs.readFileSync(path.join(bdir, 'batch.tsv'), 'utf8').trim().split('\n');
  check('batch.tsv pins `pr base headOid` for #1–#3 only (draft #4 and held #5 excluded)', tsv[0] === 'pr\tbase\theadOid' && tsv.slice(1).join('|') === [`1\tmain\t${h1}`, `2\tmain\t${h2}`, `3\tmain\t${h3}`].join('|'), tsv.join('|'));
  check('the step marker says gate-full', fs.readFileSync(path.join(bdir, 'step'), 'utf8').trim() === 'gate-full');
  const st = JSON.parse(fs.readFileSync(path.join(bdir, 'state.json'), 'utf8'));
  const wt = st.worktrees.integration;
  check('the integration worktree is on land/<date>', S.g(wt, 'rev-parse', '--abbrev-ref', 'HEAD') === `land/${batch}` && /^\d{4}-\d{2}-\d{2}/.test(batch));
  check('every pinned head is in the integration branch', [h1, h2, h3].every((h) => spawnSync('git', ['-C', wt, 'merge-base', '--is-ancestor', h, 'HEAD']).status === 0));
  const cl = fs.readFileSync(path.join(wt, 'CHANGELOG.md'), 'utf8');
  check('CHANGELOG unioned: both entries kept', cl.includes('- one') && cl.includes('- two') && !cl.includes('<<<<'), cl);
  const en = JSON.parse(fs.readFileSync(path.join(wt, 'i18n/en.json'), 'utf8'));
  check('i18n catalog merged by key', en.one === 'One' && en.two === 'Two' && en.hello === 'Hello');
  check('the generated manifest took "ours", then step 3 regenerated it', fs.readFileSync(path.join(wt, 'gen/manifest.json'), 'utf8').trim() === '["hello","one","two"]' && st.resolutions.some((x) => x.file === 'gen/manifest.json' && /ours/.test(x.how)) && st.regenerated.length === 1);
  check('the admission check\'s fix ran and was committed (a unique-kill header)', fs.readFileSync(path.join(wt, 'test/new-one.test.ts'), 'utf8').startsWith('// unique-kill:') && st.autoFixes.some((f) => f.stage === 'admission'));
  const outc = Object.fromEntries(st.full.files.map((f) => [f.file, f.outcome]));
  check('full gate: the load red is recorded as load, the real snapshot red is auto-fixed', outc['test/load.test.ts'] === 'load' && outc['test/snap.test.ts'] === 'fixed' && fs.existsSync(path.join(wt, 'test/__snap__/rows.snap')), JSON.stringify(st.full.files));
  check('full gate: not re-run after the fixes, and it says so', st.full.rerunFull === 'no' && /NOT re-run after the fixes/.test(r1.out));
  check('no outward act before the land step (no push, no PR)', !S.ghCalls().some((c) => c[1] === 'create' || c[1] === 'merge' || c[1] === 'close'));

  // Meanwhile: main moves; #2's author merges main (nothing else); #3's author adds a real commit;
  // someone opens #6, an exact duplicate of #1's CHANGELOG-free change.
  S.g(S.dev, 'fetch', '-q', 'origin'); S.g(S.dev, 'checkout', '-q', '-B', 'side', 'origin/main'); S.w('docs/other.md', 'other\n'); S.g(S.dev, 'add', '-A'); S.g(S.dev, 'commit', '-qm', 'side'); S.g(S.dev, 'push', '-q', 'origin', 'side:main');
  S.g(S.dev, 'checkout', '-q', 'pr2'); S.g(S.dev, 'merge', '-q', '--no-edit', 'origin/main'); S.pushPr(2, 'pr2');
  S.g(S.dev, 'checkout', '-q', 'pr3'); S.w('src/three.ts', 'export const three = 3;\n'); S.g(S.dev, 'add', '-A'); S.g(S.dev, 'commit', '-qm', 'more'); S.pushPr(3, 'pr3');
  S.pr(6, 'pr6', { 'test/new-one.test.ts': '// unique-kill: added by land-all\nexport const one = 1;\n' });

  const r2 = S.cli('resume');
  check('resume lands, deploys and loops to exit 0', r2.rc === 0, r2.out);
  const calls = S.ghCalls();
  const merges = calls.filter((c) => c[1] === 'merge');
  check('one batch PR per batch, merged with --merge --match-head-commit <gated head>', merges.length === 2 && merges.every((c) => c.includes('--match-head-commit') && c.includes('--merge')) && merges[0][merges[0].indexOf('--match-head-commit') + 1] === st.gatedHead, JSON.stringify(merges));
  check('no --delete-branch, --admin or force anywhere', !calls.flat().some((x) => /^--(delete-branch|admin|force)/.test(x)));
  const st2 = JSON.parse(fs.readFileSync(path.join(bdir, 'state.json'), 'utf8'));
  const by = Object.fromEntries(st2.outcomes.map((o) => [o.pr, o]));
  check('#1 merged by GitHub (its head is in the batch merge)', by[1]?.action === 'merged' && prState(S, 1).state === 'MERGED', JSON.stringify(by));
  check('#2 (head moved by a merge of main only) closed with a pointer to the batch PR', by[2]?.action === 'closed' && /only merge origin\/main/.test(by[2].why) && prState(S, 2).state === 'CLOSED' && /Landed in #7/.test(prState(S, 2).comments?.[0] ?? ''), JSON.stringify(prState(S, 2)));
  check('#3 (real new commits) was left open for the next batch', by[3]?.action === 'left-open' && /new commit/.test(by[3].why), JSON.stringify(by[3]));
  check('#6, an exact duplicate, closed with a pointer', st2.duplicates.includes(6) && prState(S, 6).state === 'CLOSED' && /duplicate/.test(prState(S, 6).comments?.[0] ?? ''));
  check('draft #4 and held #5 were never touched', prState(S, 4).state === 'OPEN' && prState(S, 5).state === 'OPEN' && !calls.some((c) => ['4', '5'].includes(c[2]) && c[1] !== 'view'));
  const dl = fs.readFileSync(deployLog, 'utf8').trim().split('\n');
  check('deploy: backend then frontend, window check off, env file copied in', dl[0] === 'backend off SECRET=1' && dl[1] === 'frontend', dl.join('|'));
  check('deploy: the verifier\'s revision and canary are recorded', st2.deploy.verified === true && /^rev-/.test(st2.deploy.verifier.revision) && /1000 requests/.test(st2.deploy.verifier.canary));
  const report = fs.readFileSync(path.join(bdir, 'report.txt'), 'utf8');
  if (process.env.VERBOSE) console.log(r2.out);
  check('report: batch PR, closed, still open, deploy, canary and every evidence gap', ['merged: batch PR #7', 'closed as merged-by-batch: #2', 'still open: #3', 'not in the batch: #4 (draft); #5 (hold label "hold")', 'canary 0 errors in 1000 requests', 'certify: ran', 'certification evidence: pending', 'full gate re-run after fixes: no', 'reds judged load (not fixed): test/load.test.ts (app)', 'e2e: not run', 'machine load during the gate:', 'snapshots on test/snap.test.ts'].every((x) => report.includes(x)), report);
  check('cleanup: worktrees and the land branch gone, locally and on origin', !fs.existsSync(wt) && !fs.existsSync(st2.worktrees.deploy) && S.g(S.host, 'branch', '--list', 'land/*') === '' && S.g(S.origin, 'branch', '--list', 'land/*') === '');
  check('another session\'s worktree and branch are untouched', fs.existsSync(path.join(tmp, 'A-other-session')) && S.g(S.host, 'branch', '--list', 'feat/other-session') !== '');
  const cur = fs.readFileSync(path.join(stateRoot, 'current'), 'utf8').trim();
  check('loop: a second batch took #3 at its new head and landed it', cur !== batch && /-2$/.test(cur) && prState(S, 3).state === 'MERGED' && /loop: 1 eligible PR/.test(r2.out), r2.out.split('\n').filter((l) => /loop|batch/.test(l)).join(' / '));
  check('loop: it stops when no eligible PR is left', /loop: no eligible open PR left/.test(r2.out));
  const main = S.g(S.origin, 'rev-parse', 'main');
  check('origin main carries every landed PR', [h1, h2, h3].every((h) => spawnSync('git', ['-C', S.origin, 'merge-base', '--is-ancestor', h, main]).status === 0));
  check('every outward act was printed as `did:`', ['did: pushed', 'did: opened PR #7', 'did: merged PR #7', 'did: closed #2', 'did: ran deploy step "backend"', 'did: deleted remote branch'].every((x) => r2.out.includes(x)));
}

// ── conflicts: the union hazard and a CODE conflict ─────────────────────────
console.log('conflicts, stops and refusals');
{
  const S = setup('B', {
    worktreeDir: path.join(tmp, 'B-wt'),
    union: ['test/**/*.test.ts'],
    quickGate: ['node scripts/quick.mjs'],
    fullGate: [{ name: 'unit', lane: 'app', run: 'node scripts/full.mjs', alone: 'node scripts/full.mjs {file}' }],
    loop: false,
  });
  S.pr(1, 'b1', { 'test/rows.test.ts': 'export const rows = [\n  [1, 2],\n  [3, 4],\n];\n' });
  S.pr(2, 'b2', { 'test/rows.test.ts': 'export const rows = [\n  [1, 2],\n].map((r) => r);\n' });
  S.pr(3, 'b3', { 'src/code.ts': 'export const answer = 3;\n' });
  S.pr(4, 'b4', { 'src/code.ts': 'export const answer = 4;\n' });

  const r1 = S.cli('run');
  check('a union that does not parse stops (the known hazard is caught)', r1.rc === 1 && /CODE: test\/rows\.test\.ts  \(the union does not parse/.test(r1.out), r1.out);
  check('the stop prints next: with the exact resume command', /\nnext: cd .* && git add <files> && git commit --no-edit && tracegate land-all resume --batch \S+/.test(r1.out));
  const batch = fs.readFileSync(path.join(S.host, '.tracegate/land/current'), 'utf8').trim();
  const st = () => JSON.parse(fs.readFileSync(path.join(S.host, '.tracegate/land', batch, 'state.json'), 'utf8'));
  const wt = st().worktrees.integration;
  check('the file is left with its conflict markers, not the broken union', fs.readFileSync(path.join(wt, 'test/rows.test.ts'), 'utf8').includes('<<<<<<<'));
  // A person resolves the hunk, keeping both intents, and commits.
  fs.writeFileSync(path.join(wt, 'test/rows.test.ts'), 'export const rows = [\n  [1, 2],\n  [3, 4],\n].map((r) => r);\n');
  S.g(wt, 'add', '-A'); S.g(wt, 'commit', '-q', '--no-edit');
  const r2 = S.cli('resume');
  check('a conflict in code stops with CODE: <file>', r2.rc === 1 && /CODE: src\/code\.ts  \(not a list-like or generated file\)/.test(r2.out) && /next: /.test(r2.out), r2.out);
  fs.writeFileSync(path.join(wt, 'src/code.ts'), 'export const answer = 3 + 4;\n');
  S.g(wt, 'add', '-A'); // resolved but NOT committed: the resume commits it
  process.env.FULL_MODE = 'silent';
  const r3 = S.cli('resume');
  delete process.env.FULL_MODE;
  const subjects = S.g(wt, 'log', '--merges', '--format=%s').split('\n');
  check('resume skips heads already merged: each PR merged exactly once', [1, 2, 3, 4].every((n) => subjects.filter((x) => x.includes(`merge #${n} `)).length === 1), subjects.join(' | '));
  check('a red full gate with no red packet stops: it cannot be classified', r3.rc === 1 && /left no red packet/.test(r3.out) && /next: .*resume --batch \S+ --from gate-full --rerun-full/.test(r3.out), r3.out);
  const r4 = S.cli('resume', '--from', 'gate-full', '--rerun-full', '--to', 'gate-full');
  check('--from gate-full --rerun-full re-runs the gate', r4.rc === 0 && fs.readFileSync(path.join(S.host, '.tracegate/land', batch, 'step'), 'utf8').trim() === 'gate-full' && st().gatedHead && /run: node scripts\/full\.mjs/.test(r4.out), r4.out);
  check('status names the batch, its PRs and next:', (() => { const s = S.cli('status'); return s.rc === 0 && s.out.includes(`batch ${batch}`) && /#1\tmain\t[0-9a-f]{40}\tmerged into the branch/.test(s.out) && s.out.includes(`next: tracegate land-all resume --batch ${batch}`); })());
  const planBefore = S.ghCalls().length;
  const p = S.cli('run', '--plan');
  check('--plan prints the remaining steps and calls nothing', p.rc === 0 && /land\s+git push --no-verify/.test(p.out) && !/inventory/.test(p.out.split('\n').slice(1).join('\n')) && S.ghCalls().length === planBefore, p.out);
  // #1 turns into a draft after it was gated: never merge a draft.
  const g = S.gh(); g.prs.find((x) => x.number === 1).isDraft = true; S.setGh(g);
  const r5 = S.cli('resume');
  check('a batch PR turned draft since the gate: refused (exit 3), nothing pushed or opened', r5.rc === 3 && /#1 is now a draft/.test(r5.out) && /next: tracegate land-all abandon --batch/.test(r5.out) && !S.ghCalls().some((c) => c[1] === 'create' || c[1] === 'merge') && S.g(S.origin, 'branch', '--list', 'land/*') === '', r5.out);
  S.g(S.host, 'worktree', 'add', '-q', '-b', 'feat/someone-else', path.join(tmp, 'B-someone'));
  const r6 = S.cli('abandon', '--batch', batch);
  check('abandon removes only what the batch created', r6.rc === 0 && !fs.existsSync(wt) && S.g(S.host, 'branch', '--list', 'land/*') === '' && fs.existsSync(path.join(tmp, 'B-someone')) && S.g(S.host, 'branch', '--list', 'feat/someone-else') !== '', r6.out);
}

// ── --plan on a fresh repository touches nothing ───────────────────────────
{
  const S = setup('C', { worktreeDir: path.join(tmp, 'C-wt'), union: ['CHANGELOG.md'], deploy: { steps: ['bash deploy.sh'], verify: 'bash verify.sh {sha}' } });
  S.pr(1, 'c1', { 'CHANGELOG.md': (t) => t + '- c\n' });
  const before = S.g(S.host, 'for-each-ref');
  const p = S.cli('run', '--plan', '--skip-certify');
  check('--plan on a new batch: every step listed, no gh call, no state, no ref, no worktree', p.rc === 0 && /inventory\s+gh pr list --state open/.test(p.out) && /deploy\s+clean detached worktree/.test(p.out) && S.ghCalls().length === 0
    && !fs.existsSync(path.join(S.host, '.tracegate')) && !fs.existsSync(path.join(tmp, 'C-wt')) && S.g(S.host, 'for-each-ref') === before, p.out);
  const s = S.cli('status');
  check('status with no batch prints next: tracegate land-all run', s.rc === 0 && /next: tracegate land-all run/.test(s.out));
  // A deploy that would set production env is refused before it runs.
  const bad = setup('D', { worktreeDir: path.join(tmp, 'D-wt'), deploy: { steps: ['gcloud run deploy api --set-env-vars A=1'] }, loop: false });
  bad.pr(1, 'd1', { 'src/d.ts': 'export const d = 1;\n' });
  const r = bad.cli('run');
  check('a deploy step with --set-env-vars is refused (exit 3) after the land, before any deploy', r.rc === 3 && /never sets or clears production env/.test(r.out) && /next: /.test(r.out), r.out);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n== land-all tests: ${fail} FAILED, ${pass} passed ==` : `\n== land-all tests: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
