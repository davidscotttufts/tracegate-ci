// How to start the gcloud CLI. On macOS and Linux: the plain command. On Windows gcloud is
// `gcloud.cmd`, which Node cannot start by the bare name (it does not search PATHEXT: ENOENT)
// and refuses to start directly (EINVAL, CVE-2024-27980). It has to go through cmd.exe, with
// every argument quoted for it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { win32 } from 'node:path';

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

/** spawnSync for gcloud, or for the binary TRACEGATE_GCLOUD names. */
export function gcloudSync(args, options, bin = process.env.TRACEGATE_GCLOUD || 'gcloud') {
  const [file, argv, extra] = gcloudCommand(bin, args);
  return spawnSync(file, argv, { ...options, ...extra });
}
