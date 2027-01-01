// How to start the gcloud CLI. On macOS and Linux: the plain command. On Windows gcloud is
// `gcloud.cmd`, which Node cannot start by the bare name (it does not search PATHEXT: ENOENT)
// and refuses to start directly (EINVAL, CVE-2024-27980). It has to go through cmd.exe, with
// every argument quoted for it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { win32 } from 'node:path';
import { bucketOf, describeIdentity, identityFlags, identityFor, withIdentity } from './accounts.mjs';

const envGet = (env, name) => env[Object.keys(env).find((k) => k.toUpperCase() === name) ?? name];

/** The file Windows would run for `cmd` (PATH × PATHEXT), or null. */
function findOnWindows(cmd, env, exists) {
  const exts = (envGet(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const names = win32.extname(cmd) ? [cmd] : exts.map((e) => cmd + e.toLowerCase());
  const dirs = /[\\/]/.test(cmd) ? [''] : (envGet(env, 'PATH') || '').split(';').filter(Boolean).map((d) => d.replace(/^"|"$/g, ''));
  for (const d of dirs) for (const n of names) { const p = d ? win32.join(d, n) : n; if (exists(p)) return p; }
  return null;
}

const carets = (s) => s.replace(/([()\][%!^"`<>&|;, *?])/g, '^$1');
/** One argument, quoted for the program (backslash rules) and then for cmd.exe (carets). A `.cmd`
 *  passes its arguments on through cmd.exe, but gcloud.cmd's `%*` keeps them inside the quotes. */
const quote = (a) => carets(`"${String(a).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`);

/** [file, args, extra options] for spawnSync. A command that is not found comes back unchanged,
 *  so the caller still gets its ENOENT. */
export function gcloudCommand(bin, args, { platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  if (platform !== 'win32') return [bin, args, {}];
  const file = findOnWindows(bin, env, exists);
  if (!file) return [bin, args, { windowsHide: true }];
  if (!/\.(cmd|bat)$/i.test(file)) return [file, args, { windowsHide: true }];
  // A line break ends the cmd.exe command: whatever follows would be dropped.
  if (args.some((a) => /[\r\n]/.test(String(a)))) throw new Error('an argument for gcloud holds a line break, which cmd.exe cannot pass');
  return [envGet(env, 'COMSPEC') || 'cmd.exe', ['/d', '/s', '/c', `"${[carets(file), ...args.map(quote)].join(' ')}"`],
    { windowsHide: true, windowsVerbatimArguments: true }];
}

/** spawnSync for gcloud, or for the binary TRACEGATE_GCLOUD names. A call on a gs:// URL runs as
 *  the account accounts.json names for that bucket (src/accounts.mjs). A malformed accounts.json
 *  throws here, so the caller reports it instead of running as the wrong identity. */
export function gcloudSync(args, options, bin = process.env.TRACEGATE_GCLOUD || 'gcloud') {
  const [file, argv, extra] = gcloudCommand(bin, withIdentity(args));
  return spawnSync(file, argv, { ...options, ...extra });
}

/** Can this device get a token as the identity a gs:// URL resolves to? Runs
 *  `gcloud auth print-access-token` with that identity's flags: it fails, without prompting, on
 *  an expired sign-in ("cannot prompt during non-interactive execution"), a missing stored key or
 *  a refused impersonation, which is exactly what made the bus go quiet. The token is discarded.
 *  { ok, id, line } where line says which bucket runs as whom, and why it failed. */
export function checkIdentity(url, { timeout = 30_000, bin = process.env.TRACEGATE_GCLOUD || 'gcloud' } = {}) {
  let id;
  try { id = identityFor(url); } catch (e) { return { ok: false, id: { bucket: bucketOf(url) }, line: e.message }; }
  let active = null;
  if (!id.account && !id.impersonate) {
    const a = gcloudSync(['config', 'get-value', 'account'], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }, bin);
    active = a.status === 0 ? a.stdout.trim() || null : null;
  }
  const what = describeIdentity(id, active);
  const r = gcloudSync(['auth', 'print-access-token', ...identityFlags(id)], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }, bin);
  if (r.error) return { ok: false, id, line: `${what}: ${r.error.code === 'ENOENT' ? `${bin} not found` : r.error.code === 'ETIMEDOUT' ? 'timed out' : r.error.message}` };
  if (r.status === 0 && r.stdout.trim()) return { ok: true, id, line: what };
  const err = (r.stderr || '').trim().split('\n').filter(Boolean);
  const why = err.find((l) => /reauth|cannot prompt|not found|credential|permission|denied|ERROR/i.test(l)) ?? err.at(-1) ?? `exit ${r.status}`;
  const fix = id.impersonate ? 'the active account needs roles/iam.serviceAccountTokenCreator on it'
    : id.account ? `\`gcloud auth login ${id.account}\`, or activate its key (\`gcloud auth activate-service-account --key-file …\`)`
      : 'name an account for this bucket in accounts.json, or `gcloud auth login`';
  return { ok: false, id, line: `${what}: no token (${why.slice(0, 160)}); ${fix}` };
}
