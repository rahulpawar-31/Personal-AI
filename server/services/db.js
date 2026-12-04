import { logger } from '../lib/secureLogger.js';
// server/services/db.js
// Postgres when DATABASE_URL is set; JSON file fallback for local dev.
//
// dbX functions below are thin delegators onto userStore/pendingActionStore
// (server/services/stores/*.js) — the backend is selected once, at the end of
// initDB(), never per-call. See docs/adr/0002 for why the two stores are kept
// separate rather than one, and why a third in-memory adapter exists.
import path from 'path';
import { fileURLToPath } from 'url';
import { isProduction } from '../lib/env.js';
import { databaseConfig } from '../lib/databaseConfig.js';
import { createPostgresUserStore, createJsonFileUserStore } from './stores/userStore.js';
import { createPostgresPendingActionStore, createJsonFilePendingActionStore } from './stores/pendingActionStore.js';
import { createPostgresBriefStore, createJsonFileBriefStore } from './stores/briefStore.js';
import { createPostgresSnoozeStore, createJsonFileSnoozeStore } from './stores/snoozeStore.js';
import { createPostgresAlertStore, createJsonFileAlertStore } from './stores/alertStore.js';
import { createPostgresChatRequestStore, createJsonFileChatRequestStore } from './stores/chatRequestStore.js';
import { ACCESS_SCHEMA, createJsonAccessStore } from './stores/accessStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USERS_FILE = path.join(__dirname, '..', 'users.json');
const PENDING_ACTIONS_FILE = path.join(__dirname, '..', 'pending_actions.json');
const BRIEF_PREFS_FILE = path.join(__dirname, '..', 'brief_prefs.json');
const DIGESTS_FILE = path.join(__dirname, '..', 'digests.json');
const SNOOZES_FILE = path.join(__dirname, '..', 'snoozes.json');
const WRAPUPS_FILE = path.join(__dirname, '..', 'wrapups.json');
const ALERTS_FILE = path.join(__dirname, '..', 'alerts.json');
const CHAT_REQUESTS_FILE = path.join(__dirname, '..', 'chat_requests.json');

let pool = null;

// Default to the JSON-file adapters at module load, matching pool's default
// null (JSON-file) behavior for any dbX call that happens before initDB() runs.
let userStore = createJsonFileUserStore(USERS_FILE);
let pendingActionStore = createJsonFilePendingActionStore(PENDING_ACTIONS_FILE);
let briefStore = createJsonFileBriefStore(BRIEF_PREFS_FILE, DIGESTS_FILE, WRAPUPS_FILE);
let snoozeStore = createJsonFileSnoozeStore(SNOOZES_FILE);
let alertStore = createJsonFileAlertStore(ALERTS_FILE);
let chatRequestStore = createJsonFileChatRequestStore(CHAT_REQUESTS_FILE);

export function getPool() {
  return pool;
}

