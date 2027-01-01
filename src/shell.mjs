// The POSIX shell and process-group handling the deploy commands use, on every platform.
//
// macOS and Linux: `/bin/sh`, with the command in its own process group (detached), stopped
// with signals to the whole group (process.kill(-pid)).
// Windows: there is no /bin/sh for Node (ENOENT), and no process groups. The shell is Git
// Bash's `sh` (TRACEGATE_SHELL, else `sh` on PATH, which Git for Windows provides), and a
// stop is `taskkill /T` (the process tree), forced (`/F`) for the hard stop.
import { spawnSync } from 'node:child_process';

export const isWindows = (platform = process.platform) => platform === 'win32';

/** The shell to run `sh -c` commands with. */
export const shellBin = (env = process.env, platform = process.platform) =>
  env.TRACEGATE_SHELL || (isWindows(platform) ? 'sh' : '/bin/sh');

/** Spawn options for a command that owns its process group (or, on Windows, its tree). */
export const groupSpawnOptions = (platform = process.platform) =>
  (isWindows(platform) ? { windowsHide: true } : { detached: true });

/** Send a stop to the command's group (POSIX) or tree (Windows). `hard` is SIGKILL / taskkill /F. */
export function stopTree(pid, { hard = false, platform = process.platform, run = spawnSync } = {}) {
  if (!pid) return;
  if (isWindows(platform)) {
    try { run('taskkill', ['/PID', String(pid), '/T', ...(hard ? ['/F'] : [])], { stdio: 'ignore', windowsHide: true, timeout: 15_000 }); } catch { /* gone */ }
    return;
  }
  try { process.kill(-pid, hard ? 'SIGKILL' : 'SIGTERM'); } catch { /* gone */ }
}

/** Is anything of the command's group (POSIX) or its root process (Windows) still alive? */
export function treeAlive(pid, { platform = process.platform } = {}) {
  if (!pid) return false;
  try { process.kill(isWindows(platform) ? pid : -pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
