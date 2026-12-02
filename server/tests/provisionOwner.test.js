import { test } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { provisionOwner } from '../lib/provisionOwner.js';
import { createInMemoryUserStore } from '../services/stores/userStore.js';

test('out-of-band provisioning stores a hash and creates an admin, then refuses reuse', async () => {
  const store = createInMemoryUserStore();
  const input = { username: ' OWNER ', password: 'test-owner-password', email: 'owner@example.test' };
  const result = await provisionOwner(input, store);
  const user = await store.findByUsername('owner');
  assert.equal(user.isAdmin, true);
  assert.equal(await bcrypt.compare(input.password, user.passwordHash), true);
  assert.equal(JSON.stringify(result).includes('password'), false);
  await assert.rejects(provisionOwner({ ...input, password: 'replacement-password' }, store), /already exists/);
  assert.equal((await store.findByUsername('owner')).passwordHash, user.passwordHash);
});

test('invalid initial provisioning does not create an account', async () => {
  const store = createInMemoryUserStore();
  for (const input of [{ username: '', password: 'test-owner-password' }, { username: 'owner', password: 'short' }]) {
    await assert.rejects(provisionOwner(input, store));
  }
  assert.deepEqual(await store.listUsers(), []);
});
