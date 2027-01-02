// Signers from GitHub: a device trusts a person by their GitHub login instead of a key file.
//
//   "deployers": { "approvalSigners": ["github:octo-dev"], "allowSoftwareKeys": true }
//
// Each signer list (allowedSigners, policySigners, approvalSigners) is an absolute path to an
// ssh allowed_signers file, as before, or a LIST whose entries are "github:<login>" or absolute
// paths. A login's keys are its GitHub SSH SIGNING keys (GET /users/<login>/ssh_signing_keys,
// public: GitHub shows a key there only after its owner added it, signed in), through `gh api`
// when gh is signed in, else an unauthenticated request. Every call has a timeout.
//
// TRUST ON FIRST USE, THEN A PERSON PINS. The keys seen the first time are pinned in the device's
// stateDir (github-signers.json). After that:
//   - a key GitHub stops listing is untrusted at once, and stays so: revocation wins;
//   - a key that appears after pinning is NOT trusted until a person runs
//     `tracegate deploy signers pin <login>` (an agent cannot: the Claude Code hook blocks it),
//     because a new key on an account is exactly what a stolen GitHub session would add;
//   - GitHub unreachable: the pinned keys, never more, and the doctor says so.
// The keys become allowed_signers lines with the principal "<login>@github", so a decision's
// `by` names the person. The sk-/software-key rule (allowSoftwareKeys) applies as for a file.
//
// TRACEGATE_GITHUB_KEYS_DIR (tests): read <dir>/<login>.json (the API's answer) instead of GitHub;
// <dir>/<login>.404 is "no such user"; neither file is "GitHub unreachable".
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KEY_TYPES } from './sign.mjs';

export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
export const KINDS = Object.freeze(['allowedSigners', 'policySigners', 'approvalSigners']);
const PIN_FILE = 'github-signers.json';
export const REFRESH_MS = 10 * 60_000; // at most one GitHub read per login per 10 min, unless fresh
const TIMEOUT_MS = 15_000;

/** "github:<login>" → the login, or null. */
export const githubLogin = (entry) => {
  const m = /^github:(.+)$/.exec(String(entry ?? ''));
  return m && LOGIN.test(m[1]) ? m[1] : null;
};

/** Every login named in any of the device's signer lists. */
export function githubLogins(trust) {
  const out = new Set();
  for (const k of KINDS) if (Array.isArray(trust?.[k])) for (const e of trust[k]) { const l = githubLogin(e); if (l) out.add(l.toLowerCase()); }
  return [...out].sort();
}

/** One key from the API (`"<type> <base64>[ comment]"`) → { type, key, fingerprint } or null. */
export function parseKey(text) {
  const [type, blob] = String(text ?? '').trim().split(/\s+/);
  if (!KEY_TYPES.has(type) || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob ?? '')) return null;
  const fingerprint = `SHA256:${crypto.createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`;
  return { type, key: blob, fingerprint };
}

/** GitHub's signing keys for a login: { ok: true, keys } | { ok: false, gone: true } (no such
 *  user) | { ok: false, why } (unreachable or an error). Synchronous: every caller is. */
export function fetchSigningKeys(login, env = process.env) {
  if (!LOGIN.test(login)) return { ok: false, why: `${login}: not a GitHub login` };
  const shape = (json) => {
    if (!Array.isArray(json)) return { ok: false, why: 'GitHub answered something that is not a key list' };
    return { ok: true, keys: json.map((k) => parseKey(k?.key)).filter(Boolean) };
  };
  if (env.TRACEGATE_GITHUB_KEYS_DIR) {
    const d = env.TRACEGATE_GITHUB_KEYS_DIR;
    if (fs.existsSync(path.join(d, `${login}.404`))) return { ok: false, gone: true };
    try { return shape(JSON.parse(fs.readFileSync(path.join(d, `${login}.json`), 'utf8'))); } catch { return { ok: false, why: 'GitHub unreachable' }; }
  }
  const gh = spawnSync(env.TRACEGATE_GH || 'gh', ['api', `users/${login}/ssh_signing_keys`], { encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true });
  if (!gh.error && gh.status === 0) { try { return shape(JSON.parse(gh.stdout)); } catch { /* fall through to a plain request */ } }
  if (!gh.error && /HTTP 404|Not Found/.test(gh.stderr ?? '')) return { ok: false, gone: true };
  // No gh, or not signed in: one unauthenticated request, in a child so this stays synchronous.
  const script = `fetch('https://api.github.com/users/${login}/ssh_signing_keys',{headers:{accept:'application/vnd.github+json','user-agent':'tracegate-ci'},signal:AbortSignal.timeout(${TIMEOUT_MS - 1000})}).then(async(r)=>{process.stdout.write(JSON.stringify({status:r.status,body:r.ok?await r.json():null}))}).catch((e)=>{process.stdout.write(JSON.stringify({error:String(e&&e.message||e)}))})`;
  const f = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true });
  let r; try { r = JSON.parse(f.stdout); } catch { return { ok: false, why: 'GitHub unreachable (no answer)' }; }
  if (r.error) return { ok: false, why: `GitHub unreachable (${r.error.slice(0, 120)})` };
  if (r.status === 404) return { ok: false, gone: true };
  if (r.status !== 200) return { ok: false, why: `GitHub answered ${r.status}${r.status === 403 ? ' (rate limit: sign in with `gh auth login`)' : ''}` };
  return shape(r.body);
}

