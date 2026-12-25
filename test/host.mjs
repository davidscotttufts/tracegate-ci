#!/usr/bin/env node
// Host identity (config.mjs resolveHost, ledger.mjs otherHostNames). Per-host ledger
// files are named by the host. The OS name alone is not stable: a network renamed a
// Mac from "MacBook-Pro-2" to "Mac" and back (MEASURED in an adopter, 2026-12-06),
// which split that machine's full-, misses-, shadow- … history across two names.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(PKG, 'src', 'cli.mjs');
let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];
const { resolveHost, hostNameOf } = await import('../src/config.mjs');
const { hostOfLog, otherHostNames } = await import('../src/ledger.mjs');

// ── resolution order ────────────────────────────────────────────────────────
const cfg = { hostEnv: ['MY_BUS_HOST', 'OTHER_HOST'] };
const osName = resolveHost({}, {}).host;
check('order: TRACEGATE_HOST wins over everything', resolveHost({ TRACEGATE_HOST: 'pinned', MY_BUS_HOST: 'bus', TRACEGATE_TEST_HOSTNAME: 'os' }, cfg).host === 'pinned' && resolveHost({ TRACEGATE_HOST: 'pinned' }, cfg).from === 'TRACEGATE_HOST');
check('order: then the first set variable the config\'s hostEnv names', (() => { const r = resolveHost({ MY_BUS_HOST: 'MacBook-Pro-2', OTHER_HOST: 'x', TRACEGATE_TEST_HOSTNAME: 'Mac' }, cfg); return r.host === 'MacBook-Pro-2' && r.from === 'MY_BUS_HOST'; })());
check('order: ...skipping an unset or empty one', resolveHost({ MY_BUS_HOST: '', OTHER_HOST: 'second' }, cfg).host === 'second');
check('order: hostEnv may be a single name', resolveHost({ MY_BUS_HOST: 'one' }, { hostEnv: 'MY_BUS_HOST' }).host === 'one');
check('order: a variable the config does not name is ignored', resolveHost({ MY_BUS_HOST: 'bus' }, {}).host === osName);
check('order: then os.hostname() without its domain suffix', (() => { const r = resolveHost({ TRACEGATE_TEST_HOSTNAME: 'Mac.lan.example.com' }, {}); return r.host === 'Mac' && r.from === 'os.hostname()'; })());
check('order: with nothing set, the OS\'s own answer', resolveHost({}, {}).host === osName);
check('order: on a Mac, LocalHostName wins over os.hostname() (the network renames, the user does not)', (() => { const r = resolveHost({}, {}, { localHostName: () => 'Studio' }); return r.host === 'Studio' && r.from === 'LocalHostName'; })());
check('order: no LocalHostName (Linux, Windows, or unset) falls back to os.hostname()', resolveHost({}, {}, { localHostName: () => null }).from === 'os.hostname()');
check('order: TRACEGATE_TEST_HOSTNAME stands in for both OS answers', resolveHost({ TRACEGATE_TEST_HOSTNAME: 'Fake' }, {}, { localHostName: () => 'Studio' }).host === 'Fake');
check('every source is sanitised for a file name (first label, [A-Za-z0-9_-])', resolveHost({ TRACEGATE_HOST: 'a b.c' }).host === 'a_b' && resolveHost({ MY_BUS_HOST: 'x/y.z' }, cfg).host === 'x_y');

// ── log names → hosts ───────────────────────────────────────────────────────
check('hostOfLog: longest prefix wins (red-opinions- is not red-)', hostOfLog('red-opinions-Mac.jsonl') === 'Mac' && hostOfLog('red-Mac.tsv') === 'Mac' && hostOfLog('fullred-MacBook-Pro-2.tsv') === 'MacBook-Pro-2');
check('hostOfLog: not a per-host log → null', hostOfLog('daemon.log') === null && hostOfLog('full-.tsv') === null);

