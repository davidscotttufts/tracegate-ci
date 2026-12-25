#!/usr/bin/env node
// Fails when a tracked file holds something that must not be published: a home-directory path, a real
// email address, a token or private key, a cloud bucket, or any word from your own private list.
//
// The private list is never committed (it would publish what it guards). Give it as
//   $TRACEGATE_LEAK_PATTERNS        one regular expression per line (CI: from a repository secret)
//   ~/.config/tracegate/leak-patterns.txt   the same, on your machine
// Lines starting with # are comments. Matching is case-insensitive. A line carrying the marker
// `leak-check: allow` is skipped: use it on a test fixture (a fake key, a fake bucket) and say why.
//
//   node scripts/check-leaks.mjs            scan every tracked file (and staged new ones)
//   node scripts/check-leaks.mjs --staged   scan only what is staged (the pre-commit hook)
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BUILT_IN = [
  ['home path', /(?:\/Users|\/home)\/(?!runner\b|you\b|me\b|name\b|user\b)[a-z][\w.-]+\//i],
  ['email address', /\b(?!git@)[\w.+-]+@(?!example\.(?:com|org|net)|[\w-]+\.(?:invalid|test|example|localhost)\b|users\.noreply\.github\.com|anthropic\.com)[\w-]+\.[\w.]{2,}\b/i],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ['AWS key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[abpr]-[A-Za-z0-9-]{10,}/],
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----/],
  ['cloud bucket', /\b(?:gs|s3):\/\/(?!bucket\b|your-|my-|example)[a-z0-9][\w.-]{2,}/i],
];
// Files whose job is to name people or quote other projects' text.
const SKIP = [/^LICENSE$/, /^NOTICE$/, /^public\/vendor\//, /^public\/js\/vendor\/.*\/(LICENSE|NOTICE\.md)$/, /^scripts\/check-leaks\.mjs$/, /\.(glb|webp|png|jpg|gif|ico|woff2|mp4)$/];

function privatePatterns() {
  const sources = [process.env.TRACEGATE_LEAK_PATTERNS || ''];
  const file = path.join(os.homedir(), '.config', 'tracegate', 'leak-patterns.txt');
  if (existsSync(file)) sources.push(readFileSync(file, 'utf8'));
  return sources.join('\n').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => ['private word', new RegExp(l, 'i')]);
}

const staged = process.argv.includes('--staged');
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 28 });
const files = (staged ? git('diff', '--cached', '--name-only', '--diff-filter=ACMR') : git('ls-files', '--cached', '--others', '--exclude-standard'))
  .split('\n').filter(Boolean).filter((f) => !SKIP.some((r) => r.test(f)));
const rules = [...BUILT_IN, ...privatePatterns()];
const hits = [];
for (const f of files) {
  let text;
  try { text = staged ? git('show', `:${f}`) : readFileSync(f, 'utf8'); } catch { continue; }
  text.split('\n').forEach((line, i) => {
    if (/leak-check:\s*allow/.test(line)) return; // a fixture on purpose (say why on the line)
    for (const [what, re] of rules) if (re.test(line)) hits.push(`${f}:${i + 1}: ${what}`);
  });
}
const priv = rules.length - BUILT_IN.length;
if (hits.length) {
  // Name the rule and the place, never the match: the output may land in a public CI log.
  console.error(`check-leaks: ${hits.length} finding(s) in ${files.length} files (${priv} private patterns):\n${hits.slice(0, 200).join('\n')}`);
  process.exit(1);
}
console.log(`check-leaks: clean (${files.length} files, ${BUILT_IN.length} built-in and ${priv} private patterns)`);
