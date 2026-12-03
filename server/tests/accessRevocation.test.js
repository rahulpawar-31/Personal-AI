import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthGuards } from '../middleware/auth.js';
import { signToken, applyPasswordChange } from '../services/users.js';
import { createInMemoryUserStore } from '../services/stores/userStore.js';

async function call(guard, token) {
  const out = { status: null, passed: false };
  const res = { status(n) { out.status = n; return this; }, json() {} };
  await guard({ headers: { authorization: `Bearer ${token}` } }, res, () => { out.passed = true; });
  return out;
}

test('logout, password changes and account deletion revoke existing access on ordinary and admin routes', async () => {
  const store = createInMemoryUserStore();
  const user = await store.createUser({ username: 'owner', passwordHash: 'synthetic' });
  const guards = createAuthGuards({ findUser: id => store.findById(id), isAdmin: async () => true });
  for (const guard of Object.values(guards)) {
    const token = signToken(await store.findById(user.id));
    assert.equal((await call(guard, token)).passed, true);
    await store.bumpTokenVersion(user.id); // logout uses this same store primitive
    assert.equal((await call(guard, token)).status, 401);
    const afterLogout = signToken(await store.findById(user.id));
    await applyPasswordChange(user.id, 'new-synthetic-hash', {
      endSessions: id => store.bumpTokenVersion(id), saveHash: (id, hash) => store.updatePasswordHash(id, hash),
    });
    assert.equal((await call(guard, afterLogout)).status, 401);
  }
  const current = signToken(await store.findById(user.id));
  await store.deleteUser(user.id);
  for (const guard of Object.values(guards)) assert.equal((await call(guard, current)).status, 401);
});

test('inactive accounts and datastore failures fail closed without falling through', async () => {
  const token = signToken({ id: 7, username: 'owner' });
  for (const row of [{ id: 7, isActive: false }, { id: 7, is_active: false }, null]) {
    const guards = createAuthGuards({ findUser: async () => row, isAdmin: async () => true });
    for (const guard of Object.values(guards)) assert.deepEqual(await call(guard, token), { status: 401, passed: false });
  }
  const guards = createAuthGuards({ findUser: async () => { throw new Error('synthetic database failure'); } });
  for (const guard of Object.values(guards)) assert.deepEqual(await call(guard, token), { status: 503, passed: false });
  const { requireAdmin } = createAuthGuards({ findUser: async () => ({ id: 7 }), isAdmin: async () => { throw new Error('failure'); } });
  assert.equal((await call(requireAdmin, token)).status, 503);
});
