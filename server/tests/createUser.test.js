import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSignupAllowed, createUser } from '../services/users.js';

test('single-owner signup refuses even the configured owner name', () => {
  for (const name of ['owner', 'Owner', ' OWNER ', 'stranger']) {
    assert.equal(isSignupAllowed(name, 'owner', { NODE_ENV: 'test' }), false);
    assert.equal(isSignupAllowed(name, '', { NODE_ENV: 'production' }), false);
  }
});

test('development signup remains open only without an owner', () => {
  assert.equal(isSignupAllowed('anyone', undefined, { NODE_ENV: 'test' }), true);
  assert.equal(isSignupAllowed('anyone', '', {}), true);
});

test('createUser rejects a non-owner signup before touching the store', async () => {
  const prev = process.env.OWNER_USERNAME;
  process.env.OWNER_USERNAME = 'Owner';
  try {
    await assert.rejects(
      () => createUser('stranger', 'password123', 'x@example.com'),
      /invite-only/
    );
  } finally {
    if (prev === undefined) delete process.env.OWNER_USERNAME;
    else process.env.OWNER_USERNAME = prev;
  }
});

test('production cannot bootstrap by registering the owner or omitting OWNER_USERNAME', async () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, OWNER_USERNAME: process.env.OWNER_USERNAME };
  try {
    process.env.NODE_ENV = 'production';
    for (const owner of ['owner', '']) {
      process.env.OWNER_USERNAME = owner;
      await assert.rejects(createUser('owner', 'password123', 'owner@example.test'), /invite-only/);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
