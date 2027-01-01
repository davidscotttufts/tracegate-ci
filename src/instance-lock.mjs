// One process per machine for a long-running listener: a lock file holding the owner's pid.
// A lock whose pid no longer runs is stale (a crash, a reboot) and is taken over. Only the
// owner removes it. Nothing here is shared between machines: the file lives in a state dir.
import fs from 'node:fs';
import path from 'node:path';

const running = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** { ok: true, release() } when this process now holds `file`, else { ok: false, holder }. */
export function instanceLock(file, { pid = process.pid, alive = running, now = () => new Date() } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid, startedAt: now().toISOString() }), { flag: 'wx' });
      return { ok: true, release: () => { try { if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === pid) fs.rmSync(file, { force: true }); } catch { /* gone */ } } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let holder = null; try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* unreadable: stale */ }
      if (holder && Number.isInteger(holder.pid) && holder.pid !== pid && alive(holder.pid)) return { ok: false, holder };
      fs.rmSync(file, { force: true }); // stale: its process is gone
    }
  }
  return { ok: false, holder: null };
}
