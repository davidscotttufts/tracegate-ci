// `tracegate fleet` — every project on this machine that uses Tracegate, in one snapshot.
//
// Everything else in Tracegate works on ONE repository (its ledger lives in that repo's
// .git). The fleet is the view across them: a registry of project paths, and a snapshot
// (`fleet status --json`, schema `tracegate.fleet/v1` in docs/fleet-snapshot.schema.json)
// of each project's installed version, lanes (mode, entry bar, savings, misses), red runs
// and merge-train queue, plus this machine's broker and load, and the alarms all of that
// adds up to. A dashboard draws it (`tracegate floor`); an agent reads it (MCP
// `fleet_status`); a person reads `tracegate fleet status`.
//
// Read-only and local, like the rest of Tracegate: each project is probed in its own
// child process (its own context, its own failure, a time limit), the probe only READS
// the ledger, and nothing goes over the network unless you pass --bus (the release
// bus, which is already a network store you configured).
//
// The registry: $TRACEGATE_FLEET, else $XDG_CONFIG_HOME/tracegate/fleet.json, else
// ~/.config/tracegate/fleet.json:  { "version": 1, "projects": [{ "name", "path", "addedAt" }] }
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHost } from './config.mjs';

export const SCHEMA = 'tracegate.fleet/v1';
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
const TOOL_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// ── the registry ─────────────────────────────────────────────────────────────
export function registryPath() {
  if (process.env.TRACEGATE_FLEET) return path.resolve(process.env.TRACEGATE_FLEET);
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'tracegate', 'fleet.json');
}
export function readRegistry() {
  try {
    const r = JSON.parse(fs.readFileSync(registryPath(), 'utf8'));
    return { version: 1, projects: Array.isArray(r.projects) ? r.projects.filter((p) => p && typeof p.path === 'string') : [] };
  } catch { return { version: 1, projects: [] }; }
}
function writeRegistry(r) {
  const p = registryPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(r, null, 2)}\n`);
  fs.renameSync(tmp, p);
}
const toplevel = (dir) => execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** Register a project (the git top level of `dir`). Re-adding a path renames it. */
export function add(dir = '.', o = {}) {
  let root;
  try { root = fs.realpathSync.native(toplevel(path.resolve(dir))); } catch { throw new Error(`fleet add: ${dir} is not inside a git repository`); }
  const name = o.name && o.name !== true ? String(o.name) : path.basename(root);
  if (!/^[\w.@-][\w.@ -]{0,99}$/.test(name)) throw new Error(`fleet add: bad name "${name}"`);
  const r = readRegistry();
  const clash = r.projects.find((p) => p.name === name && p.path !== root);
  if (clash) throw new Error(`fleet add: the name "${name}" is taken by ${clash.path}; pass --name`);
  const had = r.projects.find((p) => p.path === root);
  if (had) had.name = name; else r.projects.push({ name, path: root, addedAt: new Date().toISOString() });
  writeRegistry(r);
  return { name, path: root, added: !had };
}
/** Unregister by name or path. Never touches the project itself. */
export function remove(key) {
  if (!key || key === true) throw new Error('fleet remove: give a project name or path');
  const r = readRegistry();
  const abs = path.resolve(String(key));
  const keep = r.projects.filter((p) => p.name !== key && p.path !== abs);
  if (keep.length === r.projects.length) throw new Error(`fleet remove: no project "${key}" (see \`tracegate fleet list\`)`);
  writeRegistry({ ...r, projects: keep });
  return r.projects.length - keep.length;
}

/**
 * Projects under `dir` (one level down, and `dir` itself) that use Tracegate: a
 * tracegate.config.json, a dependency on tracegate-ci, or a vendored copy. Main
 * checkouts only: a linked worktree (its .git is a file) is the same project.
 */
export function scan(dir) {
  const base = path.resolve(dir && dir !== true ? String(dir) : '.');
  const out = [];
  const look = (d) => {
    try { if (!fs.statSync(path.join(d, '.git')).isDirectory()) return; } catch { return; }
    const why = usesTracegate(d);
    if (why.length) out.push({ name: path.basename(d), path: fs.realpathSync.native(d), why });
  };
  look(base);
  let entries = [];
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { /* none */ }
  for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') look(path.join(base, e.name));
  return out;
}
function usesTracegate(d) {
  const why = [];
  if (fs.existsSync(path.join(d, 'tracegate.config.json'))) why.push('config');
  const pkg = readJson(path.join(d, 'package.json'));
  if (pkg && depRange(pkg)) why.push('dependency');
  if (fs.existsSync(path.join(d, 'scripts', 'vendor', 'tracegate-ci'))) why.push('vendored');
  return why;
}
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const depRange = (pkg) => pkg.dependencies?.['tracegate-ci'] ?? pkg.devDependencies?.['tracegate-ci'] ?? pkg.optionalDependencies?.['tracegate-ci'] ?? null;

