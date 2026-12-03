import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkVerifiedIdentity, recentlyAuthenticated } from '../lib/identityLink.js';
import { createInMemoryUserStore } from '../services/stores/userStore.js';

test('linking requires verified Google ownership and recent authentication', async () => {
  const store = createInMemoryUserStore();
  const user = await store.createUser({ username: 'owner', passwordHash: 'synthetic' });
  const input = { userId: user.id, authTime: Math.floor(Date.now()/1000), expectedGoogleId: null, profile: { id: 'google-owner', email: 'Verified@Example.test', verified_email: true } };
  await assert.rejects(linkVerifiedIdentity({ ...input, authTime: input.authTime - 301 }, store), /Sign in again/);
  await assert.rejects(linkVerifiedIdentity({ ...input, profile: { ...input.profile, verified_email: false } }, store), /not verified/);
  await linkVerifiedIdentity(input, store);
  assert.equal((await store.findById(user.id)).googleId, 'google-owner');
  assert.equal((await store.findById(user.id)).email, 'verified@example.test');
  assert.equal(recentlyAuthenticated(input.authTime + 1), false);
});
test('an identity cannot be linked to two accounts or changed concurrently', async () => {
  const store = createInMemoryUserStore();
  const a = await store.createUser({ username: 'alice', passwordHash: 'h' });
  const b = await store.createUser({ username: 'bob', passwordHash: 'h' });
  const input = { userId: a.id, expectedGoogleId: null, authTime: Math.floor(Date.now()/1000), profile: { id: 'google-a', email: 'a@example.test', verified_email: true } };
  const results = await Promise.allSettled([linkVerifiedIdentity(input, store), linkVerifiedIdentity({ ...input, profile: { ...input.profile, id: 'other-id' } }, store)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(linkVerifiedIdentity({ ...input, userId: b.id }, store), /already linked/);
  assert.equal((await store.findById(b.id)).googleId, null);
  await linkVerifiedIdentity({ ...input, expectedGoogleId: 'google-a' }, store);
});

test('concurrent Google account creation cannot duplicate an identity in the development store', async () => {
  const store = createInMemoryUserStore();
  const profile = { email: 'same@example.test', googleId: 'same-google-id' };
  const results = await Promise.allSettled([
    store.createGoogleUser({ ...profile, username: 'first' }),
    store.createGoogleUser({ ...profile, username: 'second' }),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await store.listUsers()).length, 1);
  await assert.rejects(store.createGoogleUser({ username: 'third', email: 'SAME@EXAMPLE.TEST', googleId: 'different-google-id' }), /already linked/);
});
