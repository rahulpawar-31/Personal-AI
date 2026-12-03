import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRefreshSessions, REFRESH_LIFETIME_MS } from '../services/refreshSessions.js';
import { createInMemoryRefreshSessionStore } from '../services/stores/refreshSessionStore.js';

function fixture() {
  let time = 1800000000000;
  const store = createInMemoryRefreshSessionStore();
  return { store, sessions: createRefreshSessions({ store, now: () => time }), advance: ms => { time += ms; } };
}
test('only hashed single-use refresh credentials are stored, with a fixed family lifetime', async () => {
  const f = fixture();
  const first = await f.sessions.issue(7, 3);
  const digest = crypto.createHash('sha256').update(first.token).digest('hex');
  assert.equal(await f.store.get(first.token), null);
  const row = await f.store.get(digest);
  assert.equal(row.userId, 7);
  assert.equal(row.version, 3);
  assert.equal(JSON.stringify(row).includes(first.token), false);
  f.advance(6000);
  const next = await f.sessions.rotate(first.token);
  assert.equal(next.status, 'ok');
  assert.notEqual(next.token, first.token);
  assert.equal(next.expiresAt, first.expiresAt);
  f.advance(6000);
  assert.equal((await f.sessions.rotate(first.token)).status, 'reused');
  assert.equal((await f.sessions.find(next.token)).family, row.family);
});
test('concurrent refresh has one winner and a retry response without reissuing the old credential', async () => {
  const f = fixture();
  const first = await f.sessions.issue(7, 0);
  const out = await Promise.all([f.sessions.rotate(first.token), f.sessions.rotate(first.token)]);
  assert.deepEqual(out.map(r => r.status).sort(), ['concurrent', 'ok']);
  assert.equal(out.find(r => r.status === 'concurrent').token, undefined);
});
test('expired, malformed and legacy credentials fail closed, and storage failures propagate', async () => {
  const f = fixture();
  const issued = await f.sessions.issue(7, 0);
  for (const token of [null, '', 'old.signed.jwt', 'x'.repeat(64)]) assert.equal(await f.sessions.find(token), null);
  f.advance(REFRESH_LIFETIME_MS);
  assert.equal((await f.sessions.rotate(issued.token)).status, 'invalid');
  const sessions = createRefreshSessions({ store: { get: async () => { throw new Error('datastore down'); } } });
  await assert.rejects(sessions.find(issued.token), /datastore down/);
});