export async function initDB() {
  if (process.env.DATABASE_URL) {
    try {
      const { default: pkg } = await import('pg');
      const Pool = pkg.Pool ?? pkg;
      pool = new Pool(databaseConfig());

      // ── Users table ───────────────────────────────────────────────────────────
      await pool.query(`CREATE TABLE IF NOT EXISTS oauth_used_states (
        nonce TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL
      )`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id            SERIAL PRIMARY KEY,
          username      TEXT UNIQUE NOT NULL,
          email         TEXT UNIQUE,
          password_hash TEXT NOT NULL,
          google_id     TEXT UNIQUE,
          is_active     BOOLEAN DEFAULT TRUE,
          created_at    TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active  BOOLEAN DEFAULT TRUE`);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id  TEXT UNIQUE`);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin   BOOLEAN DEFAULT FALSE`);
      // Raised to end a user's sessions (logout, password change); see services/users.js.
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0`);
      // Picked in onboarding; NULL for accounts that have not chosen one. See lib/roles.js.
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT`);
      for (const statement of ACCESS_SCHEMA) await pool.query(statement);

      // ── User integrations table ───────────────────────────────────────────────
      // Stores one encrypted key/value per row, keyed by (user_id, service, key_name).
      // key_value is AES-256-GCM encrypted — never stored in plain text.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_integrations (
          id         SERIAL PRIMARY KEY,
          user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          service    TEXT NOT NULL,
          key_name   TEXT NOT NULL,
          key_value  TEXT NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE (user_id, service, key_name)
        )
      `);

      // ── Per-user memory table ─────────────────────────────────────────────────
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_memory (
          user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          data       JSONB    NOT NULL DEFAULT '{}',
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      // ── Email cache table — persists triage results across restarts ───────────
      await pool.query(`
        CREATE TABLE IF NOT EXISTS email_cache (
          user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          data       JSONB        NOT NULL DEFAULT '[]',
          fetched_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
        )
      `);

      // ── Pending agent actions — state-changing tool calls awaiting human
      // approval before executeAction actually runs them (see SEC-2 remediation).
      await pool.query(`
        CREATE TABLE IF NOT EXISTS pending_actions (
          id             SERIAL PRIMARY KEY,
          user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          action_type    TEXT NOT NULL,
          params         JSONB NOT NULL DEFAULT '{}',
          source_message TEXT,
          status         TEXT NOT NULL DEFAULT 'pending',
          result         JSONB,
          created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          resolved_at    TIMESTAMPTZ
        )
      `);

      // Claims survive failures; encrypted replay payloads contain personal data.
      await pool.query(`CREATE TABLE IF NOT EXISTS chat_requests (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'processing', response TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, request_id)
      )`);
      await pool.query(`ALTER TABLE pending_actions ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMPTZ`);
      await pool.query(`ALTER TABLE pending_actions ADD COLUMN IF NOT EXISTS execution_params JSONB`);

      // ── Morning brief: per-user settings plus the date of the last brief sent
      // (the once-a-day guard), and the latest digest so it survives a restart.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_brief_prefs (
          user_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          enabled        BOOLEAN NOT NULL DEFAULT TRUE,
          brief_time     TEXT NOT NULL DEFAULT '09:00',
          timezone       TEXT,
          channel        TEXT NOT NULL DEFAULT 'slack',
          last_sent_date TEXT,
          updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      // Added after the table first shipped: the once-a-day record for the 7 AM calendar check.
      await pool.query(`ALTER TABLE user_brief_prefs ADD COLUMN IF NOT EXISTS last_calendar_check_date TEXT`);
      // End-of-day wrap-up: off until a user turns it on, and its once-a-day record.
      await pool.query(`ALTER TABLE user_brief_prefs ADD COLUMN IF NOT EXISTS wrapup_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
      await pool.query(`ALTER TABLE user_brief_prefs ADD COLUMN IF NOT EXISTS wrapup_time TEXT NOT NULL DEFAULT '17:30'`);
      await pool.query(`ALTER TABLE user_brief_prefs ADD COLUMN IF NOT EXISTS last_wrapup_date TEXT`);
      await pool.query(`ALTER TABLE user_brief_prefs ADD COLUMN IF NOT EXISTS brief_attempt JSONB`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_wrapups (
          user_id      INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          data         JSONB NOT NULL,
          generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_digests (
          user_id      INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          data         JSONB NOT NULL,
          generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      // ── Snoozed "Needs you" items: which item, and when it comes back.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_snoozes (
          user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          item_key   TEXT NOT NULL,
          until      TIMESTAMPTZ NOT NULL,
          title      TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, item_key)
        )
      `);

      // ── Alerts (VIP mail, review requests): which alerts a user wants and the
      // Telegram chat they linked, the one-time codes that link a chat to a
      // user, and a record of every item already alerted so it alerts once.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_alert_prefs (
          user_id            INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          vip_enabled        BOOLEAN NOT NULL DEFAULT TRUE,
          review_enabled     BOOLEAN NOT NULL DEFAULT TRUE,
          telegram_chat_id   TEXT,
          telegram_linked_at TIMESTAMPTZ,
          updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS alert_link_tokens (
          token_hash TEXT PRIMARY KEY,
          user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires_at TIMESTAMPTZ NOT NULL
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_alerts_sent (
          user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          item_key TEXT NOT NULL,
          sent_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, item_key)
        )
      `);

      await pool.query(`CREATE TABLE IF NOT EXISTS refresh_sessions (
        token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_version INTEGER NOT NULL, family TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ
      )`);
      console.log('[db] Postgres connected — schema ready (users + user_integrations + user_memory)');
    } catch (err) {
      // In production the JSON store would be empty (ephemeral filesystem), which
      // lets anyone register the owner username during an outage. Fail closed.
      if (isProduction()) {
        logger.error('services/db:213', '[db] Postgres init failed in production — refusing to fall back to the JSON store:', err);
        throw err;
      }
      logger.error('services/db:216', '[db] Postgres init failed:', err, '— falling back to JSON store');
      pool = null;
    }
  } else {
    console.log('[db] No DATABASE_URL — using JSON file store (users.json)');
  }

  userStore = pool ? createPostgresUserStore(pool) : createJsonFileUserStore(USERS_FILE);
  pendingActionStore = pool ? createPostgresPendingActionStore(pool) : createJsonFilePendingActionStore(PENDING_ACTIONS_FILE);
  briefStore = pool ? createPostgresBriefStore(pool) : createJsonFileBriefStore(BRIEF_PREFS_FILE, DIGESTS_FILE, WRAPUPS_FILE);
  snoozeStore = pool ? createPostgresSnoozeStore(pool) : createJsonFileSnoozeStore(SNOOZES_FILE);
  alertStore = pool ? createPostgresAlertStore(pool) : createJsonFileAlertStore(ALERTS_FILE);
  chatRequestStore = pool ? createPostgresChatRequestStore(pool) : createJsonFileChatRequestStore(CHAT_REQUESTS_FILE);
}

export async function dbClaimChatRequest(...args) {
  return chatRequestStore.claim(...args);
}
export async function dbGetChatRequest(...args) {
  return chatRequestStore.get(...args);
}
export async function dbCompleteChatRequest(...args) {
  return chatRequestStore.complete(...args);
}

// ─── User CRUD ────────────────────────────────────────────────────────────────

export async function dbCreateUser(args) {
  return userStore.createUser(args);
}
export async function dbFindByUsername(username) {
  return userStore.findByUsername(username);
}
export async function dbFindById(id) {
  return userStore.findById(id);
}
export async function dbUpdateEmail(userId, email) {
  return userStore.updateEmail(userId, email);
}
export async function dbUpdateRole(userId, role) {
  return userStore.updateRole(userId, role);
}
export async function dbUpdatePasswordHash(userId, hash) {
  return userStore.updatePasswordHash(userId, hash);
}
export async function dbDeleteUser(userId) {
  let result;
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const account = (await client.query('SELECT email FROM users WHERE id=$1', [userId])).rows[0];
      if (account?.email) {
        const email = account.email.trim().toLowerCase();
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [email]);
        await client.query('DELETE FROM signup_invites WHERE email=$1', [email]);
        await client.query('DELETE FROM access_requests WHERE email=$1', [email]);
      }
      result = await client.query('DELETE FROM users WHERE id=$1', [userId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } else {
    const account = await userStore.findById(userId);
    if (account?.email) await createJsonAccessStore(path.join(__dirname, '..', 'access.json'), userStore).deleteForEmail(account.email.trim().toLowerCase());
    result = await userStore.deleteUser(userId);
  }
  // PostgreSQL cascades; development IDs may be reused, so clear local replay
  // records too before another account could inherit that numeric identity.
  await chatRequestStore.deleteUser(userId);
  return result;
}
export async function dbBumpTokenVersion(userId) {
  return userStore.bumpTokenVersion(userId);
}
export async function dbFindByGoogleId(googleId) {
  return userStore.findByGoogleId(googleId);
}
export async function dbFindByEmail(email) {
  return userStore.findByEmail(email);
}
export async function dbLinkGoogleId(userId, googleId) {
  return userStore.linkGoogleId(userId, googleId);
}
export async function dbCreateGoogleUser(args) {
  return userStore.createGoogleUser(args);
}

// ─── Admin helpers ────────────────────────────────────────────────────────────

export async function dbListUsers() {
  return userStore.listUsers();
}
export async function dbSetAdmin(userId, isAdmin) {
  return userStore.setAdmin(userId, isAdmin);
}
export async function dbIsAdmin(userId) {
  return userStore.isAdmin(userId);
}

// ─── Morning brief ────────────────────────────────────────────────────────────

export async function dbGetBriefPrefs(userId) {
  return briefStore.getPrefs(userId);
}
export async function dbSaveBriefPrefs(userId, patch) {
  return briefStore.savePrefs(userId, patch);
}
export async function dbListBriefPrefs() {
  return briefStore.listPrefs();
}
export async function dbClaimBrief(userId, date) {
  return briefStore.claimBrief(userId, date);
}
export async function dbClaimBriefAttempt(userId, attempt, cutoffISO) {
  return briefStore.claimBriefAttempt(userId, attempt, cutoffISO);
}
export async function dbTransitionBriefAttempt(userId, attemptId, from, to, patch) {
  return briefStore.transitionBriefAttempt(userId, attemptId, from, to, patch);
}
export async function dbRecoverBriefAttempt(userId, cutoffISO) {
  return briefStore.recoverBriefAttempt(userId, cutoffISO);
}
export async function dbSaveBriefAttemptDigest(userId, attemptId, digest) {
  return briefStore.saveBriefAttemptDigest(userId, attemptId, digest);
}
export async function dbClaimCalendarCheck(userId, date) {
  return briefStore.claimCalendarCheck(userId, date);
}
export async function dbClaimWrapup(userId, date) {
  return briefStore.claimWrapup(userId, date);
}
export async function dbReleaseWrapup(userId, date) {
  return briefStore.releaseWrapup(userId, date);
}
export async function dbSaveWrapup(userId, wrapup) {
  return briefStore.saveWrapup(userId, wrapup);
}
export async function dbGetWrapup(userId) {
  return briefStore.getWrapup(userId);
}
export async function dbSaveDigest(userId, digest) {
  return briefStore.saveDigest(userId, digest);
}
export async function dbGetDigest(userId) {
  return briefStore.getDigest(userId);
}

// ─── Snoozed items ────────────────────────────────────────────────────────────

export async function dbUpsertSnooze(userId, snooze) {
  return snoozeStore.upsertSnooze(userId, snooze);
}
export async function dbListSnoozes(userId) {
  return snoozeStore.listSnoozes(userId);
}
export async function dbRemoveSnooze(userId, key) {
  return snoozeStore.removeSnooze(userId, key);
}
export async function dbRemoveReturnedSnoozes(userId, cutoff) {
  return snoozeStore.removeReturnedBefore(userId, cutoff);
}

// ─── Pending agent actions ────────────────────────────────────────────────────
// Queued state-changing tool calls awaiting explicit human approval — see SEC-2.

export async function dbCreatePendingAction(userId, actionType, params, sourceMessage = '') {
  return pendingActionStore.createPendingAction(userId, actionType, params, sourceMessage);
}
export async function dbGetPendingAction(userId, id) {
  return pendingActionStore.getPendingAction(userId, id);
}
export async function dbListPendingActions(userId, status = 'pending') {
  return pendingActionStore.listPendingActions(userId, status);
}
export async function dbTransitionPendingAction(userId, id, fromStatus, toStatus, result = null, executionParams = null) {
  return pendingActionStore.transitionPendingAction(userId, id, fromStatus, toStatus, result, executionParams);
}
export async function dbRecoverPendingActions(userId, cutoffISO) {
  return pendingActionStore.recoverPendingActions(userId, cutoffISO);
}

// ─── Alerts (VIP mail, review requests) ───────────────────────────────────────

export async function dbGetAlertPrefs(userId) {
  return alertStore.getPrefs(userId);
}
export async function dbSaveAlertPrefs(userId, patch) {
  return alertStore.savePrefs(userId, patch);
}
export async function dbLinkTelegram(userId, chatId, atISO) {
  return alertStore.linkTelegram(userId, chatId, atISO);
}
export async function dbUnlinkTelegram(userId) {
  return alertStore.unlinkTelegram(userId);
}
export async function dbListAlertUsers() {
  return alertStore.listLinked();
}
export async function dbCreateAlertLinkToken(userId, hash, expiresAtISO) {
  return alertStore.createLinkToken(userId, hash, expiresAtISO);
}
export async function dbConsumeAlertLinkToken(hash, nowISO) {
  return alertStore.consumeLinkToken(hash, nowISO);
}
export async function dbClaimAlert(userId, key, atISO) {
  return alertStore.claimAlert(userId, key, atISO);
}
export async function dbReleaseAlert(userId, key) {
  return alertStore.releaseAlert(userId, key);
}
export async function dbCountAlertsSince(userId, sinceISO) {
  return alertStore.countSentSince(userId, sinceISO);
}
export async function dbPruneAlertsBefore(cutoffISO) {
  return alertStore.pruneSentBefore(cutoffISO);
}

// Shared across production replicas. A conflict rejects replay atomically.
const usedOAuthNonces = new Map();
export async function dbConsumeOAuthNonce(nonce, expiresAt) {
  if (pool) {
    await pool.query('DELETE FROM oauth_used_states WHERE expires_at <= NOW()');
    const result = await pool.query('INSERT INTO oauth_used_states (nonce, expires_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING nonce', [
      nonce,
      expiresAt,
    ]);
    return result.rowCount === 1;
  }
  if (isProduction()) throw new Error('OAuth state persistence is unavailable');
  for (const [key, expiry] of usedOAuthNonces) if (expiry <= Date.now()) usedOAuthNonces.delete(key);
  if (usedOAuthNonces.has(nonce)) return false;
  usedOAuthNonces.set(nonce, expiresAt.getTime());
  return true;
}

export async function dbLinkVerifiedGoogleIdentity(...args) {
  return userStore.linkVerifiedGoogleIdentity(...args);
}
