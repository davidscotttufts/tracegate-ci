import assert from 'node:assert/strict';
import test from 'node:test';
import { budgetStop, DEFAULT_DISABLED_KEY } from '../src/remote/providers/gce-budget-stop/handler.mjs';

// The budget's action (docs/remote-gate.md, "Budget stop"). Only cost >= budget
// stops and flags the instance; the target comes from the deployment, never the
// message; a failed GCE operation is an error, never a logged success. Fake fetch,
// no Google call.
const target = { project: 'example-proj', zone: 'z-a1-b', instance: 'gate-vm', log: () => {} };
const msg = (body) => ({ data: Buffer.from(JSON.stringify(body)).toString('base64') });
function fakeFetch({ fail, flag = DEFAULT_DISABLED_KEY } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push([init.method ?? 'GET', url, init.body ? JSON.parse(init.body) : undefined]);
    const json = url.includes('/token') ? { access_token: 't' }
      : url.endsWith('/wait') ? { name: 'op', operationType: url.includes('op-set') ? 'setMetadata' : 'stop', status: 'DONE',
        ...(fail && url.includes(fail) ? { error: { errors: [{ code: 'SERVICE_ACCOUNT_ACCESS_DENIED' }] } } : {}) }
        : url.endsWith('/setMetadata') ? { name: 'op-set', status: 'RUNNING' }
          : url.endsWith('/stop') ? { name: 'op-stop', status: 'RUNNING' }
            : { metadata: { fingerprint: 'fp', items: [{ key: 'keep', value: 'v' }, ...[...new Set([DEFAULT_DISABLED_KEY, flag])].map((key) => ({ key, value: 'old' }))] } };
    return { ok: true, status: 200, json: async () => json };
  };
  return { fetch, calls };
}

test('at or over budget: sets the flag with the fingerprint, then stops, waiting on both operations', async () => {
  const f = fakeFetch();
  const out = await budgetStop(msg({ costAmount: 200, budgetAmount: 200 }), { ...target, fetch: f.fetch });
  assert.equal(out.action, 'stopped');
  assert.match(f.calls[0][1], /^http:\/\/metadata\.google\.internal\/.*\/token$/);
  const methods = f.calls.map(([m, u]) => `${m} ${u.replace(/^.*\/projects\/example-proj\/zones\/z-a1-b/, '…')}`);
  assert.deepEqual(methods.slice(1), ['GET …/instances/gate-vm', 'POST …/instances/gate-vm/setMetadata', 'POST …/operations/op-set/wait',
    'POST …/instances/gate-vm/stop', 'POST …/operations/op-stop/wait']);
  const body = f.calls[2][2];
  assert.equal(body.fingerprint, 'fp');
  assert.deepEqual(body.items.map((i) => i.key), ['keep', DEFAULT_DISABLED_KEY], 'other metadata kept, one flag (replaced, not duplicated)');
  assert.equal(body.items[1].value, 'budget 200/200');
});

test('the flag key follows the deployment', async () => {
  const f = fakeFetch({ flag: 'ops-hold' });
  await budgetStop(msg({ costAmount: 300, budgetAmount: 200 }), { ...target, disabledKey: 'ops-hold', fetch: f.fetch });
  assert.deepEqual(f.calls[2][2].items.map((i) => i.key), ['keep', DEFAULT_DISABLED_KEY, 'ops-hold'],
    'the configured key is set once (the fake also holds the default key, which is left alone)');
  assert.equal(f.calls[2][2].items.at(-1).value, 'budget 300/200');
});

test('a failed operation is an error, never a logged success', async () => {
  for (const [fail, re] of [['op-set', /setMetadata failed: SERVICE_ACCOUNT_ACCESS_DENIED/], ['op-stop', /stop failed: SERVICE_ACCOUNT_ACCESS_DENIED/]]) {
    const f = fakeFetch({ fail });
    await assert.rejects(budgetStop(msg({ costAmount: 250, budgetAmount: 200 }), { ...target, fetch: f.fetch }), re);
  }
});

test('under budget, or a malformed message: nothing is called', async () => {
  for (const m of [msg({ costAmount: 199.99, budgetAmount: 200 }), msg({ budgetAmount: 200 }), msg({ costAmount: 5, budgetAmount: 0 }), { data: '!!' }, undefined]) {
    const f = fakeFetch();
    assert.equal((await budgetStop(m, { ...target, fetch: f.fetch })).action, 'none');
    assert.equal(f.calls.length, 0);
  }
});

test('an undeployed target is refused before anything is read', async () => {
  const f = fakeFetch();
  await assert.rejects(budgetStop(msg({ costAmount: 250, budgetAmount: 200 }), { ...target, instance: undefined, fetch: f.fetch }), /instance is not configured/);
  await assert.rejects(budgetStop(msg({ costAmount: 250, budgetAmount: 200 }), { ...target, project: 'a/b', fetch: f.fetch }), /project is not configured/);
  assert.equal(f.calls.length, 0);
});
