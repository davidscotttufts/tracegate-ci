/** Tracegate remote gate on GCE: the budget's ACTION (docs/remote-gate.md, "Budget
 * stop"). A Cloud Billing budget only notifies; this stops the gate instance and
 * sets its disabled metadata flag, so no controller starts it again (the gce
 * provider reads the flag as a fallback: gate locally). It acts only when
 * cost >= budget; a malformed message does nothing, and says so. The target is
 * fixed by the deployment (index.mjs), never by the message.
 *
 * It runs as its own service account, whose only grant is a custom role with
 * compute.instances.get, .stop and .setMetadata bound on the one instance (plus
 * iam.serviceAccountUser on the instance's own, role-less service account, which
 * GCE requires for setMetadata). No client library: a metadata-server token and
 * the Compute REST API. */
export const DEFAULT_DISABLED_KEY = 'tracegate-remote-disabled';
const TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

export async function budgetStop(message, { project, zone, instance, disabledKey = DEFAULT_DISABLED_KEY, fetch = globalThis.fetch, log = console.log }) {
  for (const [k, v] of Object.entries({ project, zone, instance, disabledKey })) {
    if (typeof v !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(v)) throw new Error(`budget-stop: ${k} is not configured`);
  }
  let data;
  try { data = JSON.parse(Buffer.from(message?.data ?? '', 'base64').toString('utf8')); }
  catch { log('budget-stop: unreadable message; no action'); return { action: 'none', reason: 'unreadable' }; }
  const cost = Number(data?.costAmount); const budget = Number(data?.budgetAmount);
  if (!Number.isFinite(cost) || !Number.isFinite(budget) || budget <= 0) { log('budget-stop: no amounts; no action'); return { action: 'none', reason: 'no amounts' }; }
  if (cost < budget) { log(`budget-stop: ${cost} < ${budget}; no action`); return { action: 'none', reason: 'under budget' }; }

  const tokenRes = await fetch(TOKEN_URL, { headers: { 'Metadata-Flavor': 'Google' } });
  if (!tokenRes.ok) throw new Error(`token ${tokenRes.status}`);
  const { access_token: token } = await tokenRes.json();
  const zoneApi = `https://compute.googleapis.com/compute/v1/projects/${project}/zones/${zone}`;
  const api = `${zoneApi}/instances/${instance}`;
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  // GCE operations are asynchronous: an accepted request is not a done one. Wait,
  // and read the operation's own error (an accepted setMetadata can still fail with
  // SERVICE_ACCOUNT_ACCESS_DENIED, which would otherwise be logged as a success).
  async function run(url, init) {
    const res = await fetch(url, init);
    if (!res.ok) throw new Error(`${url.split('/').pop()} ${res.status}`);
    let op = await res.json();
    for (let i = 0; i < 10 && op.status !== 'DONE'; i++) {
      const w = await fetch(`${zoneApi}/operations/${op.name}/wait`, { method: 'POST', headers: auth });
      if (!w.ok) throw new Error(`wait ${w.status}`);
      op = await w.json();
    }
    if (op.status !== 'DONE') throw new Error(`${op.operationType} not done`);
    if (op.error?.errors?.length) throw new Error(`${op.operationType} failed: ${op.error.errors.map(e => e.code).join(',')}`);
    return op;
  }
  // The flag first, so nothing restarts the instance even if the stop fails; then
  // the stop. Each failure is thrown (the function errors, and Eventarc retries).
  const current = await fetch(api, { headers: auth });
  if (!current.ok) throw new Error(`get ${current.status}`);
  const { metadata } = await current.json();
  const items = (metadata?.items ?? []).filter(i => i.key !== disabledKey).concat({ key: disabledKey, value: `budget ${cost}/${budget}` });
  await run(`${api}/setMetadata`, { method: 'POST', headers: auth, body: JSON.stringify({ fingerprint: metadata?.fingerprint, items }) });
  await run(`${api}/stop`, { method: 'POST', headers: auth });
  log(`budget-stop: ${cost} >= ${budget}; set ${disabledKey} and stopped ${instance} (both operations DONE without error)`);
  return { action: 'stopped', cost, budget };
}
