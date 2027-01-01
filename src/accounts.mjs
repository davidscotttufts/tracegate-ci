// Which Google identity each bucket is read and written as (field note 1, 2027-01-01).
//
// Without this, every Cloud Storage call ran as whatever account `gcloud` had active: on a laptop a
// person's sign-in, which expires and then fails with "cannot prompt during non-interactive
// execution". The bus went quiet while deploys kept working only because a wrapper set another
// account. So each device names, per bucket, the credential it uses, and the doctors test THAT
// account, not the default one.
//
// A device-local file (never in a repository: identities differ per machine):
//   ~/.config/tracegate/accounts.json, or the file TRACEGATE_ACCOUNTS names ("off" ignores it)
//   {
//     "buckets": {
//       "tracegate-pool":          { "account": "bus-writer@proj.iam.gserviceaccount.com" },
//       "old-release-queue":       { "impersonate": "deployer@proj.iam.gserviceaccount.com" },
//       "*":                       { "account": "me@example.com" }
//     }
//   }
// "account" picks one of gcloud's stored credentials (`gcloud auth list`): a service-account key
// activated once, or a person's sign-in. "impersonate" mints short-lived tokens for a service
// account as the active identity, which then needs roles/iam.serviceAccountTokenCreator on it.
// A bucket with no entry, and no "*", runs as gcloud's active account, as before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EMAIL = /^[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const BUCKET = /^([a-z0-9][a-z0-9._-]{1,221}[a-z0-9]|\*)$/;

export function accountsFile(env = process.env) {
  const v = env.TRACEGATE_ACCOUNTS;
  if (v === 'off') return null;
  if (v) return v;
  const base = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config');
  return path.join(base, 'tracegate', 'accounts.json');
}

/** Parse and check the file's text: { buckets: { name: { account } | { impersonate } } }. Throws on a
 *  malformed entry, so a typo is a loud failure, never a silent fall back to the default account. */
export function parseAccounts(text, file = 'accounts.json') {
  let raw; try { raw = JSON.parse(text); } catch (e) { throw new Error(`${file}: not JSON (${e.message})`); }
  const b = raw?.buckets;
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error(`${file}: expected { "buckets": { "<bucket>": { "account": … } } }`);
  const out = {};
  for (const [name, v] of Object.entries(b)) {
    if (!BUCKET.test(name)) throw new Error(`${file}: "${name}" is not a bucket name (no gs://, no path) or "*"`);
    const keys = v && typeof v === 'object' ? Object.keys(v) : [];
    if (keys.length !== 1 || !['account', 'impersonate'].includes(keys[0])) throw new Error(`${file}: ${name} needs exactly one of "account" or "impersonate"`);
    const who = v[keys[0]];
    if (typeof who !== 'string' || !EMAIL.test(who)) throw new Error(`${file}: ${name}.${keys[0]} must be an account email`);
    out[name] = { [keys[0]]: who };
  }
  return out;
}

let cache = null;
/** The accounts map for this process ({} when there is no file). Read once; `fresh` re-reads. */
export function loadAccounts({ env = process.env, fresh = false } = {}) {
  const file = accountsFile(env);
  if (fresh || !cache || cache.file !== file) {
    let map = {}; let error = null;
    if (file && fs.existsSync(file)) { try { map = parseAccounts(fs.readFileSync(file, 'utf8'), file); } catch (e) { error = e; } }
    cache = { file, map, error };
  }
  if (cache.error) throw cache.error; // never fall back to the default account on a typo
  return cache.map;
}

export const bucketOf = (url) => /^gs:\/\/([^/#?\s]+)/.exec(String(url ?? ''))?.[1] ?? null;

/** The identity for a gs:// URL: { bucket, account? , impersonate?, from } where from is the entry's
 *  key (the bucket or "*"), or null for gcloud's active account. */
export function identityFor(url, opts = {}) {
  const bucket = bucketOf(url);
  if (!bucket) return { bucket: null, from: null };
  const map = loadAccounts(opts);
  const key = map[bucket] ? bucket : map['*'] ? '*' : null;
  return { bucket, ...(key ? map[key] : {}), from: key };
}

/** The gcloud flags for that identity (appended: gcloud takes global flags anywhere). */
export function identityFlags(id) {
  if (id?.account) return [`--account=${id.account}`];
  if (id?.impersonate) return [`--impersonate-service-account=${id.impersonate}`];
  return [];
}

/** Add the identity flags for the first gs:// argument, unless the caller already chose one. */
export function withIdentity(args, opts = {}) {
  if (args.some((a) => /^--(account|impersonate-service-account)(=|$)/.test(String(a)))) return args;
  const url = args.find((a) => bucketOf(a));
  if (!url) return args;
  return [...args, ...identityFlags(identityFor(url, opts))];
}

/** A one-line description for doctors: "tracegate-pool as x@y (accounts.json)" and the like. */
export function describeIdentity(id, active = null) {
  if (id.account) return `${id.bucket} as ${id.account} (accounts.json: ${id.from})`;
  if (id.impersonate) return `${id.bucket} as ${id.impersonate}, impersonated (accounts.json: ${id.from})`;
  return `${id.bucket} as gcloud's active account${active ? ` (${active})` : ''}: no entry in accounts.json`;
}
