// What a deploy device remembers between runs, in its own stateDir (never the role store,
// which other machines can write):
//
//   policy-seen.json     { "<project>": "<the newest signed policy `at` this device accepted>" }
//                        an older signed entry put back in the store is a rollback: refused (off)
//   used-approvals.json  [ sha256 of each approval signature a deploy here used ]
//                        `usedAt` in the store is outside the signature: deleting it must not revive one
//   last-deployed.json   { "<project>": { sha, at } } the last successful deploy here, so repeated
//                        requests for an unchanged tip do not redeploy it
//   last-failed.json     { "<project>": { sha, at, code } } a tip whose deploy command failed
//                        here: bus requests for it are answered "failed-before" until a person
//                        runs `deploy run` by hand or a newer tip arrives
//   listen-seen.json     { floor, names } bus event names already read
//
// A missing file is empty. Any other problem (unreadable, not JSON, the wrong shape) throws a
// StateError: a damaged memory must never read as "nothing used, nothing seen, nothing failed".
import fs from 'node:fs';
import path from 'node:path';
import { modeOf } from './policy.mjs';
import { effectiveTrust } from './github-signers.mjs';
import { sigHash } from './sign.mjs';

const MAX_LIST = 5000;
export const STATE_EXIT = 13;
export const STATE_FILES = ['policy-seen.json', 'used-approvals.json', 'last-deployed.json', 'last-failed.json', 'listen-seen.json', 'pool-joined.json'];

export class StateError extends Error {
  constructor(message) { super(message); this.name = 'StateError'; this.exitCode = STATE_EXIT; }
}

const SHAPE = { 'used-approvals.json': 'array' };
function read(dir, name, fallback) {
  const file = path.join(dir, name);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new StateError(`${file}: ${e.code || e.message}. The deploy device's memory is unreadable: fix or remove it by hand`);
  }
  let v;
  try { v = JSON.parse(text); } catch (e) { throw new StateError(`${file}: damaged (${e.message}). Fix or remove it by hand; nothing deploys until then`); }
  const want = SHAPE[name] ?? 'object';
  const ok = want === 'array' ? Array.isArray(v) : (v !== null && typeof v === 'object' && !Array.isArray(v));
  if (!ok) throw new StateError(`${file}: damaged (not a JSON ${want}). Fix or remove it by hand; nothing deploys until then`);
  return v;
}

/** Null when every state file is missing or sound; else the first problem (a StateError). */
export function stateProblem(cfg) {
  for (const f of STATE_FILES) { try { read(cfg.stateDir, f, null); } catch (e) { return e; } }
  return null;
}
function write(dir, name, value) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The project's mode as this device sees it, with the rollback guard. `record` keeps the
 * newest accepted `at` (`deploy run`, and `deploy listen` on every poll, so an "off" is
 * remembered even when no deploy ran after it; doctor and show only read). */
export function deviceMode(cfg, project, policy, { record = false } = {}) {
  const seen = read(cfg.stateDir, 'policy-seen.json', {});
  const m = modeOf(policy, project, effectiveTrust(cfg));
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
  forgetFailed(cfg, project);
}

export function lastFailed(cfg, project) { return read(cfg.stateDir, 'last-failed.json', {})[project] ?? null; }
export function rememberFailed(cfg, project, sha, code) {
  const all = read(cfg.stateDir, 'last-failed.json', {});
  write(cfg.stateDir, 'last-failed.json', { ...all, [project]: { sha, code, at: new Date().toISOString() } });
}
/** A deploy that stayed refused under load (field note 8): kept apart from failed tips, so it
 * is not in the failure rate and never triggers the failed-tip rule. */
export function lastLoad(cfg, project) { return read(cfg.stateDir, 'last-load.json', {})[project] ?? null; }
export function rememberLoad(cfg, project, sha, code, attempts) {
  const all = read(cfg.stateDir, 'last-load.json', {});
  write(cfg.stateDir, 'last-load.json', { ...all, [project]: { sha, code, attempts, at: new Date().toISOString() } });
}
export function forgetFailed(cfg, project) {
  const all = read(cfg.stateDir, 'last-failed.json', {});
  if (!(project in all)) return;
  delete all[project];
  write(cfg.stateDir, 'last-failed.json', all);
}

/** The bus events this listener has read: every name at or below `floor`, plus `names`.
 * Event names start with their time, so the floor rises as old names are dropped, and an
 * old request never reads as new again. */
export function seenEvents(cfg) {
  const raw = read(cfg.stateDir, 'listen-seen.json', null) ?? { first: true };
  let first = raw.first === true;
  let floor = typeof raw.floor === 'string' ? raw.floor : '';
  const names = new Set(Array.isArray(raw.names) ? raw.names : []);
  return {
    get first() { return first; }, // no state yet: this listener has never listed the bus here
    has: (n) => (floor !== '' && n <= floor) || names.has(n),
    add: (n) => { names.add(n); },
    delete: (n) => { names.delete(n); },
    // Requests already answered retry-later in this process (so a retry is not re-announced).
    retryNoted: new Set(),
    save() {
      const list = [...names].sort();
      if (list.length > MAX_LIST) { const cut = list.length - MAX_LIST; floor = list[cut - 1] > floor ? list[cut - 1] : floor; for (const n of list.slice(0, cut)) names.delete(n); }
      first = false;
      write(cfg.stateDir, 'listen-seen.json', { floor, names: [...names].sort() });
    },
  };
}

/** This device joined the pool with `tracegate pool join` (role/pool.mjs): from then on it
 * deploys only under an admission signed by one of its approvers. Set once, never cleared
 * by tracegate: removing it is a person's choice made by hand. */
export function poolJoined(cfg) { return read(cfg.stateDir, 'pool-joined.json', null); }
export function rememberPoolJoined(cfg, host, joinedAt) {
  write(cfg.stateDir, 'pool-joined.json', { host, joinedAt, at: new Date().toISOString() });
}
