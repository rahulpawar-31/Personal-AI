import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import express from 'express';
import bcrypt from 'bcryptjs';
import { createInMemoryUserStore } from '../services/stores/userStore.js';
import { createJsonAccessStore, InvalidInvite } from '../services/stores/accessStore.js';
import { createAccessService } from '../services/access.js';
import { createAccessRouter, createAccessRequestLimiter } from '../routes/access.js';
import { createAuthGuards } from '../middleware/auth.js';
import { signToken, verifyAccessToken } from '../services/users.js';

async function fixture(t, { finish } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'devos-beta-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'access.json');
  const users = createInMemoryUserStore();
  const owner = await users.createUser({ username: 'owner', email: 'owner@example.test', passwordHash: 'test-only' });
  await users.setAdmin(owner.id, true);
  const member = await users.createUser({ username: 'member', email: 'member@example.test', passwordHash: 'test-only' });
  let time = Date.now();
  const store = createJsonAccessStore(file, users);
  const service = createAccessService({ store, findByEmail: (email) => users.findByEmail(email), owner: () => 'owner', now: () => time });
  const guards = createAuthGuards({ findUser: (id) => users.findById(id), isAdmin: (id) => users.isAdmin(id) });
  const app = express()
    .use(express.json())
    .use(createAccessRouter({ service, ...guards, limiter: createAccessRequestLimiter(), finish: finish || (async (res, user) => signToken(user)) }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      })
  );
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (url, { body, account, ...options } = {}) =>
    fetch(base + url, {
      ...options,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(account ? { Authorization: `Bearer ${signToken(account)}` } : {}) },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
  return {
    request,
    users,
    owner,
    member,
    service,
    store,
    file,
    advance: (ms) => {
      time += ms;
    },
  };
}

test('private beta requests create no account, deduplicate normalized emails and expose no account existence', async (t) => {
  const f = await fixture(t);
  const first = await f.request('/api/auth/access-requests', { body: { email: ' New@Example.test ', goal: 'code' } });
  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { ok: true });
  assert.equal((await f.request('/api/auth/access-requests', { body: { email: 'new@example.test', goal: 'tasks' } })).status, 202);
  assert.equal((await f.request('/api/auth/access-requests', { body: { email: 'member@example.test', goal: 'email' } })).status, 202);
  assert.equal((await f.users.listUsers()).length, 2);
  const data = await f.service.list();
  assert.equal(data.requests.length, 1);
  assert.equal(data.requests[0].email, 'new@example.test');
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
});

test('only current admins can inspect requests or issue/revoke invites', async (t) => {
  const f = await fixture(t);
  for (const [path, body] of [
    ['/api/admin/access', null],
    ['/api/admin/invites', { email: 'new@example.test', goal: 'email' }],
  ]) {
    assert.equal((await f.request(path, body ? { body } : {})).status, 401);
    assert.equal((await f.request(path, { account: f.member, ...(body ? { body } : {}) })).status, 403);
  }
  assert.equal((await f.request('/api/admin/access', { account: f.owner })).status, 200);
  await f.users.setAdmin(f.owner.id, false);
  assert.equal((await f.request('/api/admin/invites', { account: f.owner, body: { email: 'new@example.test', goal: 'email' } })).status, 403);
});

test('an invite is masked on inspection, binds the email, creates no admin and is consumed once', async (t) => {
  const f = await fixture(t);
  const created = await f.request('/api/admin/invites', { account: f.owner, body: { email: 'New@Example.test', goal: 'code' } });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const invite = await created.json();
  assert.match(invite.token, /^[a-f0-9]{64}$/);
  assert.equal(fs.readFileSync(f.file, 'utf8').includes(invite.token), false);
  const inspected = await f.request('/api/auth/invites/inspect', { body: { token: invite.token } });
  const preview = await inspected.json();
  assert.equal(preview.emailHint, 'n***@example.test');
  assert.equal(preview.email, undefined);
  const input = { token: invite.token, username: 'new_person', password: 'New-user-password-123' };
  assert.equal((await f.request('/api/auth/invites/redeem', { body: { ...input, email: 'attacker@example.test', isAdmin: true } })).status, 400);
  const response = await f.request('/api/auth/invites/redeem', { body: input });
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.equal(session.user.email, 'new@example.test');
  assert.equal(session.goal, 'code');
  assert.equal(await f.users.isAdmin(session.user.id), false);
  assert.equal(verifyAccessToken(session.token).userId, session.user.id);
  assert.equal(await bcrypt.compare(input.password, (await f.users.findByUsername('new_person')).passwordHash), true);
  assert.equal((await f.request('/api/auth/invites/redeem', { body: { ...input, username: 'another_person' } })).status, 410);
  assert.equal((await f.request('/api/auth/invites/inspect', { body: { token: invite.token } })).status, 410);
  const list = await f.service.list();
  assert.equal(JSON.stringify(list).includes(invite.token), false);
  assert.equal(JSON.stringify(list).includes('"hash"'), false);
});

