import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'run-due-briefs-test-secret-32-characters-long';

const { runDueBriefs } = await import('../lib/digest.js');
const { createInMemoryBriefStore } = await import('../services/stores/briefStore.js');

// Fake collaborators: a real in-memory store for settings and the claim guard,
// and a recording stand-in for the (slow, networked) digest run.
function setup({ users, prefs = {}, failFor = [] }) {
  const store = createInMemoryBriefStore();
  const ran = [];
  const delivered = [];
  const ready = (async () => {
    for (const [id, patch] of Object.entries(prefs)) await store.savePrefs(Number(id), patch);
  })();
  const deps = {
    listUsers: async () => { await ready; return users; },
    listPrefs: async () => { await ready; return store.listPrefs(); },
    claim:     (...args) => store.claimBriefAttempt(...args),
    transition: (...args) => store.transitionBriefAttempt(...args),
    recover: (...args) => store.recoverBriefAttempt(...args),
    save: (...args) => store.saveBriefAttemptDigest(...args),
    prepare: async id => ({ id }),
    send: async (_digest, creds) => { delivered.push(creds.id); return `receipt-${creds.id}`; },
    run: async (id, opts) => {
      if (failFor.includes(id)) throw new Error('boom');
      ran.push({ id, ...opts });
      return { generatedAt: NINE_FIFTEEN_UTC.toISOString() };
    },
  };
  return { deps, ran, delivered, store };
}

const NINE_FIFTEEN_UTC = new Date('2026-10-28T09:15:00Z');

test('each user is sent a brief at their own local time', async () => {
  const { deps, ran } = setup({
    users: [{ id: 1 }, { id: 2 }],
    prefs: { 1: { timezone: 'UTC' }, 2: { timezone: 'America/New_York' } }, // 09:15 and 05:15 local
  });
  const sent = await runDueBriefs({ now: NINE_FIFTEEN_UTC, deps });
  assert.deepEqual(sent, [1]);
  assert.deepEqual(ran.map(r => r.id), [1]);
});

test('a user with no saved settings is included (defaults to 09:00 in the server timezone)', async () => {
  process.env.USER_TIMEZONE = 'UTC';
  try {
    const { deps, ran } = setup({ users: [{ id: 7 }] });
    await runDueBriefs({ now: NINE_FIFTEEN_UTC, deps });
    assert.deepEqual(ran.map(r => r.id), [7], 'someone who never opened Settings still gets a brief');
  } finally {
    delete process.env.USER_TIMEZONE;
  }
});

test('the brief goes to Slack only for users whose channel is Slack', async () => {
  const { deps, ran, delivered } = setup({
    users: [{ id: 1 }, { id: 2 }],
    prefs: { 1: { timezone: 'UTC', channel: 'slack' }, 2: { timezone: 'UTC', channel: 'app' } },
  });
  await runDueBriefs({ now: NINE_FIFTEEN_UTC, deps });
  assert.equal(ran.find(r => r.id === 1).sendToSlack, false, 'generation never sends before delivery is durably claimed');
  assert.equal(ran.find(r => r.id === 2).sendToSlack, false);
  assert.deepEqual(delivered, [1]);
});

test('a user who turned the brief off, or an inactive account, gets nothing', async () => {
  const { deps, ran } = setup({
    users: [{ id: 1 }, { id: 2, isActive: false }],
    prefs: { 1: { timezone: 'UTC', enabled: false }, 2: { timezone: 'UTC' } },
  });
  const sent = await runDueBriefs({ now: NINE_FIFTEEN_UTC, deps });
  assert.deepEqual(sent, []);
  assert.deepEqual(ran, []);
});

test('a second tick the same local day does not send again, even from a fresh run', async () => {
  const { deps, ran } = setup({ users: [{ id: 1 }], prefs: { 1: { timezone: 'UTC' } } });
  await runDueBriefs({ now: NINE_FIFTEEN_UTC, deps });
  await runDueBriefs({ now: new Date('2026-10-28T09:20:00Z'), deps });
  await runDueBriefs({ now: new Date('2026-10-28T10:00:00Z'), deps });
  assert.equal(ran.length, 1);
  await runDueBriefs({ now: new Date('2026-10-29T09:05:00Z'), deps });
  assert.equal(ran.length, 2, 'the next day sends again');
});

test('two overlapping ticks send one brief, not two', async () => {
  const { deps, ran } = setup({ users: [{ id: 1 }], prefs: { 1: { timezone: 'UTC' } } });
  await Promise.all([
    runDueBriefs({ now: NINE_FIFTEEN_UTC, deps }),
    runDueBriefs({ now: NINE_FIFTEEN_UTC, deps }),
  ]);
  assert.equal(ran.length, 1);
});

