// One durable claim per authenticated user and logical chat submission. A claim
// is never released after an error: external work may already have happened.
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';

const COLUMNS = `user_id AS "userId", request_id AS "requestId", fingerprint,
  status, response, created_at AS "createdAt"`;

export function createPostgresChatRequestStore(pool) {
  return {
    async claim(userId, requestId, fingerprint) {
      const result = await pool.query(`INSERT INTO chat_requests (user_id, request_id, fingerprint)
        VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING request_id`, [userId, requestId, fingerprint]);
      return result.rowCount === 1;
    },
    async get(userId, requestId) {
      const result = await pool.query(`SELECT ${COLUMNS} FROM chat_requests WHERE user_id = $1 AND request_id = $2`, [userId, requestId]);
      return result.rows[0] ?? null;
    },
    async complete(userId, requestId, response) {
      const result = await pool.query(`UPDATE chat_requests SET status = 'completed', response = $3
        WHERE user_id = $1 AND request_id = $2 AND status = 'processing' RETURNING request_id`, [userId, requestId, response]);
      if (result.rowCount !== 1) throw new Error('Chat request result could not be recorded');
    },
    async deleteUser(userId) { await pool.query('DELETE FROM chat_requests WHERE user_id = $1', [userId]); },
  };
}

function createArrayStore({ read, write, now = Date.now }) {
  const matches = (userId, requestId) => row => String(row.userId) === String(userId) && row.requestId === requestId;
  return {
    async claim(userId, requestId, fingerprint) {
      const rows = read();
      if (rows.some(matches(userId, requestId))) return false;
      rows.push({ userId, requestId, fingerprint, status: 'processing', response: null, createdAt: new Date(now()).toISOString() });
      write(rows);
      return true;
    },
    async get(userId, requestId) { return read().find(matches(userId, requestId)) ?? null; },
    async complete(userId, requestId, response) {
      const rows = read();
      const row = rows.find(matches(userId, requestId));
      if (!row || row.status !== 'processing') throw new Error('Chat request result could not be recorded');
      row.status = 'completed'; row.response = response;
      write(rows);
    },
    async deleteUser(userId) { write(read().filter(row => String(row.userId) !== String(userId))); },
  };
}

// Development is single-process. Production uses PostgreSQL's unique key.
export function createJsonFileChatRequestStore(filePath) {
  return createArrayStore({
    read: () => existsSync(filePath) ? JSON.parse(readFileSync(filePath, 'utf8')) : [],
    write(rows) {
      const temporary = `${filePath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(rows), { mode: 0o600 });
      renameSync(temporary, filePath);
    },
  });
}

export function createInMemoryChatRequestStore(options = {}) {
  let rows = [];
  return createArrayStore({ read: () => structuredClone(rows), write: next => { rows = next; }, ...options });
}