test('concurrent redemption of one invitation has one winner', async (t) => {
  const f = await fixture(t);
  const invite = await f.service.invite({ email: 'race@example.test', goal: 'email' }, f.owner.id);
  const results = await Promise.all(
    ['first_person', 'second_person'].map((username) =>
      f.request('/api/auth/invites/redeem', { body: { token: invite.token, username, password: 'Synthetic-password-123' } })
    )
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 410]);
  assert.equal((await f.users.listUsers()).filter((u) => u.email === 'race@example.test').length, 1);
});

test('expired, revoked and replaced invitations cannot create accounts; the owner name stays reserved', async (t) => {
  const f = await fixture(t);
  const old = await f.service.invite({ email: 'person@example.test', goal: 'email' }, f.owner.id);
  const replacement = await f.service.invite({ email: 'person@example.test', goal: 'tasks' }, f.owner.id);
  await assert.rejects(f.service.inspect(old.token), InvalidInvite);
  await assert.rejects(f.service.redeem({ token: replacement.token, username: 'OWNER', password: 'Synthetic-password-123' }), /reserved/);
  assert.ok(await f.service.inspect(replacement.token));
  await f.service.revoke(replacement.id);
  await assert.rejects(f.service.inspect(replacement.token), InvalidInvite);
  const expiring = await f.service.invite({ email: 'later@example.test', goal: 'email' }, f.owner.id);
  f.advance(7 * 86400000);
  await assert.rejects(f.service.inspect(expiring.token), InvalidInvite);
  assert.equal((await f.users.listUsers()).length, 2);
});

test('invalid requests and password limits do not consume a valid invitation', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/auth/access-requests', { body: { email: 'a@example.test\r\nInjected', goal: 'code' } })).status, 400);
  assert.equal((await f.request('/api/auth/access-requests', { body: { email: 'new@example.test', goal: 'unknown' } })).status, 400);
  const invitation = await f.service.invite({ email: 'valid@example.test', goal: 'email' }, f.owner.id);
  await assert.rejects(f.service.redeem({ token: invitation.token, username: 'valid_user', password: '😀'.repeat(20) }), /too long/);
  assert.ok(await f.service.inspect(invitation.token));
});

test('successful account creation followed by session failure tells the user to sign in without replaying registration', async (t) => {
  const f = await fixture(t, {
    finish: async () => {
      throw new Error('synthetic private database detail');
    },
  });
  const invite = await f.service.invite({ email: 'session@example.test', goal: 'email' }, f.owner.id);
  const response = await f.request('/api/auth/invites/redeem', { body: { token: invite.token, username: 'session_user', password: 'Synthetic-password-123' } });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, 'ACCOUNT_CREATED_SIGN_IN_REQUIRED');
  assert.doesNotMatch(JSON.stringify(body), /private database/);
  assert.ok(await f.users.findByUsername('session_user'));
  await assert.rejects(f.service.inspect(invite.token), InvalidInvite);
});

test('access requests are rate limited independently of sign in', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 5; i++)
    assert.equal((await f.request('/api/auth/access-requests', { body: { email: `person${i}@example.test`, goal: 'email' } })).status, 202);
  assert.equal((await f.request('/api/auth/access-requests', { body: { email: 'last@example.test', goal: 'email' } })).status, 429);
  assert.equal((await f.request('/api/auth/config')).status, 200);
});

test('a corrupt development access file fails closed', async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(f.file, 'not json');
  const response = await f.request('/api/admin/access', { account: f.owner });
  assert.equal(response.status, 503);
  assert.doesNotMatch(JSON.stringify(await response.json()), /JSON|Unexpected|not json/);
});
