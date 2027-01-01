// Per-project deploy policy and approvals, in the role store beside the deploy targets.
//
//   @deploy-policy     { schema, projects: { "<project>": { mode, payload, signature, cosigns?, updatedAt, updatedBy } }, history }
//   @deploy-approvals  { schema, approvals: [ { id, project, sha, expiresAt, payload, signature, by, at, usedAt? } ], history }
//
// mode is one of:
//   off   nothing deploys the project. THE DEFAULT: a project with no valid entry is off.
//   ask   a deploy runs only for a commit a person approved with
//         `tracegate deploy approve <project> <sha>`: bound to that exact commit, expiring,
//         and used up by the deploy it allows
//   auto  a deploy runs once role and target allow it
//
// Every entry is SIGNED (sign.mjs): the payload names the project and the mode (or the
// commit and expiry), signed with `ssh-keygen -Y sign`, ideally by a FIDO security key
// that needs a touch. The DEPLOY DEVICE verifies each signature against its own
// allowed_signers; an entry that does not verify counts as absent (so the project is off,
// or unapproved). The store's compare-and-swap and audit trail record who wrote what, but
// writing the store is not the control: the signature is.
//
// Each device checks policies against its "policySigners" and approvals against its
// "approvalSigners" (both default to "allowedSigners"). So a device's owner can keep auto and
// approvals on their own machine to themselves while other devices accept other people. A
// policy entry can carry CO-SIGNATURES over the same payload (`deploy policy cosign`): the
// entry counts on a device when its signature or any co-signature verifies there. Setting a
// new mode makes a new payload, which drops every co-signature.
//
// Nothing on the bus is ever a decision. A bus deploy request carries a project name and
// nothing else; the commit, the arguments and the policy all come from this machine.
import crypto from 'node:crypto';
import { EX, RoleError, guardStore, me, mutate, settings, storeOf } from '../role/index.mjs';
import { NAMESPACE, defaultSigningKey, sigHash, sign, verify } from './sign.mjs';

export const POLICY_KEY = '@deploy-policy';
export const APPROVALS_KEY = '@deploy-approvals';
export const MODES = Object.freeze(['auto', 'ask', 'off']);
export const DEFAULT_MODE = 'off';
const HISTORY_MAX = 200;
const APPROVALS_MAX = 200;
const SHA = /^[a-f0-9]{40}$/;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const COSIGNS_MAX = 10;

/** The signers this device accepts for one kind of decision: 'policy' or 'approval'. */
export function trustFor(trust, kind) {
  const narrow = trust?.[`${kind}Signers`];
  return narrow ? { ...trust, allowedSigners: narrow } : { ...(trust ?? {}) };
}

const open = (opts = {}) => { const s = settings(); return { s, st: storeOf(opts, s) }; };
const audit = (prev, entry) => [...(Array.isArray(prev?.history) ? prev.history : []), entry].slice(-HISTORY_MAX);

export function normalizePolicy(data) {
  const p = data && typeof data === 'object' ? data : {};
  return { schema: 'tracegate.deploy-policy/v1', projects: p.projects && typeof p.projects === 'object' ? p.projects : {}, history: Array.isArray(p.history) ? p.history : [] };
}
export function normalizeApprovals(data) {
  const a = data && typeof data === 'object' ? data : {};
  return { schema: 'tracegate.deploy-approvals/v1', approvals: Array.isArray(a.approvals) ? a.approvals : [], history: Array.isArray(a.history) ? a.history : [] };
}

export const policyPayload = (project, mode, at) => JSON.stringify({ v: 1, kind: 'deploy-policy', project, mode, at });
export const approvalPayload = (project, sha, expiresAt) => JSON.stringify({ v: 1, kind: 'deploy-approval', project, sha, expiresAt });

/** The mode for a project as THIS deploy device sees it: only a signed entry that
 * verifies against `trust` ({ allowedSigners, allowSoftwareKeys }) counts. */
