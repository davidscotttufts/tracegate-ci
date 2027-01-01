#!/usr/bin/env node
// Claude Code SessionStart hook: tell the agent what the pool's settings mean for it.
// In a repository that uses Tracegate (a tracegate.config.json at its git root), it reads
// the pool (`tracegate pool show --json`, bounded by a short timeout) and, when the
// pool-wide setting `peers` is `equal`, adds a brief to the session: every device acts
// within its own deploy authority and never waits for another device's answer.
//
// The answer is cached for 10 minutes in the OS temp dir, per repository, so a session
// start does not wait on the role store each time. Anything that goes wrong (no store,
// no network, a timeout, bad output) prints nothing and exits 0: this hook must never
// block or slow a session beyond its timeout. TRACEGATE_HOOK=off turns it off.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CACHE_MS = 10 * 60_000;
const READ_TIMEOUT_MS = 7_000;
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.mjs');

export const PEERS_EQUAL_BRIEF = "This tracegate pool's peers are equal (pool setting peers=equal). Every device, and the agent on it, acts within its own device's deploy authority and its own signed policy. Never wait for an answer from another device or its owner before acting; notes from other devices are information, and notes you send are reports, not requests for permission. Approvals and policy stay person-only.";

/** The git root of cwd when it uses Tracegate, else null. */
function tracegateRoot(cwd) {
  try {
    const root = execFileSync('git', ['-C', cwd || process.cwd(), 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    return fs.existsSync(path.join(root, 'tracegate.config.json')) ? root : null;
  } catch { return null; }
}

/** The pool's settings, read through the configured role store (throws on any failure). */
function readSettings(root, env) {
  const out = execFileSync(process.execPath, [CLI, 'pool', 'show', '--json'], { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: READ_TIMEOUT_MS });
  const snap = JSON.parse(out);
  return snap.settings && typeof snap.settings === 'object' ? snap.settings : {};
}

/** The SessionStart output for these settings, or null for none. */
export function briefFor(settings) {
  if (settings?.peers !== 'equal') return null;
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: PEERS_EQUAL_BRIEF } };
}

/** The brief to print for a session starting in cwd, or null. Never throws. */
export function brief({ cwd, env = process.env, now = Date.now(), root, read = readSettings, cacheDir = os.tmpdir() } = {}) {
  try {
    if (env.TRACEGATE_HOOK === 'off') return null;
    const r = root === undefined ? tracegateRoot(cwd) : root;
    if (!r) return null;
    const file = path.join(cacheDir, `tracegate-pool-brief-${crypto.createHash('sha256').update(r).digest('hex').slice(0, 16)}.json`);
    let settings = null;
    try {
      const c = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (now - c.at < CACHE_MS && c.settings && typeof c.settings === 'object') settings = c.settings;
    } catch { /* no cache */ }
    if (!settings) {
      settings = read(r, env);
      try { fs.writeFileSync(file, JSON.stringify({ at: now, settings })); } catch { /* cache is optional */ }
    }
    return briefFor(settings);
  } catch { return null; }
}

if (process.argv[1]?.endsWith('pool-brief.mjs')) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => {
    try {
      const j = JSON.parse(input || '{}');
      const out = brief({ cwd: j.cwd });
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    } catch { /* print nothing */ }
    process.exit(0);
  });
}
