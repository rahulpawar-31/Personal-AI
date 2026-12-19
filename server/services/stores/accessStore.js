import fs from 'node:fs';
import crypto from 'node:crypto';

// Legacy tables are retained so account deletion can erase records created
// before public signup replaced invitation access. No route writes to them.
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

export function createJsonAccessStore(file) {
  return {
    async deleteForEmail(email) {
      if (!fs.existsSync(file)) return;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(data.requests) || !Array.isArray(data.invites)) throw new Error('Invalid legacy access store');
      data.requests = data.requests.filter((row) => row.email !== email);
      data.invites = data.invites.filter((row) => row.email !== email);
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
        fs.renameSync(temporary, file);
      } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      }
    },
  };
}
