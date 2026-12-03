import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createGoogleTokenStore } from '../services/stores/googleTokenStore.js';
import { createCipher } from '../services/encryption.js';
import { saveTokens } from '../services/auth.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'devos-google-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokensDir = path.join(dir, 'tokens');
  const legacyFile = path.join(dir, 'tokens.json');
  const cipher = createCipher({ secret: 'synthetic-test-only-google-token-secret' });
  const rows = new Map();
  let fail = false;
  const persistence = {
    get: async id => rows.has(id) ? cipher.decrypt(rows.get(id)) : null,
    set: async (id, value) => { if (fail) throw new Error('storage unavailable'); rows.set(id, cipher.encrypt(value)); },
    delete: async id => rows.delete(id),
    listIds: async () => [...rows.keys()],
  };
  const store = () => createGoogleTokenStore({ persistence, tokensDir, legacyFile });
  return { store, rows, tokensDir, legacyFile, fail: () => { fail = true; } };
}

test('credentials survive restart encrypted without creating plaintext token files', async t => {
  const f = fixture(t);
  const store = f.store();
  await store.save(7, { refresh_token: 'synthetic-refresh-token', access_token: 'synthetic-access-token' });
  assert.doesNotMatch(f.rows.get('7'), /synthetic/);
  assert.equal(fs.existsSync(f.tokensDir), false);
  const restarted = f.store();
  await restarted.restore();
  assert.equal(restarted.isConnected(7), true);
  assert.deepEqual(restarted.connectedIds(), ['7']);
  assert.equal((await restarted.get(7)).refresh_token, 'synthetic-refresh-token');
});

test('partial refresh keeps the refresh token and cannot resurrect a disconnect', async t => {
  const f = fixture(t);
  const store = f.store();
  await store.save(7, { refresh_token: 'refresh', access_token: 'old' });
  const expectedGeneration = store.generation(7);
  await store.save(7, { access_token: 'new' }, { merge: true, expectedGeneration });
  assert.deepEqual(await store.get(7), { refresh_token: 'refresh', access_token: 'new' });
  await store.disconnect(7);
  await store.save(7, { access_token: 'late-refresh' }, { merge: true, expectedGeneration });
  assert.equal(store.isConnected(7), false);
  assert.equal(await store.get(7), null);
  assert.equal(f.rows.size, 0);
});

test('old per-user and single-user files migrate only after encrypted persistence succeeds', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.tokensDir);
  const file = path.join(f.tokensDir, '7.json');
  fs.writeFileSync(file, JSON.stringify({ refresh_token: 'legacy-per-user' }));
  fs.writeFileSync(f.legacyFile, JSON.stringify({ connectedUserId: 8, refresh_token: 'legacy-single' }));
  const store = f.store();
  await store.restore();
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(f.legacyFile), false);
  assert.equal((await store.get(7)).refresh_token, 'legacy-per-user');
  assert.equal((await store.get(8)).refresh_token, 'legacy-single');
  assert.equal(fs.statSync(f.tokensDir).mode & 0o777, 0o700);
});

test('failed migration retains restricted legacy files and does not claim a connection', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.tokensDir);
  const file = path.join(f.tokensDir, '7.json');
  fs.writeFileSync(file, JSON.stringify({ refresh_token: 'legacy' }), { mode: 0o644 });
  f.fail();
  const store = f.store();
  await assert.rejects(store.get(7), /unavailable/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(store.isConnected(7), false);
});

test('disconnect removes both legacy copies without affecting another account', async t => {
  const f = fixture(t);
  const store = f.store();
  await store.save(7, { refresh_token: 'a' });
  await store.save(8, { refresh_token: 'b' });
  fs.mkdirSync(f.tokensDir);
  fs.writeFileSync(path.join(f.tokensDir, '7.json'), '{}');
  fs.writeFileSync(f.legacyFile, JSON.stringify({ connectedUserId: 7, refresh_token: 'old-a' }));
  await store.disconnect(7);
  assert.equal(fs.existsSync(f.legacyFile), false);
  assert.equal(fs.existsSync(path.join(f.tokensDir, '7.json')), false);
  assert.equal(store.isConnected(8), true);
  assert.throws(() => store.get('../other-user'), /Invalid/);
});

test('a refresh from an older client cannot replace a newly connected grant', async t => {
  const store = fixture(t).store();
  await store.save(7, { refresh_token: 'old-grant' });
  const expectedGeneration = store.generation(7);
  await store.save(7, { refresh_token: 'new-grant' });
  await store.save(7, { refresh_token: 'old-grant', access_token: 'late-old-access' }, { merge: true, expectedGeneration });
  assert.deepEqual(await store.get(7), { refresh_token: 'new-grant' });
});

test('incremental consent for the same identity preserves its refresh credential', async t => {
  const store = fixture(t).store();
  await store.save(7, { refresh_token: 'same-identity-refresh', access_token: 'old-access' });
  await saveTokens({ access_token: 'new-access' }, 7, { store });
  assert.deepEqual(await store.get(7), { refresh_token: 'same-identity-refresh', access_token: 'new-access' });
});

test('replacing a Google identity discards its old refresh credential and stale refreshes', async t => {
  const f = fixture(t);
  const store = f.store();
  await store.save(7, { refresh_token: 'old-identity-refresh', access_token: 'old-access', scope: 'old-scope' });
  const expectedGeneration = store.generation(7);
  await saveTokens({ access_token: 'different-identity-access' }, 7, { replace: true, store });
  await store.save(7, { access_token: 'late-old-access', refresh_token: 'old-identity-refresh' }, { merge: true, expectedGeneration });
  assert.deepEqual(await store.get(7), { access_token: 'different-identity-access' });
  assert.deepEqual(await f.store().get(7), { access_token: 'different-identity-access' });
});