export function modeOf(policy, project, trust) {
  const e = policy.projects[project];
  if (!e) return { mode: DEFAULT_MODE, from: 'default', why: `no policy for ${project}: off until a person sets one` };
  if (!MODES.includes(e.mode) || e.payload !== policyPayload(project, e.mode, e.updatedAt)) return { mode: DEFAULT_MODE, from: 'invalid', why: `the policy entry for ${project} is malformed: off` };
  const t = trustFor(trust, 'policy');
  const sigs = [e.signature, ...(Array.isArray(e.cosigns) ? e.cosigns.map((c) => c?.signature) : [])].filter((x) => typeof x === 'string');
  let first = null;
  for (const sig of sigs) {
    const v = verify(e.payload, sig, NAMESPACE.policy, t);
    if (v.ok) return { mode: e.mode, from: 'signed', by: v.principal, entry: e };
    first ??= v;
  }
  return { mode: DEFAULT_MODE, from: 'unverified', why: `the policy entry for ${project} is not validly signed for this device (${first?.why ?? 'unsigned'}): off` };
}

export function readPolicy(opts = {}) {
  const { st } = open(opts);
  return normalizePolicy(guardStore(() => st.read(POLICY_KEY)).data);
}

/** A person sets a project's mode, signed with their key (`opts.key`). */
export function setPolicy(project, mode, opts = {}) {
  if (!MODES.includes(mode)) throw new RoleError(EX.USAGE, `deploy policy set: mode must be ${MODES.join(', ')}`);
  if (!PROJECT.test(String(project ?? ''))) throw new RoleError(EX.USAGE, `deploy policy set: bad project ${JSON.stringify(project)}`);
  const at = new Date().toISOString();
  const payload = policyPayload(project, mode, at);
  const signature = sign(payload, NAMESPACE.policy, opts.key && opts.key !== true ? opts.key : defaultSigningKey());
  const { s, st } = open(opts);
  const by = me(s);
  const reason = opts.reason && opts.reason !== true ? String(opts.reason).slice(0, 500) : null;
  return normalizePolicy(mutate(st, POLICY_KEY, (data, now) => {
    const p = normalizePolicy(data);
    const from = p.projects[project]?.mode ?? null;
    return { ...p, projects: { ...p.projects, [project]: { mode, payload, signature, reason, updatedAt: at, updatedBy: `${by.host} (${by.user})` } },
      history: audit(p, { at: new Date(now).toISOString(), host: by.host, user: by.user, action: 'policy', subject: project, from, to: mode, reason }) };
  }));
}

/** A person adds their signature to a project's CURRENT policy entry, unchanged: it then
 * counts on devices that accept them as a policy signer. Refused when there is no entry, or
 * when the entry changed between reading and writing (the signature would be over an old
 * payload). */
export function cosignPolicy(project, opts = {}) {
  if (!PROJECT.test(String(project ?? ''))) throw new RoleError(EX.USAGE, `deploy policy cosign: bad project ${JSON.stringify(project)}`);
  const { s, st } = open(opts);
  const cur = normalizePolicy(guardStore(() => st.read(POLICY_KEY)).data).projects[project];
  if (!cur) throw new RoleError(EX.USAGE, `deploy policy cosign: ${project} has no policy to co-sign (set one first)`);
  const signature = sign(cur.payload, NAMESPACE.policy, opts.key && opts.key !== true ? opts.key : defaultSigningKey());
  const by = me(s);
  return normalizePolicy(mutate(st, POLICY_KEY, (data, now) => {
    const p = normalizePolicy(data);
    const e = p.projects[project];
    if (!e || e.payload !== cur.payload) throw new RoleError(EX.HELD, `deploy policy cosign: ${project}'s policy changed while signing; read it again and co-sign the new one`);
    const at = new Date(now).toISOString();
    const have = Array.isArray(e.cosigns) ? e.cosigns : [];
    if (have.some((c) => c?.signature === signature)) return null;
    const cosigns = [...have, { signature, by: `${by.host} (${by.user})`, at }].slice(-COSIGNS_MAX);
    return { ...p, projects: { ...p.projects, [project]: { ...e, cosigns } },
      history: audit(p, { at, host: by.host, user: by.user, action: 'cosign', subject: project, to: e.mode, reason: null }) };
  }));
}

