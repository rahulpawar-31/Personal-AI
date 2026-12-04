import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { createPostgresAccessStore, InvalidInvite } from '../services/stores/accessStore.js';
import { createPostgresUserStore } from '../services/stores/userStore.js';
import { createAccessService } from '../services/access.js';
import { initDB, getPool, dbDeleteUser } from '../services/db.js';

const connection = process.env.TEST_ACCESS_DATABASE_URL;
test('PostgreSQL invitation transactions and deletion lifecycle', { skip: !connection }, async (t) => {
  const url = new URL(connection);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'Integration tests require a local, disposable database');
  const schema = `access_test_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: connection, ssl: false });
  await admin.query(`CREATE SCHEMA ${schema}`);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const saved = { DATABASE_URL: process.env.DATABASE_URL, DATABASE_SSL: process.env.DATABASE_SSL, NODE_ENV: process.env.NODE_ENV };
  Object.assign(process.env, { DATABASE_URL: url.href, DATABASE_SSL: 'false', NODE_ENV: 'test' });
  t.after(async () => {
    await getPool()?.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await initDB();
  const pool = getPool();
  const users = createPostgresUserStore(pool);
  const owner = await users.createUser({ username: 'owner', email: 'owner@example.test', passwordHash: 'synthetic' });
  const store = createPostgresAccessStore(pool);
  let time = Date.now();
  const service = createAccessService({ store, findByEmail: (email) => users.findByEmail(email), now: () => time, owner: () => 'owner' });

  await t.test('concurrent redemption has one winner and cannot promote the account', async () => {
    const invitation = await service.invite({ email: 'race@example.test', goal: 'code' }, owner.id);
    const results = await Promise.allSettled(
      ['race_a', 'race_b'].map((username) => service.redeem({ token: invitation.token, username, password: 'Synthetic-password-123' }))
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok(results.find((r) => r.status === 'rejected').reason instanceof InvalidInvite);
    const rows = (await pool.query('SELECT * FROM users WHERE email=$1', ['race@example.test'])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].is_admin, false);
    const stored = (await pool.query('SELECT token_hash FROM signup_invites WHERE id=$1', [invitation.id])).rows[0];
    assert.notEqual(stored.token_hash, invitation.token);
    assert.match(stored.token_hash, /^[a-f0-9]{64}$/);
    const { loginUser } = await import('../services/users.js');
    const member = await loginUser(rows[0].username, 'Synthetic-password-123');
    assert.equal(member.isAdmin, false);
    await pool.query("UPDATE users SET password_hash=$1,is_admin=TRUE,role='developer' WHERE id=$2", [rows[0].password_hash, owner.id]);
    const signedInOwner = await loginUser('owner', 'Synthetic-password-123');
    assert.equal(signedInOwner.isAdmin, true);
    assert.equal(signedInOwner.role, 'developer');
  });
  await t.test('a failed user insert rolls back consumption so the corrected username can be used', async () => {
    await users.createUser({ username: 'taken_name', email: 'taken@example.test', passwordHash: 'synthetic' });
    const invitation = await service.invite({ email: 'correct@example.test', goal: 'tasks' }, owner.id);
    await assert.rejects(
      service.redeem({ token: invitation.token, username: 'taken_name', password: 'Synthetic-password-123' }),
      (error) => error.code === '23505'
    );
    assert.ok(await service.inspect(invitation.token));
    const result = await service.redeem({ token: invitation.token, username: 'corrected_name', password: 'Synthetic-password-123' });
    assert.equal(result.user.email, 'correct@example.test');
  });
  await t.test('simultaneous replacements leave exactly one usable invitation', async () => {
    const invitations = await Promise.all([
      service.invite({ email: 'replace@example.test', goal: 'email' }, owner.id),
      service.invite({ email: 'replace@example.test', goal: 'code' }, owner.id),
    ]);
    const checks = await Promise.allSettled(invitations.map((invitation) => service.inspect(invitation.token)));
    assert.equal(checks.filter((r) => r.status === 'fulfilled').length, 1);
  });
  await t.test('replacement and redemption serialize for the same email', async () => {
    const invitation = await service.invite({ email: 'compete@example.test', goal: 'email' }, owner.id);
    await Promise.allSettled([
      service.redeem({ token: invitation.token, username: 'compete_user', password: 'Synthetic-password-123' }),
      service.invite({ email: 'compete@example.test', goal: 'email' }, owner.id),
    ]);
    const count = Number((await pool.query('SELECT COUNT(*) FROM users WHERE email=$1', ['compete@example.test'])).rows[0].count);
    const usable = Number(
      (
        await pool.query('SELECT COUNT(*) FROM signup_invites WHERE email=$1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>$2', [
          'compete@example.test',
          new Date(time),
        ])
      ).rows[0].count
    );
    assert.ok((count === 0 && usable === 1) || (count === 1 && usable === 0));
  });
  await t.test('revocation and expiry reject redemption', async () => {
    const revoked = await service.invite({ email: 'revoked@example.test', goal: 'email' }, owner.id);
    await service.revoke(revoked.id);
    await assert.rejects(service.inspect(revoked.token), InvalidInvite);
    const expired = await service.invite({ email: 'expired@example.test', goal: 'email' }, owner.id);
    time += 7 * 86400000;
    await assert.rejects(service.inspect(expired.token), InvalidInvite);
    time -= 7 * 86400000;
  });
  await t.test('account deletion removes access data, and a failed cleanup rolls back deletion', async () => {
    await service.request({ email: 'remove@example.test', goal: 'email' });
    const invitation = await service.invite({ email: 'remove@example.test', goal: 'email' }, owner.id);
    const { user } = await service.redeem({ token: invitation.token, username: 'remove_user', password: 'Synthetic-password-123' });
    await pool.query("CREATE FUNCTION deny_access_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic cleanup failure'; END $$");
    await pool.query('CREATE TRIGGER deny_access_delete BEFORE DELETE ON access_requests FOR EACH ROW EXECUTE FUNCTION deny_access_delete()');
    await assert.rejects(dbDeleteUser(user.id));
    assert.ok(await users.findById(user.id));
    assert.equal(Number((await pool.query('SELECT COUNT(*) FROM signup_invites WHERE email=$1', ['remove@example.test'])).rows[0].count), 1);
    await pool.query('DROP TRIGGER deny_access_delete ON access_requests');
    await dbDeleteUser(user.id);
    assert.equal(await users.findById(user.id), null);
    for (const table of ['access_requests', 'signup_invites'])
      assert.equal(Number((await pool.query(`SELECT COUNT(*) FROM ${table} WHERE email=$1`, ['remove@example.test'])).rows[0].count), 0);
    await assert.rejects(service.inspect(invitation.token), InvalidInvite);
  });
});
