// server/services/stores/briefStore.js
// BriefStore: the morning brief's per-user state. One interface (getPrefs,
// savePrefs, listPrefs, claimBrief, saveDigest, getDigest), three adapters,
// same pattern as userStore.js.
//
//   prefs  - the user's brief settings and the local date of the last brief sent
//   digest - the latest digest, kept so the app can show it after a restart
//
// claimBrief(userId, date) is the once-a-day guard: it records `date` as sent
// and says whether this caller was the one to record it. Two ticks, or two
// processes, cannot both get true for the same user and date.
// claimCalendarCheck and claimWrapup are the same guard for the 7 AM calendar
// check and the end-of-day wrap-up, kept apart so the daily jobs never block
// each other. saveWrapup/getWrapup keep the latest wrap-up, like saveDigest.
import { readJsonState, writeJsonState } from '../../lib/jsonPersistence.js';

const PREF_DEFAULTS = {
  enabled: true, time: '09:00', timezone: null, channel: 'slack',
  wrapupEnabled: false, wrapupTime: '17:30',
  lastSentDate: null, lastCalendarCheckDate: null, lastWrapupDate: null,
  briefAttempt: null,
};

// ─── Postgres adapter ─────────────────────────────────────────────────────────

const PREF_COLUMNS = `user_id AS "userId", enabled, brief_time AS "time", timezone, channel,
                      wrapup_enabled AS "wrapupEnabled", wrapup_time AS "wrapupTime",
                      last_sent_date AS "lastSentDate",
                      last_calendar_check_date AS "lastCalendarCheckDate",
                      last_wrapup_date AS "lastWrapupDate", brief_attempt AS "briefAttempt"`;

