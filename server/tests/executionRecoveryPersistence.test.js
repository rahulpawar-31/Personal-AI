import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, statSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJsonFilePendingActionStore } from '../services/stores/pendingActionStore.js';
import { createJsonFileBriefStore } from '../services/stores/briefStore.js';

function files(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'devos-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, actions: path.join(dir, 'actions.json'), prefs: path.join(dir, 'prefs.json'), digests: path.join(dir, 'digests.json'), wrapups: path.join(dir, 'wrapups.json') };
}

test('a fresh store recovers interrupted approvals without losing reviewed parameters or exposing another user', async t => {
  const f = files(t);
  const store = createJsonFilePendingActionStore(f.actions);
  const action = await store.createPendingAction(7, 'send_email', { to: 'first@example.test', body: 'Original' });
  await store.transitionPendingAction(7, action.id, 'pending', 'processing', null, { to: 'reviewed@example.test', body: 'Approved' });
  const restarted = createJsonFilePendingActionStore(f.actions);
  await restarted.recoverPendingActions(99, new Date(Date.now() + 60_000).toISOString());
  assert.equal((await restarted.getPendingAction(7, action.id)).status, 'processing');
  await restarted.recoverPendingActions(7, new Date(Date.now() + 60_000).toISOString());
  const recovered = await restarted.getPendingAction(7, action.id);
  assert.equal(recovered.status, 'unknown');
  assert.equal(recovered.executionParams.to, 'reviewed@example.test');
  assert.equal(await restarted.transitionPendingAction(7, action.id, 'pending', 'processing'), null);
  assert.equal(statSync(f.actions).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(f.dir), ['actions.json'], 'atomic writes leave no intermediate state');
});

test('brief attempts survive restart, unknown history survives the next day, and old receipts cannot overwrite today', async t => {
  const f = files(t);
  const makeStore = () => createJsonFileBriefStore(f.prefs, f.digests, f.wrapups);
  const store = makeStore();
  const first = { id: 'first', date: '2026-12-02', status: 'building', updatedAt: '2026-12-02T09:00:00Z' };
  assert.equal(await store.claimBriefAttempt(7, first, '2026-12-02T08:50:00Z'), true);
  assert.equal(await store.saveBriefAttemptDigest(7, 'first', { title: 'Wednesday' }), true);
  await store.transitionBriefAttempt(7, 'first', 'building', 'sending');
  const restarted = makeStore();
  await restarted.recoverBriefAttempt(7, '2026-12-02T09:15:00Z');
  assert.equal((await restarted.getPrefs(7)).briefAttempt.status, 'unknown');
  const second = { id: 'second', date: '2026-12-03', status: 'building', updatedAt: '2026-12-03T09:00:00Z' };
  assert.equal(await restarted.claimBriefAttempt(7, second, '2026-12-03T08:50:00Z'), true);
  assert.equal(await restarted.saveBriefAttemptDigest(7, 'second', { title: 'Thursday' }), true);
  assert.equal(await restarted.saveBriefAttemptDigest(7, 'first', { title: 'Stale Wednesday' }), false);
  assert.equal(await restarted.transitionBriefAttempt(7, 'second', 'building', 'complete'), true);
  assert.equal(await restarted.transitionBriefAttempt(99, 'first', 'unknown', 'complete'), false);
  assert.equal(await restarted.transitionBriefAttempt(7, 'first', 'unknown', 'complete', { receipt: 'late' }), true);
  const saved = await makeStore().getPrefs(7);
  assert.equal(saved.lastSentDate, '2026-12-03');
  assert.equal(saved.briefAttempt.previousUnconfirmed[0].receipt, 'late');
  assert.equal((await makeStore().getDigest(7)).title, 'Thursday');
});

test('corrupt local execution records fail closed instead of dropping claims', async t => {
  const f = files(t);
  writeFileSync(f.actions, '{truncated');
  writeFileSync(f.prefs, '{truncated');
  await assert.rejects(createJsonFilePendingActionStore(f.actions).createPendingAction(7, 'add_task', {}), SyntaxError);
  await assert.rejects(createJsonFileBriefStore(f.prefs, f.digests, f.wrapups).claimBriefAttempt(7, { id: 'a', date: '2026-12-03' }), SyntaxError);
});
