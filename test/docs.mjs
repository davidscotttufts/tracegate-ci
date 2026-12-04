#!/usr/bin/env node
// Docs-drift tests: every `tracegate <command> [<subcommand>]` the docs, skills,
// agents, hooks and the CLI's own messages name is one the CLI dispatches, and
// every command the CLI dispatches is documented in the README or the guide.
//
// The known commands are DERIVED from src/cli.mjs (its `cmd === '…'` dispatch and
// its USAGE text) and the subcommands from each command's module (`sub === '…'`)
// plus USAGE, never hard-coded, so a new command lands with its docs and this
// test follows it. It reads only files in this package; it runs no command.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let fail = 0; let pass = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const walk = (rel, ext) => {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  if (fs.statSync(abs).isFile()) return [rel];
  return fs.readdirSync(abs, { recursive: true }).map(String).filter((f) => ext.some((e) => f.endsWith(e))).map((f) => path.posix.join(rel, f.split(path.sep).join('/'))).sort();
};

// ── what the CLI knows ──────────────────────────────────────────────────────
const cli = read('src/cli.mjs');
const usage = /const USAGE = `([\s\S]*?)`;/.exec(cli)?.[1] ?? '';
check('src/cli.mjs has a USAGE string', usage.length > 0);

// Dispatched commands, and the module each one hands its subcommand to.
const dispatched = new Map(); // cmd → Set(sub)
for (const line of cli.split('\n')) {
  for (const m of line.matchAll(/cmd === '([a-z][a-z-]*)'/g)) {
    const cmd = m[1];
    if (!dispatched.has(cmd)) dispatched.set(cmd, new Set());
    for (const s of line.matchAll(/process\.argv\[3\] === '([a-z][a-z-]*)'/g)) dispatched.get(cmd).add(s[1]);
    const mod = /import\('\.\/([\w/.-]+\.mjs)'\)\)\.\w+\(process\.argv\[3\]/.exec(line)?.[1];
    if (mod) for (const s of read(`src/${mod}`).matchAll(/\bsub === '([a-z][a-z-]*)'/g)) dispatched.get(cmd).add(s[1]);
  }
}
const ALIASES = ['version', 'help']; // `version` = --version; `help` prints USAGE
for (const a of ALIASES) dispatched.delete(a);
check('the dispatch names commands', dispatched.size > 20, `${dispatched.size}`);

// USAGE: a command line is two spaces, the command, then its flags or `sub | sub`.
const inUsage = new Map();
let current = null;
for (const line of usage.split('\n')) {
  const m = /^ {2}([a-z][a-z-]*)(?: +(.*))?$/.exec(line);
  if (m) { current = m[1]; if (!inUsage.has(current)) inUsage.set(current, new Set()); }
  else if (!/^ {10}\S/.test(line)) { if (!/^ {11,}/.test(line)) current = null; continue; } // a description line, or the end
  if (!current) continue;
  // The synopsis, without the description column; `sub | sub` alternatives are
  // separated by spaced bars (`gate|train` inside a flag's value is not one).
  const synopsis = (m ? m[2] ?? '' : line.trim()).replace(/ {3,}.*$/, '');
  for (const part of synopsis.split(/(?:^|\s)\|\s/)) { const w = /^\s*([a-z][a-z-]*)\b/.exec(part)?.[1]; if (w) inUsage.get(current).add(w); }
}
inUsage.delete('version');

for (const cmd of dispatched.keys()) check(`\`${cmd}\` is dispatched and in USAGE`, inUsage.has(cmd));
for (const cmd of inUsage.keys()) check(`\`${cmd}\` is in USAGE and dispatched`, dispatched.has(cmd));

const commands = new Map();
for (const [c, subs] of dispatched) commands.set(c, new Set(subs));
for (const a of ALIASES) commands.set(a, new Set());
for (const [c, subs] of dispatched) {
  if (!subs.size) continue; // a command without subcommands: USAGE's first words are arguments
  for (const s of inUsage.get(c) ?? []) subs.add(s), commands.get(c).add(s);
}
for (const [c, subs] of dispatched) {
  for (const s of subs) check(`\`${c} ${s}\` is in USAGE`, inUsage.get(c)?.has(s), `USAGE for ${c}: ${[...(inUsage.get(c) ?? [])].join(', ')}`);
}

// ── what the docs name ──────────────────────────────────────────────────────
// Markdown: only code (inline spans and fenced blocks), so prose about "Tracegate"
// is not read as a command. JavaScript: the whole file (messages and comments).
const codeOf = (text) => {
  const out = [];
  for (const m of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) out.push(m[1]);
  const prose = text.replace(/```[^\n]*\n[\s\S]*?```/g, '');
  for (const m of prose.matchAll(/`([^`\n]+)`/g)) out.push(m[1]);
  return out.join('\n');
};
const SKIP = new Set(['CHANGELOG.md']); // history, not a description of today's CLI
const docFiles = ['README.md', ...walk('docs', ['.md']), ...walk('skills', ['.md']), ...walk('agents', ['.md'])].filter((f) => !SKIP.has(path.basename(f)));
const jsFiles = [...walk('hooks', ['.mjs']), ...walk('src', ['.mjs'])];
const TAIL = String.raw`tracegate[ \t]+([a-z][a-z-]*)(?:[ \t]([a-z][a-z-]*)\b(?![-.(:]))?`;
const MD_REF = new RegExp(String.raw`(?:^|[\s\x60("'])(?:npx\s+)?` + TAIL, 'g');
// In code, only a command quoted as one (`tracegate …` or npx tracegate …), not prose in a comment.
const JS_REF = new RegExp(String.raw`(?:\x60|npx\s+)` + TAIL, 'g');

let refs = 0;
const bad = [];
for (const f of [...docFiles, ...jsFiles]) {
  const text = f.endsWith('.md') ? codeOf(read(f)) : read(f);
  for (const m of text.matchAll(f.endsWith('.md') ? MD_REF : JS_REF)) {
    const [, cmd, sub] = m;
    refs++;
    if (!commands.has(cmd)) { bad.push(`${f}: tracegate ${cmd}`); continue; }
    const subs = commands.get(cmd);
    if (sub && subs.size && !subs.has(sub)) bad.push(`${f}: tracegate ${cmd} ${sub}`);
  }
}
check('the docs name commands at all', refs > 50, `${refs}`);
check('every `tracegate <command> [<subcommand>]` in the docs, skills, agents, hooks and src is one the CLI has', !bad.length, bad.join('; '));

// ── every command is documented ─────────────────────────────────────────────
const userDocs = codeOf(read('README.md')) + '\n' + codeOf(read('docs/guide.md'));
const undocumented = [...dispatched.keys()].filter((c) => !new RegExp(`tracegate\\s+${c}(?![\\w-])`).test(userDocs));
check('every dispatched command appears as `tracegate <command>` in the README or the guide', !undocumented.length, undocumented.join(', '));

console.log(fail ? `\n== docs tests: ${fail} FAILED, ${pass} passed ==` : `\n== docs tests: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
