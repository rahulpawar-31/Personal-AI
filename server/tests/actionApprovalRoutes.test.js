import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { createActionsRouter } from '../routes/actions.js';
import { stoppedResult } from '../lib/notStarted.js';
import { createAuthGuards } from '../middleware/auth.js';
import { signToken } from '../services/users.js';
import { createInMemoryPendingActionStore } from '../services/stores/pendingActionStore.js';

async function fixture(t, overrides = {}) {
  const store = createInMemoryPendingActionStore();
  const calls = [],
    credentialUsers = [];
  const router = createActionsRouter({
    ...createAuthGuards({ findUser: async (id) => ({ id, username: `user-${id}`, tokenVersion: 0, isActive: true }) }),
    listActions: (...args) => store.listPendingActions(...args),
    getAction: (...args) => store.getPendingAction(...args),
    transition: (...args) => store.transitionPendingAction(...args),
    recover: (...args) => store.recoverPendingActions(...args),
    getUserCreds: async (uid) => {
      credentialUsers.push(uid);
      return { GITHUB_TOKEN: 'synthetic-owner-token' };
    },
    executeAction: async (...args) => {
      calls.push(args);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ok: true };
    },
    memory: { recordApprovedDraft: async () => {}, logActivity: async () => {} },
    ...overrides,
  });
  const server = express().use(express.json()).use(router).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (uid, method, path, body) =>
    fetch(base + path, {
      method,
      headers: {
        Authorization: `Bearer ${signToken({ id: uid, username: `user-${uid}` })}`,
        'Content-Type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { store, calls, credentialUsers, request };
}
test('invalid edits do not consume approval or reach credentials/integrations; a corrected edit succeeds', async (t) => {
  const f = await fixture(t);
  const row = await f.store.createPendingAction(7, 'add_task', { title: 'Draft title' });
  const path = `/api/actions/${row.id}/approve`;
  const invalid = await f.request(7, 'POST', path, { edited: { title: { nested: 'bad' } } });
  assert.equal(invalid.status, 400);
  assert.equal((await f.store.getPendingAction(7, row.id)).status, 'pending');
  assert.deepEqual(f.credentialUsers, []);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.request(7, 'POST', path, { edited: { title: 'Reviewed final title' } })).status, 200);
  assert.equal(f.calls[0][1].title, 'Reviewed final title');
  assert.equal(f.calls[0][4], 7);
});
test('forged identity/approval fields and malformed edit containers never execute a send', async (t) => {
  const f = await fixture(t);
  const row = await f.store.createPendingAction(7, 'send_email', { to: 'owner@example.test', body: 'Draft' });
  for (const edited of [[], null, { userId: 99 }, { creds: { token: 'override' } }, { to: 'bad\r\nBcc: attacker@example.test' }]) {
    assert.equal((await f.request(7, 'POST', `/api/actions/${row.id}/approve`, { edited })).status, 400);
  }
  assert.deepEqual(f.calls, []);
  assert.equal((await f.store.getPendingAction(7, row.id)).status, 'pending');
});
test('cross-user list/approve/reject cannot disclose, claim or execute another account action', async (t) => {
  const f = await fixture(t);
  const row = await f.store.createPendingAction(7, 'create_note', { title: 'Private owner title' });
  assert.deepEqual(await (await f.request(99, 'GET', '/api/actions/pending')).json(), []);
  for (const operation of ['approve', 'reject']) {
    const response = await f.request(99, 'POST', `/api/actions/${row.id}/${operation}`, { edited: { title: 'Injected' } });
    assert.equal(response.status, 404);
    assert.doesNotMatch(await response.text(), /Private owner title/);
  }
  assert.equal((await f.store.getPendingAction(7, row.id)).status, 'pending');
  assert.deepEqual(f.calls, []);
});
test('simultaneous HTTP approvals execute exactly once and reject replay', async (t) => {
  const f = await fixture(t);
  const row = await f.store.createPendingAction(7, 'add_task', { title: 'Approved once' });
  const path = `/api/actions/${row.id}/approve`;
  const responses = await Promise.all([f.request(7, 'POST', path, {}), f.request(7, 'POST', path, {})]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.request(7, 'POST', path, {})).status, 409);
  assert.equal(f.calls.length, 1);
});
test('credential failures are finalized safely and do not expose provider secrets', async (t) => {
  const f = await fixture(t, {
    getUserCreds: async () => {
      throw new Error('synthetic-secret-provider-failure');
    },
  });
  const row = await f.store.createPendingAction(7, 'add_task', { title: 'Cannot run' });
  const response = await f.request(7, 'POST', `/api/actions/${row.id}/approve`, {});
  assert.doesNotMatch(await response.text(), /synthetic-secret/);
  assert.equal((await f.store.getPendingAction(7, row.id)).status, 'error');
  assert.deepEqual(f.calls, []);
});

test('abandoned processing is visible as unknown with reviewed params and cannot execute again', async (t) => {
  const f = await fixture(t, { now: () => Date.now() + 20 * 60_000 });
  const row = await f.store.createPendingAction(7, 'add_task', { title: 'Original' });
  await f.store.transitionPendingAction(7, row.id, 'pending', 'processing', null, { title: 'Reviewed' });
  const visible = await (await f.request(7, 'GET', '/api/actions/pending')).json();
  assert.equal(visible[0].status, 'unknown');
  assert.equal(visible[0].executionParams.title, 'Reviewed');
  assert.ok(visible[0].processingStartedAt);
  assert.deepEqual(await (await f.request(99, 'GET', '/api/actions/pending')).json(), []);
  assert.equal((await f.request(99, 'GET', `/api/actions/${row.id}`)).status, 404);
  assert.equal((await f.request(7, 'POST', `/api/actions/${row.id}/approve`, {})).status, 409);
  assert.deepEqual(f.calls, []);
});

