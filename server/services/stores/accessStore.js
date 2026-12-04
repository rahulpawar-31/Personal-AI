import fs from 'node:fs';
import crypto from 'node:crypto';

export const ACCESS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS access_requests (
    id UUID PRIMARY KEY, email TEXT UNIQUE NOT NULL, goal TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS signup_invites (
    id UUID PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, email TEXT NOT NULL,
    goal TEXT NOT NULL, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ
  )`,
  'CREATE INDEX IF NOT EXISTS signup_invites_email ON signup_invites(email)',
];
const requestColumns = 'id,email,goal,status,created_at AS "createdAt"';
const inviteColumns = 'id,email,goal,created_at AS "createdAt",expires_at AS "expiresAt",used_at AS "usedAt",revoked_at AS "revokedAt"';
const usable = (row, now) => row && !row.usedAt && !row.revokedAt && new Date(row.expiresAt).getTime() > now;
export class InvalidInvite extends Error {
  constructor() {
    super('This invite has expired or was already used. Ask for a new link.');
  }
}

export function createPostgresAccessStore(pool) {
  async function transaction(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const value = await fn(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  return {
    async request(row) {
      await pool.query("DELETE FROM access_requests WHERE created_at < $1 AND status IN ('pending','declined')", [
        new Date(new Date(row.createdAt).getTime() - 90 * 86400000),
      ]);
      await pool.query('INSERT INTO access_requests(id,email,goal,created_at) VALUES($1,$2,$3,$4) ON CONFLICT(email) DO NOTHING', [
        row.id,
        row.email,
        row.goal,
        row.createdAt,
      ]);
    },
    async list() {
      const [requests, invites] = await Promise.all([
        pool.query(`SELECT ${requestColumns} FROM access_requests ORDER BY created_at DESC LIMIT 100`),
        pool.query(`SELECT ${inviteColumns} FROM signup_invites ORDER BY created_at DESC LIMIT 100`),
      ]);
      return { requests: requests.rows, invites: invites.rows };
    },
    async create(row) {
      return transaction(async (client) => {
        // Serialize replacements for an email across replicas, even before its
        // first invite exists. The lock is released with this transaction.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [row.email]);
        if ((await client.query('SELECT id FROM users WHERE LOWER(email)=$1', [row.email])).rowCount)
          throw Object.assign(new Error('Account already exists'), { code: 'ACCOUNT_EXISTS' });
        await client.query('UPDATE signup_invites SET revoked_at=$2 WHERE email=$1 AND used_at IS NULL AND revoked_at IS NULL', [row.email, row.createdAt]);
        await client.query('INSERT INTO signup_invites(id,token_hash,email,goal,created_by,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [
          row.id,
          row.hash,
          row.email,
          row.goal,
          row.createdBy,
          row.createdAt,
          row.expiresAt,
        ]);
        await client.query("UPDATE access_requests SET status='invited' WHERE email=$1", [row.email]);
      });
    },
    async inspect(hash, now) {
      const row = (
        await pool.query('SELECT email,goal,expires_at AS "expiresAt",used_at AS "usedAt",revoked_at AS "revokedAt" FROM signup_invites WHERE token_hash=$1', [
          hash,
        ])
      ).rows[0];
      return usable(row, now) ? row : null;
    },
    async redeem(hash, registration, now) {
      return transaction(async (client) => {
        const target = (await client.query('SELECT email FROM signup_invites WHERE token_hash=$1', [hash])).rows[0];
        if (!target) throw new InvalidInvite();
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [target.email]);
        const row = (
          await client.query(
            'UPDATE signup_invites SET used_at=$2 WHERE token_hash=$1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>$2 RETURNING email,goal',
            [hash, new Date(now)]
          )
        ).rows[0];
        if (!row) throw new InvalidInvite();
        // Account creation and consumption commit together. A failed insert
        // leaves the invitation usable, and a concurrent redemption loses.
        const user = (
          await client.query(
            `INSERT INTO users(username,email,password_hash,is_admin) VALUES($1,$2,$3,FALSE)
          RETURNING id,username,email,token_version AS "tokenVersion",role`,
            [registration.username, row.email, registration.passwordHash]
          )
        ).rows[0];
        await client.query("UPDATE access_requests SET status='joined' WHERE email=$1", [row.email]);
        return { user, goal: row.goal };
      });
    },
    async revoke(id, now) {
      await pool.query('UPDATE signup_invites SET revoked_at=$2 WHERE id=$1 AND used_at IS NULL', [id, new Date(now)]);
    },
    async dismiss(id) {
      await pool.query("UPDATE access_requests SET status='declined' WHERE id=$1 AND status='pending'", [id]);
    },
    async deleteForEmail(email) {
      await transaction(async (client) => {
        await client.query('DELETE FROM signup_invites WHERE email=$1', [email]);
        await client.query('DELETE FROM access_requests WHERE email=$1', [email]);
      });
    },
  };
}

const queues = new Map();
export function createJsonAccessStore(file, users) {
  function read() {
    if (!fs.existsSync(file)) return { requests: [], invites: [] };
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data.requests) || !Array.isArray(data.invites)) throw new Error('Invalid access store');
    return data;
  }
  function write(data) {
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  function serial(fn) {
    const previous = queues.get(file) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    queues.set(file, next);
    return next.finally(() => {
      if (queues.get(file) === next) queues.delete(file);
    });
  }
  return {
    request(row) {
      return serial(() => {
        const data = read();
        data.requests = data.requests.filter(
          (r) => !['pending', 'declined'].includes(r.status) || new Date(r.createdAt).getTime() >= new Date(row.createdAt).getTime() - 90 * 86400000
        );
        if (!data.requests.some((r) => r.email === row.email)) data.requests.push({ ...row, status: 'pending' });
        write(data);
      });
    },
    async list() {
      const data = read();
      return {
        requests: data.requests.slice(-100).reverse(),
        invites: data.invites
          .slice(-100)
          .reverse()
          .map(({ hash, createdBy, ...safe }) => safe),
      };
    },
    create(row) {
      return serial(async () => {
        if (await users.findByEmail(row.email)) throw Object.assign(new Error('Account already exists'), { code: 'ACCOUNT_EXISTS' });
        const data = read();
        for (const invite of data.invites) if (invite.email === row.email && !invite.usedAt && !invite.revokedAt) invite.revokedAt = row.createdAt;
        data.invites.push({ ...row, usedAt: null, revokedAt: null });
        for (const request of data.requests) if (request.email === row.email) request.status = 'invited';
        write(data);
      });
    },
    async inspect(hash, now) {
      const row = read().invites.find((r) => r.hash === hash);
      return usable(row, now) ? row : null;
    },
    redeem(hash, registration, now) {
      return serial(async () => {
        const data = read();
        const row = data.invites.find((r) => r.hash === hash);
        if (!usable(row, now)) throw new InvalidInvite();
        if (await users.findByUsername(registration.username)) throw Object.assign(new Error('Username already taken'), { code: '23505' });
        if (await users.findByEmail(row.email)) throw Object.assign(new Error('Email already registered'), { code: '23505' });
        // JSON is development-only. Consume durably before the separate users
        // file write: an ambiguous disk failure must never permit replay.
        row.usedAt = new Date(now).toISOString();
        write(data);
        const user = await users.createUser({ ...registration, email: row.email });
        for (const request of data.requests) if (request.email === row.email) request.status = 'joined';
        write(data);
        return { user, goal: row.goal };
      });
    },
    revoke(id, now) {
      return serial(() => {
        const data = read();
        const row = data.invites.find((r) => r.id === id);
        if (row && !row.usedAt) row.revokedAt = new Date(now).toISOString();
        write(data);
      });
    },
    dismiss(id) {
      return serial(() => {
        const data = read();
        const row = data.requests.find((r) => r.id === id);
        if (row?.status === 'pending') row.status = 'declined';
        write(data);
      });
    },
    deleteForEmail(email) {
      return serial(() => {
        const data = read();
        data.requests = data.requests.filter((row) => row.email !== email);
        data.invites = data.invites.filter((row) => row.email !== email);
        write(data);
      });
    },
  };
}
