import fs from 'node:fs';

export function createPostgresRefreshSessionStore(pool) {
  const cols = 'token_hash AS "hash", user_id AS "userId", token_version AS "version", family, expires_at AS "expiresAt", used_at AS "usedAt"';
  return {
    async get(hash) { return (await pool.query(`SELECT ${cols} FROM refresh_sessions WHERE token_hash=$1`, [hash])).rows[0] ?? null; },
    async add(row) { await pool.query('INSERT INTO refresh_sessions (token_hash,user_id,token_version,family,expires_at) VALUES ($1,$2,$3,$4,$5)', [row.hash,row.userId,row.version,row.family,new Date(row.expiresAt)]); },
    async rotate(hash, row, at) {
      const result = await pool.query(`WITH claimed AS (
        UPDATE refresh_sessions SET used_at=$2 WHERE token_hash=$1 AND used_at IS NULL AND expires_at>$2 RETURNING token_hash
      ) INSERT INTO refresh_sessions (token_hash,user_id,token_version,family,expires_at)
        SELECT $3,$4,$5,$6,$7 FROM claimed RETURNING token_hash`, [hash,new Date(at),row.hash,row.userId,row.version,row.family,new Date(row.expiresAt)]);
      return result.rowCount === 1;
    },
    async prune(at) { await pool.query('DELETE FROM refresh_sessions WHERE expires_at<=$1', [new Date(at)]); },
  };
}
function arrayStore({ read, write }) {
  return {
    async get(hash) { return read().find(r => r.hash === hash) ?? null; },
    async add(row) { write([...read(), row]); },
    async rotate(hash, row, at) {
      const rows = read();
      const old = rows.find(r => r.hash === hash && r.usedAt == null && r.expiresAt > at);
      if (!old) return false;
      old.usedAt = at;
      write([...rows, row]);
      return true;
    },
    async prune(at) { write(read().filter(r => r.expiresAt > at)); },
  };
}
export function createJsonRefreshSessionStore(file) {
  return arrayStore({
    read: () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [],
    write: rows => { fs.writeFileSync(file, JSON.stringify(rows), { mode: 0o600 }); fs.chmodSync(file, 0o600); },
  });
}
export function createInMemoryRefreshSessionStore() {
  let rows = [];
  return arrayStore({ read: () => structuredClone(rows), write: next => { rows = structuredClone(next); } });
}
