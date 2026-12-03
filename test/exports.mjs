#!/usr/bin/env node
// Exports tests: every entry in package.json "exports" resolves, through the package's own
// name, to a file that exists and that `npm pack` ships. Library subpaths are imported and
// must export what a consumer is told to use; entry points (they run, or need a peer
// dependency) are only resolved.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const spec = (key) => (key === '.' ? pkg.name : `${pkg.name}/${key.slice(2)}`);

// Entry points: they start something when imported, or need an optional peer dependency.
const RESOLVE_ONLY = new Set(['./broker/main', './vitest-setup', './jest-environment', './package.json']);
// What each library subpath must export (its documented shape), and what it must NOT.
const MUST = {
  '.': ['ctx', 'lane', 'decide', 'select', 'report', 'ingest', 'status'],
  './config': ['ctx', 'resetContext', 'lane', 'DEFAULTS', 'FP_VERSION', 'TOOL_DIR'],
  './ledger': ['ledgerDir', 'readTsv', 'readFps', 'getBlob', 'SHADOW_HEADER', 'MISSES_HEADER', 'TRIAGE_HEADER', 'SHARED_LOGS', 'LOCAL_LOGS'],
  './red': ['listRed', 'readPacket', 'opinions', 'verdict', 'packetVerdict', 'gateVerdict', 'writePacket', 'annotate', 'VERDICTS', 'CLASSES'],
  './train': ['queue', 'history', 'status', 'add', 'drop', 'run'],
  './broker/client': ['call', 'lease', 'observe', 'connect', 'EX_TEMPFAIL'],
};
const MUST_NOT = { './ledger': ['writeFp', 'putBlob', 'appendTsv', 'dropFps', 'writeAtomic'] };

// Every file `npm pack` would ship.
let packed = null;
try {
  const out = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  packed = new Set(out[0].files.map((f) => f.path));
} catch (e) { console.log(`  (npm pack --dry-run unavailable: ${e.message.split('\n')[0]}; the shipped-files checks are skipped)`); }

for (const [key, target] of Object.entries(pkg.exports)) {
  // A wildcard export stands for every file under its directory.
  const pairs = key.includes('*')
    ? (() => {
      const dir = target.slice(2, target.indexOf('*'));
      const files = fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map(String).filter((f) => fs.statSync(path.join(ROOT, dir, f)).isFile());
      check(`${key}: matches at least one file`, files.length > 0);
      return files.map((f) => [key.replace('*', f.split(path.sep).join('/')), `./${dir}${f.split(path.sep).join('/')}`]);
    })()
    : [[key, target]];
  for (const [k, t] of pairs) {
    let resolved = null;
    try { resolved = fileURLToPath(import.meta.resolve(spec(k))); } catch (e) { check(`${spec(k)} resolves`, false, e.message); continue; }
    check(`${spec(k)} → ${t}`, resolved === path.join(ROOT, t) && fs.existsSync(resolved), resolved);
    if (packed) check(`${spec(k)}: npm pack ships ${t.slice(2)}`, packed.has(t.slice(2)));
  }
  if (key.includes('*') || RESOLVE_ONLY.has(key)) continue;
  let mod = null;
  try { mod = await import(spec(key)); } catch (e) { check(`${spec(key)} imports`, false, e.message.split('\n')[0]); continue; }
  check(`${spec(key)} imports, with exports`, Object.keys(mod).length > 0);
  const missing = (MUST[key] ?? []).filter((n) => !(n in mod));
  if (MUST[key]) check(`${spec(key)} exports ${MUST[key].join(', ')}`, !missing.length, `missing ${missing.join(', ')}`);
  const leaked = (MUST_NOT[key] ?? []).filter((n) => n in mod);
  if (MUST_NOT[key]) check(`${spec(key)} does not export the writers (${MUST_NOT[key].join(', ')})`, !leaked.length, `exports ${leaked.join(', ')}`);
}

// Each subpath a consumer is told to use is in the map (a deleted line fails here, not in their CI).
for (const k of [...Object.keys(MUST), './broker/main']) check(`exports has ${k}`, k in pkg.exports);
// The shipped agent procedures are reachable by name.
for (const f of fs.readdirSync(path.join(ROOT, 'agents'))) {
  let ok = false; try { ok = fs.existsSync(fileURLToPath(import.meta.resolve(`${pkg.name}/agents/${f}`))); } catch { /* not exported */ }
  check(`${pkg.name}/agents/${f} resolves`, ok);
}
// The broker's own entry, resolved, is what `node <it> serve` runs (it must not need the rest of the package).
check('broker/main is the broker-only entry', /serve/.test(fs.readFileSync(fileURLToPath(import.meta.resolve(`${pkg.name}/broker/main`)), 'utf8')) && pathToFileURL(path.join(ROOT, 'src/broker/main.mjs')).href === import.meta.resolve(`${pkg.name}/broker/main`));

console.log(`\n== exports tests: ${pass} passed${fail ? `, ${fail} FAILED` : ''} ==`);
process.exit(fail ? 1 : 0);