export function createPostgresBriefStore(pool) {
  async function getPrefs(userId) {
    const r = await pool.query(`SELECT ${PREF_COLUMNS} FROM user_brief_prefs WHERE user_id = $1`, [userId]);
    return r.rows[0] ?? null;
  }

  return {
    getPrefs,

    // Merges `patch` over what is saved (or the defaults). Leaves last_sent_date alone.
    async savePrefs(userId, patch) {
      const next = { ...PREF_DEFAULTS, ...((await getPrefs(userId)) ?? {}), ...patch };
      const r = await pool.query(
        `INSERT INTO user_brief_prefs (user_id, enabled, brief_time, timezone, channel, wrapup_enabled, wrapup_time)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id) DO UPDATE
           SET enabled = EXCLUDED.enabled, brief_time = EXCLUDED.brief_time,
               timezone = EXCLUDED.timezone, channel = EXCLUDED.channel,
               wrapup_enabled = EXCLUDED.wrapup_enabled, wrapup_time = EXCLUDED.wrapup_time,
               updated_at = NOW()
         RETURNING ${PREF_COLUMNS}`,
        [userId, next.enabled, next.time, next.timezone, next.channel, next.wrapupEnabled, next.wrapupTime]
      );
      return r.rows[0];
    },

    async listPrefs() {
      const r = await pool.query(`SELECT ${PREF_COLUMNS} FROM user_brief_prefs`);
      return r.rows;
    },

    async claimBrief(userId, date) {
      const r = await pool.query(
        `INSERT INTO user_brief_prefs (user_id, last_sent_date) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET last_sent_date = EXCLUDED.last_sent_date
           WHERE user_brief_prefs.last_sent_date IS DISTINCT FROM EXCLUDED.last_sent_date
         RETURNING user_id`,
        [userId, date]
      );
      return r.rowCount === 1;
    },

    // Claim generation, not delivery. A fencing id prevents an abandoned build
    // from sending after another worker has reclaimed it. Sending is never
    // automatically reclaimed because an external message may already exist.
    async claimBriefAttempt(userId, attempt, cutoffISO) {
      const r = await pool.query(
        `INSERT INTO user_brief_prefs (user_id, brief_attempt) VALUES ($1, $3::jsonb)
         ON CONFLICT (user_id) DO UPDATE SET brief_attempt = EXCLUDED.brief_attempt || jsonb_build_object(
           'previousUnconfirmed', COALESCE(user_brief_prefs.brief_attempt->'previousUnconfirmed', '[]'::jsonb)
             || CASE WHEN user_brief_prefs.brief_attempt->>'status' IN ('unknown', 'sending')
               THEN jsonb_build_array((user_brief_prefs.brief_attempt - 'previousUnconfirmed') || '{"status":"unknown"}'::jsonb)
               ELSE '[]'::jsonb END)
         WHERE user_brief_prefs.last_sent_date IS DISTINCT FROM $2
           AND (user_brief_prefs.brief_attempt IS NULL OR user_brief_prefs.brief_attempt->>'date' < $2
             OR (user_brief_prefs.brief_attempt->>'date' = $2
               AND (user_brief_prefs.brief_attempt->>'status' = 'retryable_error'
                 OR (user_brief_prefs.brief_attempt->>'status' = 'building'
                   AND (user_brief_prefs.brief_attempt->>'updatedAt')::timestamptz <= $4::timestamptz))))
         RETURNING user_id`,
        [userId, attempt.date, JSON.stringify(attempt), cutoffISO]
      );
      return r.rowCount === 1;
    },

    async transitionBriefAttempt(userId, attemptId, from, to, patch = {}) {
      const r = await pool.query(
        `UPDATE user_brief_prefs SET brief_attempt = brief_attempt || $5::jsonb,
           last_sent_date = CASE WHEN $4 = 'complete' THEN brief_attempt->>'date' ELSE last_sent_date END
         WHERE user_id = $1 AND brief_attempt->>'id' = $2 AND brief_attempt->>'status' = $3
         RETURNING user_id`,
        [userId, attemptId, from, to, JSON.stringify({ ...patch, status: to })]
      );
      if (r.rowCount === 1) return true;
      // Prior unconfirmed days stay inspectable and reconcilable after a new
      // day's attempt starts. Updating history never overwrites today's marker.
      const history = await pool.query(
        `UPDATE user_brief_prefs p SET brief_attempt = jsonb_set(p.brief_attempt, '{previousUnconfirmed}', (
           SELECT jsonb_agg(CASE WHEN item->>'id' = $2 AND item->>'status' = $3
             THEN item || $4::jsonb ELSE item END)
           FROM jsonb_array_elements(p.brief_attempt->'previousUnconfirmed') item
         ))
         WHERE p.user_id = $1 AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(p.brief_attempt->'previousUnconfirmed') item
           WHERE item->>'id' = $2 AND item->>'status' = $3
         ) RETURNING user_id`,
        [userId, attemptId, from, JSON.stringify({ ...patch, status: to })]
      );
      return history.rowCount === 1;
    },

    async recoverBriefAttempt(userId, cutoffISO) {
      await pool.query(
        `UPDATE user_brief_prefs SET brief_attempt = brief_attempt || '{"status":"unknown","error":"Delivery could not be confirmed. Check Slack before sending again."}'::jsonb
         WHERE user_id = $1 AND brief_attempt->>'status' = 'sending'
           AND (brief_attempt->>'updatedAt')::timestamptz <= $2::timestamptz`,
        [userId, cutoffISO]
      );
    },

    async saveBriefAttemptDigest(userId, attemptId, digest) {
      const r = await pool.query(
        `WITH owned AS (
           SELECT user_id FROM user_brief_prefs WHERE user_id = $1
             AND brief_attempt->>'id' = $2 AND brief_attempt->>'status' = 'building' FOR UPDATE
         )
         INSERT INTO user_digests (user_id, data, generated_at)
           SELECT user_id, $3::jsonb, NOW() FROM owned
         ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, generated_at = NOW()
         RETURNING user_id`,
        [userId, attemptId, JSON.stringify(digest)]
      );
      return r.rowCount === 1;
    },

    async claimCalendarCheck(userId, date) {
      const r = await pool.query(
        `INSERT INTO user_brief_prefs (user_id, last_calendar_check_date) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET last_calendar_check_date = EXCLUDED.last_calendar_check_date
           WHERE user_brief_prefs.last_calendar_check_date IS DISTINCT FROM EXCLUDED.last_calendar_check_date
         RETURNING user_id`,
        [userId, date]
      );
      return r.rowCount === 1;
    },

    async claimWrapup(userId, date) {
      const r = await pool.query(
        `INSERT INTO user_brief_prefs (user_id, last_wrapup_date) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET last_wrapup_date = EXCLUDED.last_wrapup_date
           WHERE user_brief_prefs.last_wrapup_date IS DISTINCT FROM EXCLUDED.last_wrapup_date
         RETURNING user_id`,
        [userId, date]
      );
      return r.rowCount === 1;
    },

    // Gives the day back after a failed run so a later tick can try again. Does
    // nothing if a newer date has been claimed since.
    async releaseWrapup(userId, date) {
      await pool.query(
        'UPDATE user_brief_prefs SET last_wrapup_date = NULL WHERE user_id = $1 AND last_wrapup_date = $2',
        [userId, date]
      );
    },

    async saveDigest(userId, digest) {
      await pool.query(
        `INSERT INTO user_digests (user_id, data, generated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, generated_at = NOW()`,
        [userId, JSON.stringify(digest)]
      );
    },

    async getDigest(userId) {
      const r = await pool.query('SELECT data FROM user_digests WHERE user_id = $1', [userId]);
      return r.rows[0]?.data ?? null;
    },

    async saveWrapup(userId, wrapup) {
      await pool.query(
        `INSERT INTO user_wrapups (user_id, data, generated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, generated_at = NOW()`,
        [userId, JSON.stringify(wrapup)]
      );
    },

    async getWrapup(userId) {
      const r = await pool.query('SELECT data FROM user_wrapups WHERE user_id = $1', [userId]);
      return r.rows[0]?.data ?? null;
    },
  };
}