test('one user\'s failure does not stop the others', async () => {
  const { deps, ran } = setup({
    users: [{ id: 1 }, { id: 2 }],
    prefs: { 1: { timezone: 'UTC' }, 2: { timezone: 'UTC' } },
    failFor: [1],
  });
  const sent = await runDueBriefs({ now: NINE_FIFTEEN_UTC, deps });
  assert.deepEqual(sent, [2], 'only confirmed completed briefs count as sent');
  assert.deepEqual(ran.map(r => r.id), [2]);
});

test('a build failure is not marked sent and retries on the next tick', async () => {
  const failures = [1];
  const { deps, delivered, store } = setup({ users: [{ id: 1 }], prefs: { 1: { timezone: 'UTC' } }, failFor: failures });
  assert.deepEqual(await runDueBriefs({ now: NINE_FIFTEEN_UTC, deps }), []);
  const failed = await store.getPrefs(1);
  assert.equal(failed.lastSentDate, null);
  assert.equal(failed.briefAttempt.status, 'retryable_error');
  failures.length = 0;
  assert.deepEqual(await runDueBriefs({ now: new Date('2026-10-28T09:20:00Z'), deps }), [1]);
  assert.deepEqual(delivered, [1]);
  assert.equal((await store.getPrefs(1)).lastSentDate, '2026-10-28');
});

test('missing Slack credentials fail before delivery and remain safe to retry', async () => {
  const { deps, delivered, store } = setup({ users: [{ id: 1 }], prefs: { 1: { timezone: 'UTC' } } });
  const prepare = deps.prepare;
  deps.prepare = async () => { throw new Error('Slack missing'); };
  await runDueBriefs({ now: NINE_FIFTEEN_UTC, deps });
  assert.deepEqual(delivered, []);
  assert.equal((await store.getPrefs(1)).briefAttempt.status, 'retryable_error');
  deps.prepare = prepare;
  assert.deepEqual(await runDueBriefs({ now: new Date('2026-10-28T09:20:00Z'), deps }), [1]);
});

test('delivery without a receipt becomes unknown and is never sent again automatically', async () => {
  const { deps, store } = setup({ users: [{ id: 1 }], prefs: { 1: { timezone: 'UTC' } } });
  let sends = 0;
  deps.send = async () => { sends += 1; return null; };
  assert.deepEqual(await runDueBriefs({ now: NINE_FIFTEEN_UTC, deps }), []);
  await runDueBriefs({ now: new Date('2026-10-28T09:20:00Z'), deps });
  const row = await store.getPrefs(1);
  assert.equal(row.lastSentDate, null);
  assert.equal(row.briefAttempt.status, 'unknown');
  assert.equal(sends, 1);
});

test('reclaimed abandoned generation fences its old worker from saving or sending', async () => {
  const { deps, delivered, store } = setup({ users: [{ id: 1 }], prefs: { 1: { timezone: 'UTC' } } });
  let unblock, started;
  const began = new Promise(resolve => { started = resolve; });
  let builds = 0;
  deps.run = async () => {
    builds += 1;
    if (builds === 1) {
      started();
      return new Promise(resolve => { unblock = () => resolve({ title: 'Old digest' }); });
    }
    return { title: 'New digest' };
  };
  const first = runDueBriefs({ now: new Date('2026-10-28T09:00:00Z'), deps });
  await began;
  assert.deepEqual(await runDueBriefs({ now: new Date('2026-10-28T09:20:00Z'), deps }), [1]);
  unblock();
  assert.deepEqual(await first, []);
  assert.deepEqual(delivered, [1]);
  assert.equal((await store.getDigest(1)).title, 'New digest');
});

test('an abandoned sending attempt after restart becomes unknown and is not retried', async () => {
  const { deps, delivered, store } = setup({ users: [{ id: 1 }], prefs: { 1: { timezone: 'UTC' } } });
  await deps.listUsers();
  await store.claimBriefAttempt(1, { id: 'interrupted', date: '2026-10-28', status: 'building', updatedAt: '2026-10-28T09:00:00Z' }, '2026-10-28T08:50:00Z');
  await store.transitionBriefAttempt(1, 'interrupted', 'building', 'sending', { updatedAt: '2026-10-28T09:00:00Z' });
  assert.deepEqual(await runDueBriefs({ now: NINE_FIFTEEN_UTC, deps }), []);
  assert.equal((await store.getPrefs(1)).briefAttempt.status, 'unknown');
  assert.deepEqual(delivered, []);
});
