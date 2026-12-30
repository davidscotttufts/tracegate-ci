// Footprint keys: a stable name for every function in a TypeScript file.
//
// A test's footprint names the functions it EXECUTED by key, and a change is
// mapped to the keys whose text it touched. The keys:
//   - a function is keyed by its chain of named ancestors (`Service/start`);
//     an anonymous callback by its callee and first string argument
//     (`router.get(/x)`), so one route handler is one key and editing it does
//     not invalidate every test that ran the code which registered it;
//   - type-only imports, interfaces and type aliases are `<import>`: erased by
//     the transform, never an input;
//   - a value import or re-export is `<import:SPEC>`, always an input: it can
//     pull a module graph into load, reorder vi.mock resolution, or rebind a
//     name an executed function uses without touching that function's text;
//   - a top-level `const X = <literal|object|array|arrow|new Set(...)>` is
//     `<const:X>`: an input only for tests whose code names X;
//   - any other top-level statement is `<top>`: an input to every test that
//     loaded the file.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { TOOL_DIR, ctx } from './config.mjs';

// TypeScript is loaded LAZILY: only parsing needs it, so `status`, `mode`,
// `triage` and `sync` work in a checkout with no install at all. The target
// repository's own TypeScript is preferred (a lane's, then the root's), then
// this package's.
//
// Only TypeScript 5 and 6 carry the JS compiler API (`createSourceFile`).
// TypeScript 7 is the native compiler, and its package exports no parser, so
// a repository on 7 installs 6 beside it under TS_ALIAS for Tracegate alone;
// the alias wins over `typescript` wherever both resolve.
export const TS_ALIAS = 'tracegate-typescript';
export const TS_FIX = `npm i -D ${TS_ALIAS}@npm:typescript@6`;
const usable = (m) => typeof m?.createSourceFile === 'function';
/** The TypeScript the predictor would parse with from `base`: {ts, name, version} or {why}. */
export function findTypescript(base) {
  const req = createRequire(path.join(base, 'package.json'));
  let unusable = null;
  for (const name of [TS_ALIAS, 'typescript']) {
    let m;
    try { m = req(name); } catch { continue; }
    const version = m?.version ?? (m?.default?.version) ?? '?';
    if (usable(m)) return { ts: m, name, version };
    unusable ??= `${name} ${version} has no JS parser API (TypeScript 7 is the native compiler; Tracegate parses with 5 or 6): ${TS_FIX}`;
  }
  return { why: unusable ?? `no TypeScript install found (install \`typescript\` 5 or 6, or ${TS_FIX})` };
}
let _ts = null;
const tsLib = () => {
  if (_ts) return _ts;
  let bases = [];
  try { const c = ctx(); bases = [...Object.values(c.lanes).map((l) => path.join(c.root, l.dir)), c.root]; } catch { /* no repo */ }
  let first = null;
  for (const base of [...bases, TOOL_DIR]) {
    const f = findTypescript(base);
    if (f.ts) return (_ts = f.ts);
    if (!first || f.why.includes('parser API')) first = f.why; // an unusable install says more than a missing one
  }
  let root = null;
  try { root = ctx().root; } catch { /* no repo */ }
  throw new Error(`tracegate: ${first}${worktreeDepsHint(root)}`);
};

/**
 * A linked git worktree has no node_modules of its own, so "no TypeScript install found" there
 * usually means "this worktree was never installed". Say so, and name the checkout that has them.
 * Returns '' when that is not the case. `git` is injectable for tests.
 */
export function worktreeDepsHint(root, { git = (a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } = {}) {
  if (!root || fs.existsSync(path.join(root, 'node_modules'))) return '';
  let common, own;
  try { common = path.resolve(root, git(['rev-parse', '--git-common-dir'])); own = path.resolve(root, git(['rev-parse', '--git-dir'])); } catch { return ''; }
  if (common === own) return '\n  this checkout has no node_modules: run your install (npm ci, pnpm install) first';
  const main = path.dirname(common);
  const has = fs.existsSync(path.join(main, 'node_modules'));
  return `\n  ${root} is a git worktree with no node_modules${has ? ` (the main checkout ${main} has them)` : ''}: run your install (npm ci, pnpm install) in the worktree first`;
}
export const ts = new Proxy({}, { get: (_t, k) => tsLib()[k] });

function nameOf(n, sf) {
  if (n.name && ts.isIdentifier(n.name)) return n.name.text;
  if (n.name) return n.name.getText(sf);
  if (ts.isConstructorDeclaration(n)) return 'constructor';
  const p = n.parent;
  if (p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p))) return p.name.getText(sf);
  if (p && ts.isCallExpression(p)) {
    const callee = p.expression.getText(sf).replace(/\s+/g, '').slice(-40);
    const lit = p.arguments.find((a) => ts.isStringLiteralLike(a));
    return `${callee}(${lit ? lit.text : '?'})`;
  }
  return '?';
}
const isFn = (n) => ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) ||
  ts.isFunctionExpression(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n);