const readPins = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, PIN_FILE), 'utf8')); } catch { return {}; } };
const writePins = (dir, pins) => {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${PIN_FILE}.${process.pid}`);
  fs.writeFileSync(tmp, JSON.stringify(pins, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, PIN_FILE));
};

/**
 * Bring one login's pin up to date with GitHub. Pure on its inputs, so it is tested.
 *   prev     the stored entry, or undefined (first use)
 *   answer   fetchSigningKeys's result
 * Returns the new entry: { keys (trusted), pending (on GitHub, not pinned), removed (dropped since
 * the last pin), pinnedAt, checkedAt, status: 'ok' | 'offline' | 'gone', why? }.
 */
export function reconcile(prev, answer, now = new Date().toISOString()) {
  const keys = prev?.keys ?? [];
  if (!answer.ok && !answer.gone) return { ...(prev ?? { keys: [], pending: [], pinnedAt: null }), status: 'offline', why: answer.why, checkedAt: prev?.checkedAt ?? null };
  const current = answer.gone ? [] : answer.keys;
  const has = (list, k) => list.some((x) => x.fingerprint === k.fingerprint);
  // First use is the first SUCCESSFUL read (an offline start pins nothing). An account that had no
  // keys then is pinned as empty: a key added later waits for a person like any other new key.
  if (!prev?.checkedAt) return { keys: current, pending: [], removed: [], pinnedAt: now, checkedAt: now, status: answer.gone ? 'gone' : 'ok' };
  return {
    keys: keys.filter((k) => has(current, k)),          // revocation wins
    pending: current.filter((k) => !has(keys, k)),      // new keys wait for a person's pin
    // Shown until a person pins again (a key that comes back waits in pending, not here).
    removed: [...(prev.removed ?? []), ...keys].filter((k, i, all) => !has(current, k) && all.findIndex((x) => x.fingerprint === k.fingerprint) === i),
    pinnedAt: prev.pinnedAt, checkedAt: now, status: answer.gone ? 'gone' : 'ok',
  };
}

/** Refresh every login the device names (at most every REFRESH_MS, or always with maxAgeMs 0),
 *  save the pins, and return them. */
export function refreshPins(cfg, { maxAgeMs = REFRESH_MS, env = process.env, now = Date.now() } = {}) {
  const logins = githubLogins(cfg.trust);
  if (!logins.length) return {};
  const pins = readPins(cfg.stateDir);
  let changed = false;
  for (const l of logins) {
    const p = pins[l];
    const age = p?.checkedAt ? now - Date.parse(p.checkedAt) : Infinity;
    if (p && p.status !== 'offline' && age < maxAgeMs) continue;
    // While GitHub is away, try again at most once a minute (each try can wait for its timeout).
    if (p?.status === 'offline' && maxAgeMs > 0 && now - Date.parse(p.triedAt ?? 0) < 60_000) continue;
    pins[l] = { ...reconcile(p, fetchSigningKeys(l, env), new Date(now).toISOString()), triedAt: new Date(now).toISOString() };
    changed = true;
  }
  if (changed) writePins(cfg.stateDir, pins);
  return pins;
}

/** `deploy signers pin <login>|--all`: a person trusts every key GitHub lists now. Refuses when
 *  GitHub cannot be read: a pin is never made from the old list. */
export function pinSigners(cfg, logins, { env = process.env, now = new Date().toISOString() } = {}) {
  const pins = readPins(cfg.stateDir);
  const named = githubLogins(cfg.trust);
  const out = [];
  for (const raw of logins) {
    const l = String(raw).toLowerCase();
    if (!named.includes(l)) throw new Error(`${raw} is not in this device's signer lists (deploy.json "deployers")`);
    const a = fetchSigningKeys(l, env);
    if (!a.ok && !a.gone) throw new Error(`${l}: ${a.why}; nothing pinned`);
    const keys = a.gone ? [] : a.keys;
    pins[l] = { keys, pending: [], removed: [], pinnedAt: now, checkedAt: now, status: a.gone ? 'gone' : 'ok' };
    out.push({ login: l, keys });
  }
  writePins(cfg.stateDir, pins);
  return out;
}

export const showPins = (cfg) => readPins(cfg.stateDir);

/**
 * The trust object every verifier uses, with each signer list that names a GitHub login turned
 * into a generated allowed_signers file under stateDir/signers/. A list that is a plain path is
 * left exactly as it was. `problems` lists what could not be read (a missing file, an offline
 * GitHub), for the doctor and the logs.
 */
export function effectiveTrust(cfg, opts = {}) {
  const t = cfg.trust ?? {};
  if (!KINDS.some((k) => Array.isArray(t[k]))) return { ...t, problems: [] };
  const pins = refreshPins(cfg, opts);
  const problems = [];
  const out = { ...t };
  for (const k of KINDS) {
    if (!Array.isArray(t[k])) continue;
    const lines = [];
    for (const e of t[k]) {
      const login = githubLogin(e);
      if (login) {
        const p = pins[login.toLowerCase()];
        if (!p) { problems.push(`${login}: never read from GitHub`); continue; }
        if (p.status === 'offline') problems.push(`${login}: ${p.why}; using the ${p.keys.length} pinned key(s)`);
        for (const key of p.keys) lines.push(`${login.toLowerCase()}@github ${key.type} ${key.key}`);
      } else {
        try { lines.push(...fs.readFileSync(e, 'utf8').split('\n').filter((x) => x.trim() && !x.trim().startsWith('#'))); }
        catch (x) { problems.push(`${e}: ${x.code ?? x.message}`); }
      }
    }
    const dir = path.join(cfg.stateDir, 'signers');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${k}.allowed_signers`);
    fs.writeFileSync(file, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
    out[k] = file;
  }
  out.problems = problems;
  return out;
}
