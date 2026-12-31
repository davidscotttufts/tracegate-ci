// What a deploy device remembers between runs, in its own stateDir (never the role store,
// which other machines can write):
//
//   policy-seen.json     { "<project>": "<the newest signed policy `at` this device accepted>" }
//                        an older signed entry put back in the store is a rollback: refused (off)
//   used-approvals.json  [ sha256 of each approval signature a deploy here used ]
//                        `usedAt` in the store is outside the signature: deleting it must not revive one
//   last-deployed.json   { "<project>": { sha, at } } the last successful deploy here, so repeated
//                        requests for an unchanged tip do not redeploy it
//   listen-seen.json     [ bus event names already read ]
import fs from 'node:fs';
import path from 'node:path';
import { modeOf } from './policy.mjs';
import { sigHash } from './sign.mjs';

const MAX_LIST = 5000;

function read(dir, name, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return fallback; }
}
function write(dir, name, value) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The project's mode as this device sees it, with the rollback guard. `record` keeps the
 * newest accepted `at` (only `deploy run` records; doctor and show only read). */
export function deviceMode(cfg, project, policy, { record = false } = {}) {
  const seen = read(cfg.stateDir, 'policy-seen.json', {});
  const m = modeOf(policy, project, cfg.trust);
  const known = seen[project] ? Date.parse(seen[project]) : null;
  if (m.from !== 'signed') {
    // A signed entry this device accepted before, now gone or invalid: off, and say why.
    if (known !== null) return { ...m, mode: 'off', why: `${m.why}; this device last accepted a policy for ${project} signed at ${seen[project]}` };
    return m;
  }
  const at = Date.parse(m.entry.updatedAt);
  if (!Number.isFinite(at)) return { mode: 'off', from: 'invalid', why: `the policy entry for ${project} has no valid time: off` };
  if (known !== null && at < known) return { mode: 'off', from: 'rollback', why: `the policy entry for ${project} (signed ${m.entry.updatedAt}) is older than one this device already accepted (${seen[project]}): a rollback, so off` };
  if (record && (known === null || at > known)) write(cfg.stateDir, 'policy-seen.json', { ...seen, [project]: m.entry.updatedAt });
  return m;
}

export function usedApprovals(cfg) { return new Set(read(cfg.stateDir, 'used-approvals.json', [])); }
export function rememberUsedApproval(cfg, signature) {
  const list = read(cfg.stateDir, 'used-approvals.json', []);
  const h = sigHash(signature);
  if (!list.includes(h)) write(cfg.stateDir, 'used-approvals.json', [...list, h].slice(-MAX_LIST));
}

export function lastDeployed(cfg, project) { return read(cfg.stateDir, 'last-deployed.json', {})[project] ?? null; }
export function rememberDeployed(cfg, project, sha) {
  const all = read(cfg.stateDir, 'last-deployed.json', {});
  write(cfg.stateDir, 'last-deployed.json', { ...all, [project]: { sha, at: new Date().toISOString() } });
}

/** The bus events this listener has read: every name at or below `floor`, plus `names`.
 * Event names start with their time, so the floor rises as old names are dropped, and an
 * old request never reads as new again. */
export function seenEvents(cfg) {
  const raw = read(cfg.stateDir, 'listen-seen.json', null) ?? { first: true };
  let floor = typeof raw.floor === 'string' ? raw.floor : '';
  const names = new Set(Array.isArray(raw.names) ? raw.names : []);
  return {
    first: raw.first === true, // no state yet: this listener has never run here
    has: (n) => (floor !== '' && n <= floor) || names.has(n),
    add: (n) => { names.add(n); },
    save() {
      const list = [...names].sort();
      if (list.length > MAX_LIST) { const cut = list.length - MAX_LIST; floor = list[cut - 1] > floor ? list[cut - 1] : floor; for (const n of list.slice(0, cut)) names.delete(n); }
      write(cfg.stateDir, 'listen-seen.json', { floor, names: [...names].sort() });
    },
  };
}
