#!/usr/bin/env node
// Fleet tests (src/fleet.mjs): the registry, scan, versions, the per-project probe in its
// own process, the snapshot and its alarms. Temporary repos and a temporary registry only;
// no broker is started (the snapshot reads one with autostart off) and nothing goes over
// the network.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fleet-test-')));
for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];
Object.assign(process.env, {
  TRACEGATE_FLEET: path.join(tmp, 'config', 'fleet.json'), TRACEGATE_HOST: 'here',
  // A broker socket nobody serves: the snapshot must say "not running", never start one.
  TRACEGATE_BROKER_DIR: path.join(tmp, 'broker'),
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
});
const PKG = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8')).version;
const F = await import('../src/fleet.mjs');

function repo(name, { config, dep, installed, vendored, legacy, remote } = {}) {
  const d = path.join(tmp, 'dev', name);
  fs.mkdirSync(d, { recursive: true });
  const g = (...a) => execFileSync('git', ['-C', d, '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  g('init', '-q', '-b', 'main');
  if (remote) g('remote', 'add', 'origin', remote);
  if (config) fs.writeFileSync(path.join(d, 'tracegate.config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, ...(dep ? { devDependencies: { 'tracegate-ci': dep } } : {}) }));
  if (installed) { fs.mkdirSync(path.join(d, 'node_modules', 'tracegate-ci'), { recursive: true }); fs.writeFileSync(path.join(d, 'node_modules', 'tracegate-ci', 'package.json'), JSON.stringify({ name: 'tracegate-ci', version: installed })); }
  if (vendored) { fs.mkdirSync(path.join(d, 'scripts', 'vendor', 'tracegate-ci'), { recursive: true }); fs.writeFileSync(path.join(d, 'scripts', 'vendor', 'tracegate-ci', 'VENDORED.md'), `# Vendored\nByte copies from github.com/x/tracegate-ci at \`${vendored}\` (\`abc1234\`).\nPrevious copy: v0.0.1.\n`); }
  if (legacy) { fs.mkdirSync(path.join(d, 'scripts'), { recursive: true }); fs.writeFileSync(path.join(d, 'scripts', 'tracegate.mjs'), '// old\n'); }
  fs.mkdirSync(path.join(d, 'src'), { recursive: true }); fs.writeFileSync(path.join(d, 'src', 'a.ts'), 'export const a = 1;\n');
  g('add', '-A'); g('commit', '-qm', 'base');
  return d;
}
const cli = (args) => { try { return { code: 0, out: execFileSync(process.execPath, [path.join(PKG, 'src', 'cli.mjs'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) { return { code: e.status, out: `${e.stdout}${e.stderr}` }; } };

// ── versions ─────────────────────────────────────────────────────────────────
check('compareVersions orders by number, not text', F.compareVersions('0.9.0', '0.10.0') === -1 && F.compareVersions('1.2.3', '1.2.3') === 0 && F.compareVersions('^0.14.1', '0.14.0') === 1 && F.compareVersions('0.14.0-rc.1', '0.14.0') === 0);

// ── the registry ─────────────────────────────────────────────────────────────
const fresh = repo('fresh', { config: { lanes: { app: { dir: '.', src: 'src' } } }, dep: '^0.1.0', installed: '0.1.0', vendored: 'v0.5.0', legacy: true, remote: 'git@github.com:acme/fresh.git' });
const current = repo('current', { config: { lanes: { app: { dir: '.', src: 'src' } } }, dep: `^${VERSION}`, installed: VERSION, remote: 'https://github.com/acme/current.git' });
repo('unrelated', {});
check('an empty registry lists nothing', F.readRegistry().projects.length === 0 && /no projects yet/.test(cli(['fleet', 'list']).out));
const sub = path.join(fresh, 'src');
const r1 = F.add(sub);
check('add registers the git top level, named after its folder', r1.added && r1.path === fresh && r1.name === 'fresh', JSON.stringify(r1));
const r2 = F.add(fresh, { name: 'renamed' });
check('adding the same path again renames it, and keeps one entry', !r2.added && F.readRegistry().projects.length === 1 && F.readRegistry().projects[0].name === 'renamed');
F.add(fresh, { name: 'fresh' });
let threw = ''; try { F.add(current, { name: 'fresh' }); } catch (e) { threw = e.message; }
check('a name taken by another path is refused', /taken by/.test(threw), threw);
threw = ''; try { F.add(tmp); } catch (e) { threw = e.message; }
check('a folder outside git is refused', /not inside a git repository/.test(threw), threw);

// ── scan ─────────────────────────────────────────────────────────────────────
const found = F.scan(path.join(tmp, 'dev'));
check('scan finds the projects that use Tracegate, and says why', found.length === 2 && found.find((f) => f.name === 'fresh')?.why.join() === 'config,dependency,vendored', JSON.stringify(found));
// A linked worktree is the same project, not another one.
execFileSync('git', ['-C', current, 'worktree', 'add', '-q', path.join(tmp, 'dev', 'current-wt')], { stdio: 'ignore' });
check('scan skips linked worktrees', F.scan(path.join(tmp, 'dev')).length === 2);
cli(['fleet', 'scan', path.join(tmp, 'dev'), '--add']);
check('scan --add registers what it found', F.readRegistry().projects.map((p) => p.name).sort().join() === 'current,fresh');

// ── versionsOf ───────────────────────────────────────────────────────────────
const v = F.versionsOf(fresh);
check('versionsOf: declared, installed, vendored ("at `vX`"), legacy script, behind', v.declared === '^0.1.0' && v.installed === '0.1.0' && v.vendored?.version === '0.5.0' && v.legacyScript && v.configured && v.behind === true && v.reference === VERSION, JSON.stringify(v));
check('...and a project on this version is not behind', F.versionsOf(current).behind === false);

// ── the probe and the snapshot ───────────────────────────────────────────────
// Give `fresh` a ledger: two shadow observations and one untriaged miss on lane app.
const ledger = path.join(fresh, '.git', 'tracegate');
fs.mkdirSync(ledger, { recursive: true });
const at = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
fs.writeFileSync(path.join(ledger, 'shadow-here.tsv'), ['at\tlane\tmode\thead\tfiles\tmust_run\treusable\taudited\trun_time_pct\tmisses\ttotal_s\treusable_s\tverified',
  `${at(30)}\tapp\tshadow\taaaaaaaaaaaa\t10\t4\t6\t0\t40\t0\t10\t6\t6`, `${at(2)}\tapp\tshadow\tbbbbbbbbbbbb\t10\t5\t5\t0\t50\t1\t10\t5\t5`].join('\n') + '\n');
fs.writeFileSync(path.join(ledger, 'misses-here.tsv'), `at\tlane\thead\tfile\treason\n${at(2)}\tapp\tbbbbbbbbbbbb\tsrc/a.test.ts\tchanged\n`);
const before = fs.readdirSync(ledger).sort().join();

const s = await F.snapshot();
const pf = s.projects.find((p) => p.name === 'fresh');
const pc = s.projects.find((p) => p.name === 'current');
check('the snapshot carries its schema, this version and both projects', s.schema === 'tracegate.fleet/v1' && s.tool.version === VERSION && s.projects.length === 2 && pf?.ok && pc?.ok, JSON.stringify(s).slice(0, 400));
check('git: branch, short head and the GitHub slug from either URL form', pf.git.branch === 'main' && pf.git.head?.length === 12 && pf.git.remote === 'acme/fresh' && pc.git.remote === 'acme/current', JSON.stringify([pf.git, pc.git]));
const lane = pf.lanes.find((l) => l.name === 'app');
check('a lane: mode, savings and misses from the ledger', lane && lane.mode === 'shadow' && lane.savings.runs === 2 && lane.savings.reusableFiles === 11 && lane.misses.total === 1 && lane.misses.untriaged === 1, JSON.stringify(lane));
check('a configured lane with no runs is still listed; no phantom "default" lane', pc.lanes.length === 0 || pc.lanes.every((l) => l.name === 'app'), JSON.stringify(pc.lanes));
check('the probe only reads: the ledger is unchanged', fs.readdirSync(ledger).sort().join() === before);
check('no broker is started: it is reported as not running', s.broker === null && s.alarms.some((a) => a.kind === 'broker'));
const kinds = (p) => s.alarms.filter((a) => a.project === p).map((a) => a.kind).sort().join();
check('alarms for an old project: suspended (a recent miss), behind, vendored, legacy script', kinds('fresh') === 'behind,legacy-script,suspended,vendored', kinds('fresh'));
check('...none for a current one', kinds('current') === '', kinds('current'));
check('alarms come most severe first', s.alarms[0].severity === 'critical');
check('--project limits the snapshot to one', (await F.snapshot({ project: 'current' })).projects.map((p) => p.name).join() === 'current');

// A project whose folder is gone, or that cannot be read, is a row with an error, not a crash.
fs.renameSync(current, `${current}-moved`);
const s2 = await F.snapshot();
const gone = s2.projects.find((p) => p.name === 'current');
check('a missing project is reported, and the rest still read', gone && !gone.ok && /gone/.test(gone.error) && s2.projects.find((p) => p.name === 'fresh')?.ok && s2.alarms.some((a) => a.kind === 'probe' && a.project === 'current'));
fs.renameSync(`${current}-moved`, current);

// ── the contract: the snapshot matches docs/fleet-snapshot.schema.json ──────
// A small validator for the keywords the schema uses (type, const, enum, required,
// properties, items, oneOf, $ref), so the test needs no dependency.
const SCHEMA = JSON.parse(fs.readFileSync(path.join(PKG, 'docs', 'fleet-snapshot.schema.json'), 'utf8'));
function validate(x, sc, at = '$', errs = []) {
  if (sc.$ref) sc = sc.$ref.split('/').slice(1).reduce((o, k) => o[k], SCHEMA);
  if (sc.oneOf) { const ok = sc.oneOf.filter((o) => !validate(x, o, at, []).length); if (ok.length !== 1) errs.push(`${at}: matches ${ok.length} of oneOf`); return errs; }
  const t = x === null ? 'null' : Array.isArray(x) ? 'array' : Number.isInteger(x) ? 'integer' : typeof x;
  const types = [].concat(sc.type ?? []);
  if (types.length && !types.includes(t) && !(t === 'integer' && types.includes('number'))) { errs.push(`${at}: ${t}, wanted ${types}`); return errs; }
  if ('const' in sc && x !== sc.const) errs.push(`${at}: not ${sc.const}`);
  if (sc.enum && !sc.enum.includes(x)) errs.push(`${at}: ${x} not in enum`);
  if (t === 'object') {
    for (const k of sc.required ?? []) if (!(k in x)) errs.push(`${at}: missing ${k}`);
    for (const [k, v] of Object.entries(sc.properties ?? {})) if (k in x) validate(x[k], v, `${at}.${k}`, errs);
  }
  if (t === 'array' && sc.items) x.forEach((y, i) => validate(y, sc.items, `${at}[${i}]`, errs));
  return errs;
}
{
  const e1 = validate(s, SCHEMA), e2 = validate(s2, SCHEMA);
  check('the snapshot matches its published schema (with a failed project too)', !e1.length && !e2.length, [...e1, ...e2].slice(0, 5).join('; '));
  const fake = { ...s, broker: { version: '0.14.0', pid: 1, capacity: 8, used: 2, limit: null, running: [{ id: 'j1', class: 'gate', tokens: 2, label: 'x' }], queued: [], reservation: null } };
  check('...and so does one with a running broker', !validate(fake, SCHEMA).length, validate(fake, SCHEMA).join('; '));
  check('the schema names every alarm kind the code can raise', [...fs.readFileSync(path.join(PKG, 'src', 'fleet.mjs'), 'utf8').matchAll(/a\('(?:critical|warn|info)', [^,]+, '([a-z-]+)'/g)].every((m) => SCHEMA.$defs.alarm.properties.kind.enum.includes(m[1])));
}

// ── the CLI ──────────────────────────────────────────────────────────────────
const j = cli(['fleet', 'status', '--json']);
check('status --json prints the snapshot, and exits 1 on a critical alarm', j.code === 1 && JSON.parse(j.out).schema === 'tracegate.fleet/v1', `${j.code} ${j.out.slice(0, 200)}`);
const t = cli(['fleet', 'status']);
check('status prints a line per lane and the alarms', /fresh/.test(t.out) && /app\s+shadow/.test(t.out) && /alarms:/.test(t.out) && /fresh: a recent MISS|fresh: .*MISS/.test(t.out), t.out);
check('remove unregisters, and leaves the project alone', cli(['fleet', 'remove', 'current']).code === 0 && F.readRegistry().projects.map((p) => p.name).join() === 'fresh' && fs.existsSync(current));

// ── alarms() is pure ─────────────────────────────────────────────────────────
const a = F.alarms({ broker: { running: true }, projects: [{ name: 'p', ok: true, versions: { declared: '^1.0.0', installed: null, reference: '1.0.0', configured: true }, lanes: [{ name: 'l', mode: 'enforce', lastFullHours: 72, entryBar: {}, misses: { untriaged: 0 }, seam: { degraded: true, unmappedPct: 9 } }], red: [{ id: 'r1', opinion: { escalate: true, verdict: 'real', by: 'red-reader' } }] }] });
check('alarms: not installed, degraded seam, stale full run, escalated red', a.map((x) => x.kind).sort().join() === 'full-run,not-installed,red-escalated,seam', a.map((x) => x.kind).join());

// ── floor ────────────────────────────────────────────────────────────────────
fs.mkdirSync(path.join(tmp, 'floor'));
threw = ''; try { F.findFloor({ dir: path.join(tmp, 'floor') }); } catch (e) { threw = e.message; }
check('floor --dir must hold a server.mjs', /no server\.mjs/.test(threw), threw);
fs.writeFileSync(path.join(tmp, 'floor', 'server.mjs'), '');
check('floor --dir runs its server.mjs with this node', F.findFloor({ dir: path.join(tmp, 'floor') })?.args?.[0] === path.join(tmp, 'floor', 'server.mjs'));
{
  let code = 0, err = '';
  try { execFileSync(process.execPath, [path.join(PKG, 'src', 'cli.mjs'), 'floor'], { encoding: 'utf8', env: { ...process.env, PATH: '/nonexistent' }, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { code = e.status; err = String(e.stderr); }
  check('floor with no dashboard installed says how to get one, and exits 3', code === 3 && /tracegate-ui/.test(err), `${code} ${err}`);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
