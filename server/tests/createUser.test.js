import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSignupAllowed, createUser } from '../services/users.js';

test('public signup accepts ordinary names but reserves the provisioned owner name', () => {
  for (const name of ['owner', 'Owner', ' OWNER ']) assert.equal(isSignupAllowed(name, 'owner'), false);
  for (const name of ['stranger', 'new_user']) assert.equal(isSignupAllowed(name, 'owner'), true);
  assert.equal(isSignupAllowed('new_user', undefined), true);
});

test('owner name and overlong bcrypt passwords fail before account creation', async () => {
  const previous = process.env.OWNER_USERNAME;
  process.env.OWNER_USERNAME = 'owner';
  try {
    await assert.rejects(createUser('OWNER', 'Synthetic-password-123', 'owner@example.test'), /reserved/);
    await assert.rejects(createUser('new_user', '😀'.repeat(20), 'new@example.test'), /72 bytes/);
    await assert.rejects(createUser(42, 'Synthetic-password-123'), /Username is required/);
    await assert.rejects(createUser('new_user', 42), /Password cannot be blank/);
  } finally {
    if (previous === undefined) delete process.env.OWNER_USERNAME;
    else process.env.OWNER_USERNAME = previous;
  }
});