// ── which other names are probably this machine ─────────────────────────────
const hosts = { Mac: ['full'], 'MacBook-Pro-2': ['full', 'misses'], other: ['full'] };
check('others: this host has no history, others do → all of them', otherHostNames({ host: 'New', hosts, aliases: [], synced: true }).join() === 'Mac,MacBook-Pro-2,other');
check('others: no sync configured → every other name (no other machine writes here)', otherHostNames({ host: 'Mac', hosts, aliases: [], synced: false }).join() === 'MacBook-Pro-2,other');
check('others: synced ledger → only names this machine wrote under', otherHostNames({ host: 'Mac', hosts, aliases: ['Mac', 'MacBook-Pro-2'], synced: true }).join() === 'MacBook-Pro-2');
check('others: synced ledger, no alias → nothing to say', otherHostNames({ host: 'Mac', hosts, aliases: [], synced: true }).length === 0);
check('others: only this host → nothing to say', otherHostNames({ host: 'Mac', hosts: { Mac: ['full'] }, aliases: [], synced: false }).length === 0);

// ── end to end: the files are named by the resolved host; status warns ─────
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-host-test-')));
const repo = path.join(tmp, 'repo'); const ledger = path.join(tmp, 'ledger');
fs.mkdirSync(repo);
const g = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).stdout.trim();
g('init', '-q');
fs.writeFileSync(path.join(repo, 'tracegate.config.json'), JSON.stringify({ hostEnv: 'MY_BUS_HOST', lanes: { app: { dir: '.', src: 'src' } } }));
g('add', '-A'); g('commit', '-qm', 'one');
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TRACEGATE'))), TRACEGATE_ROOT: repo, TRACEGATE_LEDGER: ledger, TRACEGATE_MACHINE_ID: 'host-test-machine', TRACEGATE_TEST_LIST: '' };
const cli = (e, ...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: repo, encoding: 'utf8', env: { ...env, ...e } });
cli({ MY_BUS_HOST: 'MacBook-Pro-2.local', TRACEGATE_TEST_HOSTNAME: 'Mac' }, 'full-done', '--lane', 'app');
check('e2e: the config\'s hostEnv names the files, not the OS name', fs.existsSync(path.join(ledger, 'full-MacBook-Pro-2.tsv')) && !fs.existsSync(path.join(ledger, 'full-Mac.tsv')), fs.readdirSync(ledger).join());
const same = cli({ MY_BUS_HOST: 'MacBook-Pro-2', TRACEGATE_TEST_HOSTNAME: 'Mac' }, 'status').stdout;
check('e2e: status names the host and where it came from, and has nothing to warn about', /host MacBook-Pro-2, from MY_BUS_HOST/.test(same) && !/other host names/.test(same), same);
// The variable is missing (a job started without it): the OS name, "Mac", is used.
cli({ TRACEGATE_TEST_HOSTNAME: 'Mac' }, 'full-done', '--lane', 'app');
const split = cli({ TRACEGATE_TEST_HOSTNAME: 'Mac' }, 'status').stdout;
check('e2e: a split is reported: "ledger has history under other host names: …"', split.includes('ledger has history under other host names: MacBook-Pro-2') && /writes as Mac, from os\.hostname\(\)/.test(split), split);
check('e2e: machines/ records both names this machine wrote under', fs.readdirSync(path.join(ledger, 'machines')).length === 1 && fs.readFileSync(path.join(ledger, 'machines', fs.readdirSync(path.join(ledger, 'machines'))[0]), 'utf8').split('\n').filter(Boolean).sort().join() === 'Mac,MacBook-Pro-2');
const fresh = cli({ TRACEGATE_HOST: 'Brand-New' }, 'status').stdout;
check('e2e: a host with no history while others have some is reported', fresh.includes('ledger has history under other host names: Mac, MacBook-Pro-2'), fresh);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n== host tests: ${fail} FAILED, ${pass} passed ==` : `\n== host tests: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