/** A person approves deploying `sha` (the full commit) of `project` until `ttl` passes, signed. */
export function approve(project, sha, opts = {}) {
  if (!PROJECT.test(String(project ?? ''))) throw new RoleError(EX.USAGE, 'deploy approve: give a project');
  if (!SHA.test(String(sha ?? ''))) throw new RoleError(EX.USAGE, 'deploy approve: give the full 40-character commit (an approval is bound to that exact commit)');
  const expiresAt = new Date(Date.now() + parseDuration(opts.ttl ?? '2h')).toISOString();
  const payload = approvalPayload(project, sha, expiresAt);
  const signature = sign(payload, NAMESPACE.approval, opts.key && opts.key !== true ? opts.key : defaultSigningKey());
  const { s, st } = open(opts);
  const by = me(s);
  const reason = opts.reason && opts.reason !== true ? String(opts.reason).slice(0, 500) : null;
  let made;
  mutate(st, APPROVALS_KEY, (data, now) => {
    const a = normalizeApprovals(data);
    const at = new Date(now).toISOString();
    made = { id: crypto.randomBytes(6).toString('hex'), project, sha, expiresAt, payload, signature, by: `${by.host} (${by.user})`, at, reason };
    const keep = a.approvals.filter((x) => !x.usedAt && Date.parse(x.expiresAt) > now).slice(-(APPROVALS_MAX - 1));
    return { ...a, approvals: [...keep, made], history: audit(a, { at, host: by.host, user: by.user, action: 'approve', subject: project, to: sha, reason }) };
  });
  return made;
}

/** Is this approval for exactly `project` at `sha`, unexpired, unused, and validly signed? */
export function approvalValid(x, project, sha, trust, now = Date.now()) {
  if (!x || x.project !== project || x.sha !== sha || x.usedAt) return { ok: false, why: 'not for this commit, or used' };
  if (x.payload !== approvalPayload(project, sha, x.expiresAt)) return { ok: false, why: 'malformed' };
  if (!(Date.parse(x.expiresAt) > now)) return { ok: false, why: `expired at ${x.expiresAt}` };
  // `usedAt` lives outside the signature, so the store alone cannot say an approval is
  // unused: the device remembers each one it used (state.mjs) and refuses it again.
  if (trust?.used?.has(sigHash(x.signature))) return { ok: false, why: 'already used for a deploy on this device' };
  return verify(x.payload, x.signature, NAMESPACE.approval, trustFor(trust, 'approval'));
}

/** Why there is no usable approval for `sha`: names approvals for OTHER commits of the
 * project (main moved since a person approved), so the stop says what happened. */
export function approvalState(approvals, project, sha, trust, now = Date.now()) {
  const list = normalizeApprovals(approvals).approvals.filter((x) => x.project === project && !x.usedAt && Date.parse(x.expiresAt) > now);
  for (const x of list.filter((y) => y.sha === sha)) {
    const v = approvalValid(x, project, sha, trust, now);
    if (v.ok) return { ok: true, approval: x, principal: v.principal };
  }
  const bad = list.find((y) => y.sha === sha);
  if (bad) return { ok: false, why: `the approval of ${sha.slice(0, 12)} does not verify (${approvalValid(bad, project, sha, trust, now).why})` };
  const other = list.find((y) => y.sha !== sha);
  if (other) return { ok: false, why: `${project} was approved at ${other.sha.slice(0, 12)}, but the tip is now ${sha.slice(0, 12)}: main moved since the approval. Approve ${sha} to deploy it` };
  return { ok: false, why: `no approval for ${project} at ${sha.slice(0, 12)} (\`tracegate deploy approve ${project} ${sha}\`)` };
}

/** Use up the valid approval for this commit (compare-and-swap): one approval, one deploy. */
export function consumeApproval(project, sha, trust, opts = {}) {
  const { s, st } = open(opts);
  const by = me(s);
  let used = null;
  mutate(st, APPROVALS_KEY, (data, now) => {
    const a = normalizeApprovals(data);
    const hit = approvalState(a, project, sha, trust, now);
    if (!hit.ok) { used = null; return null; }
    const at = new Date(now).toISOString();
    used = { ...hit.approval, usedAt: at, usedBy: by.host };
    return { ...a, approvals: a.approvals.map((x) => (x.id === hit.approval.id ? used : x)),
      history: audit(a, { at, host: by.host, user: by.user, action: 'use', subject: project, to: sha, reason: `approval ${hit.approval.id}` }) };
  });
  return used;
}

export function readApprovals(opts = {}) {
  const { st } = open(opts);
  return normalizeApprovals(guardStore(() => st.read(APPROVALS_KEY)).data);
}

export function parseDuration(v) {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/.exec(String(v).trim());
  if (!m) throw new RoleError(EX.USAGE, `bad duration ${JSON.stringify(v)} (use 30m, 2h or 1d)`);
  const ms = Math.round(Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? 'm']);
  if (!(ms > 0 && ms <= 7 * 86_400_000)) throw new RoleError(EX.USAGE, 'an approval lasts at most 7 days');
  return ms;
}
