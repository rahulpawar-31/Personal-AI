import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getPool } from './db.js';
import { createPostgresRefreshSessionStore, createJsonRefreshSessionStore } from './stores/refreshSessionStore.js';

export const REFRESH_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const CONCURRENT_GRACE_MS = 5000;
const hash = token => crypto.createHash('sha256').update(token).digest('hex');
const valid = token => typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
export function createRefreshSessions({ store, now = Date.now }) {
  function nextRow(userId, version, family = crypto.randomUUID(), expiresAt = now() + REFRESH_LIFETIME_MS) {
    const token = crypto.randomBytes(32).toString('hex');
    return { token, row: { hash: hash(token), userId, version, family, expiresAt, usedAt: null } };
  }
  return {
    async issue(userId, version) {
      await store.prune(now());
      const next = nextRow(userId, version);
      await store.add(next.row);
      return { token: next.token, expiresAt: next.row.expiresAt };
    },
    async find(token) {
      if (!valid(token)) return null;
      const row = await store.get(hash(token));
      return row && new Date(row.expiresAt).getTime() > now() ? row : null;
    },
    async rotate(token) {
      const old = await this.find(token);
      if (!old) return { status: 'invalid' };
      const next = nextRow(old.userId, old.version, old.family, new Date(old.expiresAt).getTime());
      if (await store.rotate(hash(token), next.row, now())) return { status: 'ok', token: next.token, expiresAt: next.row.expiresAt };
      const used = await store.get(hash(token));
      const recent = used?.usedAt != null && now() - new Date(used.usedAt).getTime() <= CONCURRENT_GRACE_MS;
      return { status: recent ? 'concurrent' : 'reused', userId: old.userId };
    },
  };
}
const file = fileURLToPath(new URL('../refresh_sessions.json', import.meta.url));
const current = () => getPool() ? createPostgresRefreshSessionStore(getPool()) : createJsonRefreshSessionStore(file);
const store = Object.fromEntries(['get','add','rotate','prune'].map(method => [method, (...args) => current()[method](...args)]));
export const refreshSessions = createRefreshSessions({ store });
