// Signed deploy decisions (`deploy policy set`, `deploy approve`), with SSH signatures.
//
// Agents run on the same Mac, as the same user, as the person. A flag or a TTY check
// cannot tell them apart. A FIDO security key can: `ssh-keygen -t ed25519-sk` makes a
// key that signs only after a physical touch. A decision is a small JSON payload signed
// with `ssh-keygen -Y sign -n <namespace>`, stored in the role store, and VERIFIED ON THE
// DEPLOY DEVICE against an allowed_signers file installed there (`deployers.allowedSigners`
// in its deploy.json). No valid signature: the decision does not exist.
//
// By default only `sk-` keys in allowed_signers count. Without a security key, a signed
// decision is a convention, not a control: an agent that can read the private key can sign.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NAMESPACE = Object.freeze({ approval: 'tracegate-deploy-approval', policy: 'tracegate-deploy-policy' });
const sshKeygen = () => process.env.TRACEGATE_SSH_KEYGEN || 'ssh-keygen';

export const defaultSigningKey = (env = process.env, home = os.homedir()) =>
  env.TRACEGATE_DEPLOY_SIGNING_KEY || path.join(home, '.ssh', 'id_ed25519_sk');

/** Sign `payload` (a string) with `keyFile`. A security key asks for a touch here. */
export function sign(payload, namespace, keyFile) {
  if (!keyFile || !fs.existsSync(keyFile)) throw new Error(`no signing key at ${keyFile}: make one with \`ssh-keygen -t ed25519-sk -f ${keyFile}\` (a security key), or give --key`);
  process.stderr.write(`tracegate deploy: signing with ${keyFile} (touch your security key if it blinks)\n`);
  const r = spawnSync(sshKeygen(), ['-Y', 'sign', '-f', keyFile, '-n', namespace], { input: payload, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], timeout: 120_000 });
  if (r.status !== 0 || !/-----BEGIN SSH SIGNATURE-----/.test(r.stdout ?? '')) throw new Error(`ssh-keygen -Y sign failed (exit ${r.status ?? r.error?.code})`);
  return r.stdout;
}

/** The allowed_signers lines that count: `sk-` keys only, unless `allowSoftwareKeys`. */
export function signerLines(text, { allowSoftwareKeys = false } = {}) {
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).filter((l) => {
    const type = l.split(/\s+/).find((w) => /^(ssh-|sk-|ecdsa-)/.test(w));
    return type && (allowSoftwareKeys || type.startsWith('sk-'));
  });
}

/** Verify `signature` over `payload` against the allowed signers file. Returns
 * { ok: true, principal } or { ok: false, why }. Never throws. */
export function verify(payload, signature, namespace, { allowedSigners, allowSoftwareKeys = false } = {}) {
  if (!allowedSigners) return { ok: false, why: 'no allowed signers configured on this deploy device ("deployers.allowedSigners")' };
  if (typeof signature !== 'string' || !signature.includes('BEGIN SSH SIGNATURE')) return { ok: false, why: 'unsigned' };
  let lines;
  try { lines = signerLines(fs.readFileSync(allowedSigners, 'utf8'), { allowSoftwareKeys }); } catch (e) { return { ok: false, why: `allowed signers: ${e.message}` }; }
  if (!lines.length) return { ok: false, why: `no ${allowSoftwareKeys ? '' : 'security-key (sk-) '}signer in ${allowedSigners}` };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-verify-'));
  try {
    const signers = path.join(dir, 'allowed_signers'); const sig = path.join(dir, 'sig');
    fs.writeFileSync(signers, lines.join('\n') + '\n', { mode: 0o600 });
    fs.writeFileSync(sig, signature, { mode: 0o600 });
    const run = (args) => spawnSync(sshKeygen(), args, { input: payload, encoding: 'utf8', timeout: 30_000 });
    const found = run(['-Y', 'find-principals', '-s', sig, '-f', signers]);
    const principal = (found.stdout ?? '').split('\n')[0].trim();
    if (found.status !== 0 || !principal) return { ok: false, why: 'signed by a key that is not an allowed signer' };
    const v = run(['-Y', 'verify', '-f', signers, '-I', principal, '-n', namespace, '-s', sig]);
    return v.status === 0 ? { ok: true, principal } : { ok: false, why: `signature does not verify (${(v.stderr || v.stdout || '').trim().split('\n').pop()})` };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