// ─── Shared core for the two array/object-backed adapters ─────────────────────

function createFileBackedBriefStore({ readPrefs, writePrefs, readDigests, writeDigests, readWrapups, writeWrapups }) {
  const sameUser = userId => row => String(row.userId) === String(userId);

  // Record `date` in `field` for the user; false if it was already that date.
  function claim(field, userId, date) {
    const rows = readPrefs();
    const idx  = rows.findIndex(sameUser(userId));
    if (idx >= 0 && rows[idx][field] === date) return false;
    if (idx >= 0) rows[idx] = { ...rows[idx], [field]: date };
    else rows.push({ ...PREF_DEFAULTS, userId, [field]: date });
    writePrefs(rows);
    return true;
  }

  return {
    async getPrefs(userId) {
      return readPrefs().find(sameUser(userId)) ?? null;
    },

    async savePrefs(userId, patch) {
      const rows = readPrefs();
      const idx  = rows.findIndex(sameUser(userId));
      const next = { ...PREF_DEFAULTS, ...(idx >= 0 ? rows[idx] : {}), ...patch, userId };
      if (idx >= 0) rows[idx] = next; else rows.push(next);
      writePrefs(rows);
      return next;
    },

    async listPrefs() {
      return readPrefs();
    },

    claimBrief:         async (userId, date) => claim('lastSentDate', userId, date),
    claimCalendarCheck: async (userId, date) => claim('lastCalendarCheckDate', userId, date),
    claimWrapup:        async (userId, date) => claim('lastWrapupDate', userId, date),

    async claimBriefAttempt(userId, attempt, cutoffISO) {
      const rows = readPrefs();
      const idx = rows.findIndex(sameUser(userId));
      const row = idx >= 0 ? rows[idx] : { ...PREF_DEFAULTS, userId };
      const previous = row.briefAttempt;
      if (row.lastSentDate === attempt.date) return false;
      if (previous && !(previous.date < attempt.date || (previous.date === attempt.date
        && (previous.status === 'retryable_error' || (previous.status === 'building'
          && Date.parse(previous.updatedAt) <= Date.parse(cutoffISO)))))) return false;
      const history = [...(previous?.previousUnconfirmed ?? [])];
      if (previous && ['unknown', 'sending'].includes(previous.status)) {
        const { previousUnconfirmed: _history, ...unconfirmed } = previous;
        history.push({ ...unconfirmed, status: 'unknown' });
      }
      const next = { ...row, briefAttempt: { ...attempt, previousUnconfirmed: history } };
      if (idx >= 0) rows[idx] = next; else rows.push(next);
      writePrefs(rows);
      return true;
    },

    async transitionBriefAttempt(userId, attemptId, from, to, patch = {}) {
      const rows = readPrefs();
      const idx = rows.findIndex(sameUser(userId));
      const row = rows[idx];
      if (!row) return false;
      if (row.briefAttempt?.id !== attemptId || row.briefAttempt.status !== from) {
        const old = row.briefAttempt?.previousUnconfirmed?.find(item => item.id === attemptId && item.status === from);
        if (!old) return false;
        Object.assign(old, patch, { status: to });
        writePrefs(rows);
        return true;
      }
      row.briefAttempt = { ...row.briefAttempt, ...patch, status: to };
      if (to === 'complete') row.lastSentDate = row.briefAttempt.date;
      writePrefs(rows);
      return true;
    },

    async recoverBriefAttempt(userId, cutoffISO) {
      const rows = readPrefs();
      const row = rows.find(sameUser(userId));
      if (row?.briefAttempt?.status !== 'sending'
        || Date.parse(row.briefAttempt.updatedAt) > Date.parse(cutoffISO)) return;
      row.briefAttempt = { ...row.briefAttempt, status: 'unknown', error: 'Delivery could not be confirmed. Check Slack before sending again.' };
      writePrefs(rows);
    },

    async saveBriefAttemptDigest(userId, attemptId, digest) {
      const row = readPrefs().find(sameUser(userId));
      if (row?.briefAttempt?.id !== attemptId || row.briefAttempt.status !== 'building') return false;
      const all = readDigests();
      all[String(userId)] = digest;
      writeDigests(all);
      return true;
    },

    async releaseWrapup(userId, date) {
      const rows = readPrefs();
      const idx  = rows.findIndex(sameUser(userId));
      if (idx < 0 || rows[idx].lastWrapupDate !== date) return;
      rows[idx] = { ...rows[idx], lastWrapupDate: null };
      writePrefs(rows);
    },

    async saveWrapup(userId, wrapup) {
      const all = readWrapups();
      all[String(userId)] = wrapup;
      writeWrapups(all);
    },

    async getWrapup(userId) {
      return readWrapups()[String(userId)] ?? null;
    },

    async saveDigest(userId, digest) {
      const all = readDigests();
      all[String(userId)] = digest;
      writeDigests(all);
    },

    async getDigest(userId) {
      return readDigests()[String(userId)] ?? null;
    },
  };
}

// ─── JSON-file adapter — local dev / CI without DATABASE_URL ─────────────────

export function createJsonFileBriefStore(prefsPath, digestsPath, wrapupsPath) {
  return createFileBackedBriefStore({
    readPrefs:    () => readJsonState(prefsPath, []),
    writePrefs:   rows => writeJsonState(prefsPath, rows),
    readDigests:  () => readJsonState(digestsPath, {}),
    writeDigests: all => writeJsonState(digestsPath, all),
    readWrapups:  () => readJsonState(wrapupsPath, {}),
    writeWrapups: all => writeJsonState(wrapupsPath, all),
  });
}

// ─── In-memory adapter — tests only ───────────────────────────────────────────

export function createInMemoryBriefStore() {
  let prefs = [];
  let digests = {};
  let wrapups = {};
  return createFileBackedBriefStore({
    readPrefs:    () => prefs.map(r => ({ ...r })),
    writePrefs:   rows => { prefs = rows; },
    readDigests:  () => ({ ...digests }),
    writeDigests: all => { digests = all; },
    readWrapups:  () => ({ ...wrapups }),
    writeWrapups: all => { wrapups = all; },
  });
}