// ── versions ─────────────────────────────────────────────────────────────────
/** -1, 0 or 1. Pre-release tags and build metadata are ignored. */
export function compareVersions(a, b) {
  const p = (v) => String(v ?? '').replace(/^[^\d]*/, '').split(/[-+]/)[0].split('.').map((x) => Number(x) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  return 0;
}
/** What a project has of Tracegate: the declared range, the installed version, a vendored copy. */
export function versionsOf(root) {
  const pkg = readJson(path.join(root, 'package.json'));
  const installed = readJson(path.join(root, 'node_modules', 'tracegate-ci', 'package.json'))?.version ?? null;
  const vdir = path.join(root, 'scripts', 'vendor', 'tracegate-ci');
  let vendored = null;
  if (fs.existsSync(vdir)) {
    let text = '';
    for (const f of ['VENDORED.md', 'VERSION', 'package.json']) { try { text = fs.readFileSync(path.join(vdir, f), 'utf8'); break; } catch { /* next */ } }
    // "at `v0.12.0`" in a VENDORED.md, a package.json version, else the first vX.Y.Z.
    const m = text.match(/\bat `?v(\d+\.\d+\.\d+)/) ?? text.match(/"version"\s*:\s*"(\d+\.\d+\.\d+)"/) ?? text.match(/\bv(\d+\.\d+\.\d+)\b/);
    vendored = { version: m ? m[1] : null };
  }
  return {
    declared: pkg ? depRange(pkg) : null,
    installed,
    vendored,
    legacyScript: fs.existsSync(path.join(root, 'scripts', 'tracegate.mjs')),
    configured: fs.existsSync(path.join(root, 'tracegate.config.json')),
    reference: TOOL_VERSION,
    behind: installed ? compareVersions(installed, TOOL_VERSION) < 0 : null,
  };
}

// ── the probe: one project, in its own process ───────────────────────────────
/** Run inside the project (TRACEGATE_ROOT set): its lanes, red runs and train queue. Reads only. */
export async function probe(o = {}) {
  const { ctx, git } = await import('./config.mjs');
  const c = ctx();
  const out = { git: gitInfo(git), versions: versionsOf(c.root), lanes: [], red: [], train: { queued: [] }, ledger: fs.existsSync(c.ledger) };
  if (out.ledger) {
    const { modeDecision, savings, seamOf, lastFullHours } = await import('./predictor.mjs');
    const { laneCard } = await import('./evidence.mjs');
    const sav = new Map(savings().map((s) => [s.lane, s]));
    // A lane the config names, or one with recorded runs: a project with no config (or a config
    // with no lanes, for the broker alone) would otherwise show an empty "default" lane.
    const { readTsv } = await import('./ledger.mjs');
    const seen = new Set(readTsv('shadow-').map((r) => r.lane));
    const named = new Set(Object.keys(readJson(c.configPath)?.lanes ?? {}));
    for (const name of Object.keys(c.lanes).filter((n) => named.has(n) || seen.has(n))) {
      const d = modeDecision(name);
      const s = sav.get(name);
      const card = laneCard(name);
      const h = lastFullHours(name);
      out.lanes.push({
        name, mode: d.mode, why: d.why,
        entryBar: { ok: s.entryBar.ok, recentMiss: s.entryBar.recentMiss, daysLeft: s.entryBar.daysLeft, verified: s.entryBar.verified, verifiedLeft: s.entryBar.verifiedLeft,
          verifiedRuns: s.entryBar.verifiedRuns, verifiedRunsLeft: s.entryBar.verifiedRunsLeft, needs: s.entryBar.needs },
        savings: { runs: s.runs, files: s.files, reusableFiles: s.reusableFiles, totalS: s.totalS, reusableS: s.reusableS, projectedS: s.projectedS, projectedPct: s.projectedPct, auditRate: s.auditRate },
        misses: { total: card.misses.missed, untriaged: card.triage.untriaged, hole: card.triage.hole, flake: card.triage.flake, rate: card.misses.rate, last: card.observations.last },
        lastFullHours: Number.isFinite(h) ? +h.toFixed(1) : null,
        seam: seamOf(name),
      });
    }
    try { out.red = (await import('./red.mjs')).listRed(Number(o.red) > 0 ? Number(o.red) : 5); } catch { /* no packets */ }
    try { out.train = (await import('./train.mjs')).status(); } catch { /* no queue */ }
  }
  if (o.bus) { const b = (await import('./bus.mjs')).busStatus({ n: 20 }); out.bus = b.ok ? { url: b.url, leases: b.leases, events: b.events } : { off: b.why }; }
  return out;
}
function gitInfo(git) {
  const tryGit = (...a) => { try { return git(...a).trim(); } catch { return null; } };
  const url = tryGit('remote', 'get-url', 'origin');
  const m = url?.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
  return { branch: tryGit('rev-parse', '--abbrev-ref', 'HEAD'), head: tryGit('rev-parse', '--short=12', 'HEAD'), remote: m ? m[1] : null };
}
function probeChild(p, o) {
  const args = [CLI, 'fleet', 'probe', '--json', ...(o.bus ? ['--bus'] : [])];
  return new Promise((resolve) => {
    execFile(process.execPath, args, {
      cwd: p.path, timeout: Number(o.timeoutMs) || 30_000, maxBuffer: 64 << 20,
      env: { ...process.env, TRACEGATE_ROOT: p.path, TRACEGATE_PRUNE: 'off' },
    }, (err, stdout, stderr) => {
      if (err) { resolve({ error: (stderr || err.message).trim().split('\n').pop().slice(0, 300) }); return; }
      try { resolve(JSON.parse(stdout)); } catch { resolve({ error: 'probe printed no JSON' }); }
    });
  });
}
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

// ── the snapshot ─────────────────────────────────────────────────────────────
/** Every registered project, this machine's broker and load, and the alarms. */
export async function snapshot(o = {}) {
  const reg = readRegistry();
  const want = o.project && o.project !== true ? String(o.project) : null;
  const list = reg.projects.filter((p) => !want || p.name === want || p.path === path.resolve(want));
  const probes = await pool(list, Number(o.parallel) || 4, (p) => (fs.existsSync(p.path) ? probeChild(p, o) : Promise.resolve({ error: 'path is gone' })));
  const projects = list.map((p, i) => {
    const r = probes[i];
    return r.error ? { name: p.name, path: p.path, ok: false, error: r.error } : { name: p.name, path: p.path, ok: true, ...r };
  });
  const { call } = await import('./broker/client.mjs');
  const quiet = { autostart: false };
  const strip = (x) => { if (x) { delete x.ref; delete x.type; } return x; };
  const broker = strip(await call({ op: 'status' }, quiet).catch(() => null));
  const machine = strip(await call({ op: 'machine' }, quiet).catch(() => null));
  const buses = {};
  for (const p of projects) if (p.bus?.url && !buses[p.bus.url]) buses[p.bus.url] = { url: p.bus.url, leases: p.bus.leases, events: p.bus.events };
  for (const p of projects) if (p.bus?.url) p.bus = { url: p.bus.url };
  const snap = {
    schema: SCHEMA,
    generatedAt: new Date().toISOString(),
    host: resolveHost(process.env).host,
    tool: { version: TOOL_VERSION },
    registry: registryPath(),
    broker: broker && { version: broker.version ?? null, pid: broker.pid, capacity: broker.capacity, used: broker.used, limit: broker.limit ?? null, running: broker.running ?? [], queued: broker.queued ?? [], reservation: broker.reservation ?? null },
    machine: machine && { hw: machine.hw, sample: machine.sample ?? null, limit: machine.limit, mode: machine.mode },
    projects,
    buses: Object.values(buses),
  };
  snap.alarms = alarms(snap);
  return snap;
}

const SEV = { critical: 0, warn: 1, info: 2 };
/** What needs a person, from a snapshot. Pure: the same snapshot gives the same alarms. */
export function alarms(snap) {
  const out = [];
  const a = (severity, project, kind, text, extra = {}) => out.push({ severity, project, kind, text, ...extra });
  for (const p of snap.projects ?? []) {
    if (!p.ok) { a('warn', p.name, 'probe', `could not read ${p.name}: ${p.error}`); continue; }
    const v = p.versions ?? {};
    if (v.declared && !v.installed) a('info', p.name, 'not-installed', `declares tracegate-ci ${v.declared}, not installed in this checkout`);
    if (v.behind) a('warn', p.name, 'behind', `tracegate-ci ${v.installed}, behind ${v.reference}`, { installed: v.installed, reference: v.reference });
    if (v.vendored) a('info', p.name, 'vendored', `carries a vendored copy${v.vendored.version ? ` (v${v.vendored.version})` : ''} in scripts/vendor/tracegate-ci`);
    if (v.legacyScript) a('info', p.name, 'legacy-script', 'still has scripts/tracegate.mjs, the pre-package predictor');
    if (!v.configured && (v.installed || v.declared)) a('info', p.name, 'unconfigured', 'no tracegate.config.json (tracegate init)');
    for (const l of p.lanes ?? []) {
      const where = `${p.name} · ${l.name}`;
      if (l.entryBar?.recentMiss) a('critical', p.name, 'suspended', `${where}: a recent MISS holds the lane in shadow (triage it: tracegate triage)`, { lane: l.name });
      else if (l.misses?.untriaged) a('warn', p.name, 'untriaged', `${where}: ${l.misses.untriaged} miss(es) not triaged`, { lane: l.name });
      if (l.seam?.degraded) a('warn', p.name, 'seam', `${where}: seam degraded (${l.seam.unmappedPct}% unmapped; tracegate doctor)`, { lane: l.name });
      if (l.mode === 'enforce' && l.lastFullHours !== null && l.lastFullHours > 48) a('info', p.name, 'full-run', `${where}: last full run ${Math.round(l.lastFullHours)}h ago`, { lane: l.name });
    }
    for (const r of p.red ?? []) if (r.opinion?.escalate) a('warn', p.name, 'red-escalated', `${p.name}: red run ${r.id} escalated by ${r.opinion.by ?? 'an agent'} (${r.opinion.verdict})`, { id: r.id });
  }
  if (!snap.broker && (snap.projects ?? []).length) a('info', null, 'broker', 'the broker is not running on this machine (tracegate broker install)');
  return out.sort((x, y) => SEV[x.severity] - SEV[y.severity]);
}

// ── `tracegate floor`: the fleet as a 3D floor ───────────────────────────────
// The dashboard is a separate program, Tracegate UI (github.com/davidscotttufts/tracegate-ui),
// so Tracegate keeps no dependencies. It is found at --dir, $TRACEGATE_FLOOR_DIR, or as the
// `tracegate-ui` command on PATH, and is started with TRACEGATE_UI_TRACEGATE set to this CLI.
export function findFloor(o = {}) {
  const dir = o.dir && o.dir !== true ? o.dir : process.env.TRACEGATE_FLOOR_DIR;
  if (dir) {
    const server = path.join(path.resolve(dir), 'server.mjs');
    if (!fs.existsSync(server)) throw new Error(`floor: no server.mjs in ${dir}`);
    return { cmd: process.execPath, args: [server] };
  }
  for (const d of (process.env.PATH ?? '').split(path.delimiter)) {
    const bin = path.join(d, 'tracegate-ui');
    if (d && fs.existsSync(bin)) return { cmd: bin, args: [] };
  }
  return null;
}
async function floor(o) {
  const f = findFloor(o);
  if (!f) {
    console.error('tracegate floor: the dashboard is not installed. It is a separate program, Tracegate UI\n  (https://github.com/davidscotttufts/tracegate-ui): clone it and `npm link` in it (puts `tracegate-ui` on PATH),\n  or point at a clone: tracegate floor --dir <clone>\nThen `tracegate floor` serves this fleet at http://127.0.0.1:4777/?view=dashboard');
    return 3;
  }
  const { spawn } = await import('node:child_process');
  const env = { ...process.env, TRACEGATE_UI_TRACEGATE: CLI, ...(o.port && o.port !== true ? { PORT: String(o.port) } : {}) };
  const child = spawn(f.cmd, f.args, { stdio: 'inherit', env });
  return await new Promise((res) => child.on('exit', (code) => res(code ?? 0)));
}

// ── CLI ──────────────────────────────────────────────────────────────────────
const ago = (iso) => { const h = (Date.now() - Date.parse(iso)) / 3_600_000; return !Number.isFinite(h) ? '' : h < 1 ? `${Math.round(h * 60)}m ago` : h < 48 ? `${Math.round(h)}h ago` : `${Math.round(h / 24)}d ago`; };
function printStatus(s) {
  console.log(`fleet on ${s.host}: ${s.projects.length} project(s), tracegate ${s.tool.version}${s.broker ? `, broker ${s.broker.used}/${s.broker.capacity} token(s) in use, ${s.broker.queued.length} queued` : ', broker not running'}`);
  for (const p of s.projects) {
    if (!p.ok) { console.log(`\n${p.name}  (${p.path})\n  ! ${p.error}`); continue; }
    const v = p.versions;
    console.log(`\n${p.name}  ${p.git.remote ?? p.path}  ${p.git.branch ?? '?'}@${p.git.head ?? '?'}`);
    console.log(`  tracegate-ci ${v.installed ?? 'not installed'}${v.declared ? ` (declared ${v.declared})` : ''}${v.behind ? ` — behind ${v.reference}` : ''}${v.vendored ? `, vendored ${v.vendored.version ?? '?'}` : ''}${v.legacyScript ? ', legacy scripts/tracegate.mjs' : ''}`);
    for (const l of p.lanes) {
      const sv = l.savings;
      console.log(`  ${l.name.padEnd(10)} ${l.mode.padEnd(7)} ${sv.runs} run(s), ${sv.reusableFiles}/${sv.files} file runs reusable${sv.projectedPct !== null ? `, ~${sv.projectedPct}% time saved at enforce` : ''}; misses ${l.misses.total}${l.misses.untriaged ? ` (${l.misses.untriaged} untriaged)` : ''}${l.misses.last ? `; last run ${ago(l.misses.last)}` : ''}`);
    }
    if (!p.ledger) console.log('  no ledger yet');
    else if (!p.lanes.length) console.log('  no lanes configured or recorded');
    if (p.train.queued.length) console.log(`  train: ${p.train.queued.map((q) => q.pr).join(', ')}`);
    if (p.red.length) console.log(`  red runs: ${p.red.map((r) => r.id).join(', ')}`);
  }
  if (s.alarms.length) { console.log('\nalarms:'); for (const x of s.alarms) console.log(`  ${x.severity.padEnd(8)} ${x.project ? `${x.project}: ` : ''}${x.text}`); }
}

export async function fleet(sub, o = {}, id) {
  if (sub === 'add') { const r = add(id ?? '.', o); console.log(`tracegate fleet: ${r.added ? 'added' : 'renamed'} ${r.name} (${r.path})`); return 0; }
  if (sub === 'remove') { remove(id ?? o.name); console.log(`tracegate fleet: removed ${id ?? o.name} from the registry (the project is untouched)`); return 0; }
  if (sub === 'list') {
    const r = readRegistry();
    if (o.json) console.log(JSON.stringify({ registry: registryPath(), ...r }, null, 2));
    else if (!r.projects.length) console.log(`tracegate fleet: no projects yet (${registryPath()}). Add one: tracegate fleet add <path>, or tracegate fleet scan <dir> --add`);
    else for (const p of r.projects) console.log(`${p.name.padEnd(20)} ${p.path}`);
    return 0;
  }
  if (sub === 'scan') {
    const found = scan(id ?? o.dir ?? '.');
    if (o.add) for (const f of found) add(f.path);
    if (o.json) console.log(JSON.stringify(found, null, 2));
    else if (!found.length) console.log('tracegate fleet: no projects using Tracegate found there');
    else for (const f of found) console.log(`${o.add ? 'added ' : ''}${f.name.padEnd(20)} ${f.path}  (${f.why.join(', ')})`);
    return 0;
  }
  if (sub === 'status') { const s = await snapshot(o); if (o.json) console.log(JSON.stringify(s, null, 2)); else printStatus(s); return s.alarms.some((x) => x.severity === 'critical') ? 1 : 0; }
  if (sub === 'probe') { console.log(JSON.stringify(await probe(o))); return 0; }
  throw new Error('fleet: add [<path>] [--name n] | remove <name|path> | list [--json] | scan [<dir>] [--add] [--json] | status [--json] [--project p] [--bus]');
}
export { floor as floorCli };
