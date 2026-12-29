#!/usr/bin/env node
// `train run --remote-gate`: a remote gate that cannot be reached is a FALLBACK,
// and the batch is gated locally exactly as without the option (node_modules
// linked, lease rules unchanged), so the train still lands its green PRs. The
// remote snapshot itself is covered by test/remote-source.mjs (a target-branch
// base ref, a linked worktree) and the loopback run by test/remote-e2e.mjs.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// Host literals are built, not written as user@host, so the leak check does not read them as emails.
const LOOP = '127.0.0.1';
let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-remote-train-')));
const repo = path.join(tmp, 'repo'); fs.mkdirSync(repo);
for (const k of Object.keys(process.env)) if (k.startsWith('TRACEGATE')) delete process.env[k];
Object.assign(process.env, { TRACEGATE_ROOT: repo, TRACEGATE_LEDGER: path.join(tmp, 'ledger'), TRACEGATE_HOST: 'train',
  TRACEGATE_REMOTE_CONFIG: path.join(tmp, 'no-user-remote.json'), TRACEGATE_REMOTE_CACHE: path.join(tmp, 'cache'),
  TRACEGATE_REMOTE_REACH_MS: '800',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid' });
const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const port = await new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const { payloadSha256 } = await import('../src/remote/payload.mjs');
const edKey = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString('base64')}`;

g('init', '-q', '-b', 'main');
w('.gitignore', 'node_modules/\n');
w('tracegate.config.json', JSON.stringify({ lanes: { app: { dir: '.', src: 'src' } },
  remote: { host: `ci@${LOOP}:${port}`, runnerId: 'train-test', publicHostKey: edKey, identityFile: path.join(tmp, 'id_missing'),
    policySha256: payloadSha256(), gate: 'true' } }));
w('src/base.txt', 'base\n');
g('add', '-A'); g('commit', '-qm', 'base');
fs.mkdirSync(path.join(repo, 'node_modules')); // ignored: the local gate needs it linked into its worktree
for (const [b, f] of [['pr1', 'src/one.txt'], ['pr2', 'src/two.txt']]) { g('checkout', '-q', '-b', b, 'main'); w(f, `${b}\n`); g('add', '-A'); g('commit', '-qm', b); g('checkout', '-q', 'main'); }

const T = await import('../src/train.mjs');
for (const p of ['pr1', 'pr2']) T.add({ pr: p });
// The local gate is green only when node_modules is there: a fallback must link it.
const t0 = Date.now();
const r = T.run({ gate: 'test -e node_modules', 'no-lease': true, quiet: true, 'remote-gate': true });
check('an unreachable remote host falls back and the batch lands, gated locally', r.landed.sort().join() === 'pr1,pr2' && !r.rejected.length, JSON.stringify(r));
check('the fallback came within the reach bound (one gate, not a stall)', r.gates === 1 && Date.now() - t0 < 30_000, `${r.gates} gates, ${Date.now() - t0} ms`);
check('the remote attempt really ran first (tracegate remote run made its log dir)', fs.existsSync(path.join(tmp, 'cache', 'logs')));

console.log(fail ? `\n== remote-train tests: ${fail} FAILED, ${pass} passed ==` : `\n== remote-train tests: ${pass} passed ==`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
