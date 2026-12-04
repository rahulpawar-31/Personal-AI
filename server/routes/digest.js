import { logger } from '../lib/secureLogger.js';
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { digestLimiter } from '../middleware/rateLimiter.js';
import { runDigest, getLatestDigest } from '../lib/digest.js';
import { refreshWrapup, getLatestWrapup, wrapupViewer, withoutOpenTask, nextDate } from '../lib/wrapup.js';
import { dbGetBriefPrefs, dbSaveBriefPrefs, dbGetWrapup, dbSaveWrapup, dbRecoverBriefAttempt, dbTransitionBriefAttempt } from '../services/db.js';
import { ABANDONED_EXECUTION_MS } from '../lib/executionRecovery.js';
import { getUserCreds } from '../lib/creds.js';
import todoist from '../services/todoist.js';
import { effectiveSettings, validateBriefSettings, serverTimezone } from '../lib/briefSchedule.js';

const router = Router();

// Only the Slack page asks for `sendToSlack`; running the digest from Today
// just refreshes what the app shows.
router.post('/api/digest/run', requireAuth, digestLimiter, async (req, res) => {
  try {
    const digest = await runDigest(req.user.userId, { sendToSlack: req.body?.sendToSlack === true });
    res.json(digest);
  } catch (err) {
    logger.error('routes/digest:20', '[digest/run]', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/digest/latest', requireAuth, async (req, res) => {
  try {
    res.json(await getLatestDigest(req.user.userId));
  } catch (err) {
    logger.error('routes/digest:29', '[digest/latest]', err);
    res.status(500).json({ error: 'Could not load your latest digest' });
  }
});

// ─── End-of-day wrap-up ───────────────────────────────────────────────────────

// Turning the wrap-up off in Settings hides the card; the saved one is kept.
router.get('/api/wrapup/latest', requireAuth, async (req, res) => {
  try {
    const prefs = effectiveSettings(await dbGetBriefPrefs(req.user.userId));
    res.json(prefs.wrapupEnabled ? await getLatestWrapup(req.user.userId) : null);
  } catch (err) {
    logger.error('routes/digest:42', '[wrapup/latest]', err);
    res.status(500).json({ error: 'Could not load your latest wrap-up' });
  }
});

// One change to the saved wrap-up at a time per user. A move reads it and writes
// it back, so an overlapping move or refresh would let the later write bring back
// a task the earlier one had dropped, or undo the refresh.
const wrapupQueues = new Map();
function inQueue(key, job) {
  const run = (wrapupQueues.get(key) ?? Promise.resolve()).then(job, job);
  const tail = run.catch(() => {});
  wrapupQueues.set(key, tail);
  tail.then(() => {
    if (wrapupQueues.get(key) === tail) wrapupQueues.delete(key);
  });
  return run;
}

// Builds a wrap-up now and shows it in the app. It does not post to Slack. The
// card sends the date it is showing, so an earlier day is not replaced.
router.post('/api/wrapup/run', requireAuth, digestLimiter, async (req, res) => {
  const uid = req.user.userId;
  try {
    const wrapup = await inQueue(String(uid), () => refreshWrapup(uid, req.body?.date));
    if (!wrapup) return res.status(409).json({ error: 'This wrap-up is for a different day, so it was not replaced.' });
    res.json(wrapup);
  } catch (err) {
    logger.error('routes/digest:52', '[wrapup/run]', err);
    res.status(500).json({ error: 'Could not build your wrap-up' });
  }
});

// Moves one still-open Todoist task to the day after the wrap-up's date (not
// after the day the button is pressed), then drops it from the saved wrap-up so
// a reload does not offer it again.
router.post('/api/wrapup/move-to-tomorrow', requireAuth, async (req, res) => {
  const uid = req.user.userId;
  const taskId = typeof req.body?.taskId === 'string' || typeof req.body?.taskId === 'number' ? String(req.body.taskId) : '';
  if (!taskId) return res.status(400).json({ error: 'taskId is required' });
  try {
    const result = await inQueue(String(uid), async () => {
      // The stored copy, not the view: marks for newly connected sources are never saved.
      const saved = await dbGetWrapup(uid);
      const item = saved?.open?.find((t) => String(t.id) === taskId);
      if (!item?.canMove) return { status: 400, body: { error: 'That task cannot be moved to tomorrow' } };
      // Read before moving, so a failure here cannot report a completed move as failed.
      const view = await wrapupViewer(uid, saved);
      const moved = await todoist.updateTask(taskId, { dueDate: nextDate(saved.date) }, await getUserCreds(uid));
      if (!moved) return { status: 400, body: { error: 'Todoist is not connected' } };
      const next = withoutOpenTask(saved, taskId);
      await dbSaveWrapup(uid, next);
      return { status: 200, body: view(next) };
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    logger.error('routes/digest:89', '[wrapup/move]', err);
    res.status(500).json({ error: 'Could not move that task' });
  }
});

// What the Settings page shows. `timezoneSaved` is false until the user (or the
// page, on first visit) saves one; until then briefs follow the server's zone.
function briefSettingsResponse(row) {
  const settings = effectiveSettings(row);
  return { ...settings, timezoneSaved: Boolean(settings.timezone), serverTimezone: serverTimezone(), delivery: row?.briefAttempt ?? null };
}

router.get('/api/digest/settings', requireAuth, async (req, res) => {
  try {
    await dbRecoverBriefAttempt(req.user.userId, new Date(Date.now() - ABANDONED_EXECUTION_MS).toISOString());
    res.json(briefSettingsResponse(await dbGetBriefPrefs(req.user.userId)));
  } catch (err) {
    logger.error('routes/digest:105', '[digest/settings]', err);
    res.status(500).json({ error: 'Could not load your brief settings' });
  }
});

router.post('/api/digest/delivery/reconcile', requireAuth, digestLimiter, async (req, res) => {
  const body = req.body ?? {};
  if (
    !['sent', 'not_sent'].includes(body.outcome) ||
    (body.attemptId !== undefined && (typeof body.attemptId !== 'string' || body.attemptId.length > 100)) ||
    Object.keys(body).some((key) => !['outcome', 'attemptId'].includes(key))
  ) {
    return res.status(400).json({ error: 'Check Slack, then choose sent or not_sent.' });
  }
  try {
    const uid = req.user.userId;
    await dbRecoverBriefAttempt(uid, new Date(Date.now() - ABANDONED_EXECUTION_MS).toISOString());
    const row = await dbGetBriefPrefs(uid);
    const current = row?.briefAttempt;
    const attempt = !body.attemptId || body.attemptId === current?.id ? current : current?.previousUnconfirmed?.find((item) => item.id === body.attemptId);
    if (
      !attempt ||
      !(await dbTransitionBriefAttempt(uid, attempt.id, 'unknown', body.outcome === 'sent' ? 'complete' : 'not_delivered', {
        reconciled: true,
        reportedByUser: true,
        reportedOutcome: body.outcome,
        error: null,
        updatedAt: new Date().toISOString(),
      }))
    )
      return res.status(409).json({ error: 'This delivery has no unknown outcome to resolve.' });
    res.json(briefSettingsResponse(await dbGetBriefPrefs(uid)));
  } catch (error) {
    logger.error('brief.reconcile.failed', error);
    res.status(503).json({ error: 'Could not record the checked delivery' });
  }
});

router.put('/api/digest/settings', requireAuth, async (req, res) => {
  let patch;
  try {
    patch = validateBriefSettings(req.body);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  try {
    res.json(briefSettingsResponse(await dbSaveBriefPrefs(req.user.userId, patch)));
  } catch (err) {
    logger.error('routes/digest:120', '[digest/settings]', err);
    res.status(500).json({ error: 'Could not save your brief settings' });
  }
});

export default router;