let _pure = null;
const pureKinds = () => _pure ??= new Set([ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NumericLiteral, ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.ArrayLiteralExpression, ts.SyntaxKind.AsExpression, ts.SyntaxKind.SatisfiesExpression,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral, ts.SyntaxKind.TemplateExpression, ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.BinaryExpression, ts.SyntaxKind.PrefixUnaryExpression,
  ts.SyntaxKind.ArrowFunction, ts.SyntaxKind.FunctionExpression]);

// A built-in collection made from plain data (`new Set([...])`, `new Map()`) has
// no side effect when the module loads; a test can only see it through code that
// names it. So it follows the constant rule, not the top-level one. Treated as
// `<top>`, one edit to a module-level lookup set invalidated most of a large
// lane in practice, and so did adding an empty `new Map()` cache. Only the GLOBAL
// constructor counts: a file that binds its own `Set`/`Map` keeps `<top>`.
const PURE_CTORS = new Set(['Set', 'Map', 'WeakSet', 'WeakMap']);
function isPureInit(init, sf) {
  if (pureKinds().has(init.kind)) return true;
  if (!ts.isNewExpression(init) || !ts.isIdentifier(init.expression) || !PURE_CTORS.has(init.expression.text)) return false;
  const args = init.arguments ?? [];
  if (args.length > 1 || (args.length === 1 && !pureKinds().has(args[0].kind))) return false;
  return !localBindings(sf).has(init.expression.text);
}
const _bindings = new WeakMap();
function localBindings(sf) {
  let b = _bindings.get(sf);
  if (b) return b;
  b = new Set();
  const visit = (n) => {
    if ((ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isParameter(n) ||
      ts.isImportSpecifier(n) || ts.isImportClause(n) || ts.isNamespaceImport(n) || ts.isImportEqualsDeclaration(n)) &&
      n.name && ts.isIdentifier(n.name)) b.add(n.name.text);
    n.forEachChild(visit);
  };
  visit(sf);
  _bindings.set(sf, b);
  return b;
}

// What each character of a file is, for deciding whether an edit can matter.
// A changed line is non-code only when the PARSER says so: a line that starts
// with `*` or `//`, or is blank, is part of the program when it sits inside a
// template literal (a SQL or prompt template, generated code) or continues an
// expression (`n\n  * 2`). A guess from the line's text alone classed those as
// <blank>, so a real change reused a stale green verdict.
//   SPACE   - layout whitespace (space, tab, CR, LF) outside any literal
//   COMMENT - inside a // or /* */ comment
//   CODE    - any other character outside a literal
//   LITERAL - inside a string, template, regex or JSX text token; whitespace
//             there is data, so it is never SPACE
// The literal ranges come from the AST; comments are then found by a scan that
// steps over those ranges, so a `//` or `/*` inside a string is never a comment.
// When the file does not parse cleanly, the AST cannot be trusted to have found
// every literal, so every character is LITERAL: nothing is <blank> but a line
// whose characters no function or statement owns.
const SPACE = 0, COMMENT = 1, CODE = 2, LITERAL = 3;
let _litKinds = null;
const literalKinds = () => _litKinds ??= new Set([ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead, ts.SyntaxKind.TemplateMiddle, ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.RegularExpressionLiteral, ts.SyntaxKind.JsxText]);
function charClasses(src, sf) {
  const n = src.length;
  const cls = new Uint8Array(n);
  if (!Array.isArray(sf.parseDiagnostics) || sf.parseDiagnostics.length) return cls.fill(LITERAL);
  const lits = [];
  const stack = [sf];
  while (stack.length) {
    const node = stack.pop();
    if (literalKinds().has(node.kind)) {
      // JsxText has no trivia of its own, and getStart() skips its leading whitespace.
      lits.push([node.kind === ts.SyntaxKind.JsxText ? node.pos : node.getStart(sf), node.getEnd()]);
      continue;
    }
    node.forEachChild((k) => { stack.push(k); });
  }
  lits.sort((x, y) => x[0] - y[0]);
  let li = 0;
  for (let i = 0; i < n;) {
    while (li < lits.length && lits[li][1] <= i) li++;
    if (li < lits.length && lits[li][0] <= i) { const e = lits[li][1]; cls.fill(LITERAL, i, e); i = e; continue; }
    const ch = src.charCodeAt(i), next = src.charCodeAt(i + 1);
    if (ch === 47 && (next === 47 || next === 42)) { // `//` or `/*`
      let e;
      if (next === 47) { e = src.indexOf('\n', i); if (e < 0) e = n; }
      else { e = src.indexOf('*/', i + 2); e = e < 0 ? n : e + 2; }
      // A comment never runs into a literal; stop at the next one regardless.
      if (li < lits.length && lits[li][0] < e) e = lits[li][0];
      cls.fill(COMMENT, i, e); i = e; continue;
    }
    cls[i] = ch === 32 || ch === 9 || ch === 10 || ch === 13 ? SPACE : CODE;
    i++;
  }
  return cls;
}