test('provider exception becomes unknown; user reconciliation records a checked outcome without executing', async (t) => {
  let executed = 0;
  const f = await fixture(t, {
    executeAction: async () => {
      executed += 1;
      throw new Error('synthetic-provider-secret');
    },
  });
  const row = await f.store.createPendingAction(7, 'send_email', { to: 'owner@example.test', body: 'Reviewed' });
  const response = await f.request(7, 'POST', `/api/actions/${row.id}/approve`, {});
  assert.equal(response.status, 202);
  const result = await response.json();
  assert.equal(result.outcomeUnknown, true);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-provider-secret/);
  assert.equal((await f.request(99, 'POST', `/api/actions/${row.id}/reconcile`, { outcome: 'completed' })).status, 404);
  assert.equal((await f.request(7, 'POST', `/api/actions/${row.id}/reconcile`, { outcome: 'retry' })).status, 400);
  assert.equal((await f.request(7, 'POST', `/api/actions/${row.id}/reconcile`, { outcome: 'completed' })).status, 200);
  const saved = await f.store.getPendingAction(7, row.id);
  assert.equal(saved.status, 'approved');
  assert.deepEqual(saved.result, { reconciled: true, reportedByUser: true, completed: true });
  assert.equal(executed, 1);
  assert.equal((await f.request(7, 'POST', `/api/actions/${row.id}/approve`, {})).status, 409);
});

test('execution timeout is unknown and a late receipt can finalize without a second side effect', async (t) => {
  let complete,
    executed = 0;
  const f = await fixture(t, {
    executionTimeoutMs: 10,
    executeAction: () => {
      executed += 1;
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
  });
  const row = await f.store.createPendingAction(7, 'add_task', { title: 'Slow task' });
  const response = await f.request(7, 'POST', `/api/actions/${row.id}/approve`, {});
  assert.equal(response.status, 202);
  assert.equal((await f.store.getPendingAction(7, row.id)).status, 'unknown');
  complete({ id: 'provider-task-id', ok: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const status = await (await f.request(7, 'GET', `/api/actions/${row.id}`)).json();
  assert.equal(status.status, 'approved');
  assert.equal(status.result.id, 'provider-task-id');
  assert.equal(executed, 1);
});

test('a failed completion write preserves the external receipt for recovery and never suggests a safe retry', async (t) => {
  const f = await fixture(t, {
    transition: (...args) => {
      if (args[3] === 'approved') throw new Error('Database unavailable');
      return f.store.transitionPendingAction(...args);
    },
  });
  const row = await f.store.createPendingAction(7, 'add_task', { title: 'Created externally' });
  const response = await f.request(7, 'POST', `/api/actions/${row.id}/approve`, {});
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.outcomeUnknown, true);
  assert.deepEqual(body.receipt, { ok: true });
  const saved = await f.store.getPendingAction(7, row.id);
  assert.equal(saved.status, 'unknown');
  assert.deepEqual(saved.result.receipt, { ok: true });
  assert.equal((await f.request(7, 'POST', `/api/actions/${row.id}/approve`, {})).status, 409);
  assert.equal(f.calls.length, 1);
});

test('a late receipt preserves a prior user check as evidence and records actual completion', async (t) => {
  let complete;
  const f = await fixture(t, {
    executionTimeoutMs: 5,
    executeAction: () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  });
  const row = await f.store.createPendingAction(7, 'add_task', { title: 'Slow task' });
  assert.equal((await f.request(7, 'POST', `/api/actions/${row.id}/approve`, {})).status, 202);
  assert.equal((await f.request(7, 'POST', `/api/actions/${row.id}/reconcile`, { outcome: 'not_completed' })).status, 200);
  complete({ id: 'late-provider-task' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const saved = await f.store.getPendingAction(7, row.id);
  assert.equal(saved.status, 'approved');
  assert.equal(saved.result.completed, false, 'the earlier user check is preserved');
  assert.equal(saved.result.actualCompleted, true, 'provider evidence records later completion');
  assert.equal(saved.result.lateReceipt.id, 'late-provider-task');
});

test('an unresolved repository is recorded as a failure with its reason, not as unknown', async (t) => {
  const f = await fixture(t, {
    executeAction: async () => {
      throw Object.assign(new Error('"sandbox" is not one of your configured repositories'), { notStarted: true });
    },
  });
  const row = await f.store.createPendingAction(7, 'add_task', { title: 'Wrong repository' });
  const response = await f.request(7, 'POST', `/api/actions/${row.id}/approve`, {});
  assert.equal(response.status, 200);
  assert.match((await response.json()).error, /sandbox/);
  assert.equal((await f.store.getPendingAction(7, row.id)).status, 'error');
});

test('an action that stopped before doing anything keeps its reason; any other returned error stays unknown', async (t) => {
  for (const [result, status, code] of [
    [stoppedResult('Which repo? Available: a, b'), 'error', 200],
    [{ error: 'provider said no' }, 'unknown', 202],
  ]) {
    const f = await fixture(t, { executeAction: async () => result });
    const row = await f.store.createPendingAction(7, 'add_task', { title: 'Returned error' });
    const response = await f.request(7, 'POST', `/api/actions/${row.id}/approve`, {});
    assert.equal(response.status, code);
    assert.equal((await f.store.getPendingAction(7, row.id)).status, status);
    assert.equal(/Which repo/.test(await response.text()), status === 'error');
  }
});