const _model = new Map();
/** Parse once per (file, content): spans of functions, const names, line classes. */
export function model(src, file) {
  const ck = file + '\0' + crypto.createHash('sha1').update(src).digest('hex');
  const hit = _model.get(ck);
  if (hit) return hit;
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, /\.tsx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const line = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  // Every character gets ONE owner: the innermost function containing it, or the
  // class of the top-level statement it belongs to. A changed line then names
  // EVERY owner it touches. Attributing a line to its innermost function alone
  // is unsound: in `items.map((x) => x + 1)` the edit may be to `items`, which
  // belongs to the enclosing function, not to the callback (self-test witness).
  const names = ['<blank>']; const id = (k) => { let i = names.indexOf(k); if (i < 0) { i = names.length; names.push(k); } return i; };
  const owner = new Int32Array(src.length); // 0 = <blank>
  const consts = new Map();
  for (const st of sf.statements) {
    const erased = (ts.isImportDeclaration(st) && st.importClause) || (ts.isExportDeclaration(st) && st.moduleSpecifier) ||
      ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st);
    let cls = '<top>';
    if (erased) {
      const typeOnly = !st.moduleSpecifier || (ts.isImportDeclaration(st) ? st.importClause.isTypeOnly : st.isTypeOnly);
      cls = typeOnly ? '<import>' : `<import:${st.moduleSpecifier.text}>`;
    }
    else if (ts.isVariableStatement(st)) {
      const d = st.declarationList.declarations;
      if (d.length === 1 && ts.isIdentifier(d[0].name) && d[0].initializer && isPureInit(d[0].initializer, sf)) {
        consts.set(d[0].name.text, d[0].initializer.getText(sf));
        cls = `<const:${d[0].name.text}>`;
      }
    }
    owner.fill(id(cls), st.getStart(sf), st.getEnd());
  }
  const spans = [];
  // Iterative pre-order walk (outer before inner, so inner functions overwrite):
  // some generated files nest deeply enough to overflow a recursive walk.
  const stack = [[sf, []]];
  while (stack.length) {
    const [n, chain] = stack.pop();
    let c = chain;
    if (isFn(n)) {
      c = [...chain, nameOf(n, sf)];
      const key = c.join('/');
      spans.push({ s: line(n.getStart(sf)), e: line(n.getEnd()), key });
      owner.fill(id(key), n.getStart(sf), n.getEnd());
    }
    const kids = []; n.forEachChild((k) => { kids.push(k); });
    for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], c]);
  }
  const lines = src.split('\n');
  const lineStart = [0]; for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) lineStart.push(i + 1);
  const cls = charClasses(src, sf);
  /** Owners of line l, optionally only of its columns [c0, c1). */
  const keysAt = (l, c0 = 0, c1 = Infinity) => {
    const ls = lineStart[l - 1]; if (ls === undefined) return ['<blank>'];
    const le = l < lineStart.length ? lineStart[l] : src.length;
    const a = Math.min(le, ls + c0), b = Math.min(le, ls + c1);
    // A line that holds nothing but comments and layout whitespace is <blank>. A
    // comment on a line that also holds code counts as code, as it always has.
    let code = false;
    for (let i = ls; i < le && !code; i++) code = cls[i] === CODE || cls[i] === LITERAL;
    if (!code) return ['<blank>'];
    const out = new Set();
    for (let i = a; i < b; i++) if (cls[i] !== SPACE) out.add(names[owner[i]]);
    return out.size ? [...out] : ['<blank>'];
  };
  /** Functions whose declaration STARTS on line l (what a V8 start offset maps to). */
  const fnsStartingAt = (l) => {
    const at = spans.filter((sp) => sp.s === l).map((sp) => sp.key);
    if (at.length) return at;
    let best = null;
    for (const sp of spans) if (l >= sp.s && l <= sp.e && (!best || (sp.s >= best.s && sp.e <= best.e))) best = sp;
    return best ? [best.key] : [];
  };
  const spanOf = (key) => spans.find((sp) => sp.key === key);
  const jsonImports = [...src.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+\.json)['"]/g)].map((m) => m[1]);
  const m = { keysAt, fnsStartingAt, spanOf, consts, lines, jsonImports };
  _model.set(ck, m);
  return m;
}
