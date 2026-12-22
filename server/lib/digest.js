import { logger } from './secureLogger.js';
import cron from 'node-cron';
import { randomUUID } from 'node:crypto';
import auth from '../services/auth.js';
import gmail from '../services/gmail.js';
import calendar from '../services/calendar.js';
import notion from '../services/notion.js';
import github from '../services/github.js';
import trello from '../services/trello.js';
import slack from '../services/slack.js';
import content from '../services/content.js';
import { getUserCreds, notionReady } from './creds.js';
import {
  dbListUsers,
  dbListBriefPrefs,
  dbClaimBriefAttempt,
  dbTransitionBriefAttempt,
  dbRecoverBriefAttempt,
  dbSaveBriefAttemptDigest,
  dbClaimCalendarCheck,
  dbSaveDigest,
  dbGetDigest,
} from '../services/db.js';
import { ABANDONED_EXECUTION_MS, executionTimeout } from './executionRecovery.js';
import { dueBriefDate, effectiveSettings } from './briefSchedule.js';
import { runDueWrapups } from './wrapup.js';
import { runDueAlerts } from './alerts.js';
import { readReportSource, reportCoverage, markNewlyConnected } from './reportSources.js';

const strict = { throwOnError: true };
const defaultDigestDeps = {
  creds: (userId) => (userId == null ? {} : getUserCreds(userId, { throwOnError: true })),
  connected: (userId) => auth.isConnected(userId),
  emails: (userId, creds) => gmail.triageInbox(userId, 15, { ...strict, apiKeys: creds }),
  events: (userId) => calendar.getUpcoming(userId, 5, strict),
  conflicts: (userId) => calendar.scanConflicts(userId, strict),
  notionTasks: (creds) => notion.getTasks(creds, strict),
  todoistTasks: async (creds) => (await import('../services/todoist.js')).default.getTasks('today | overdue', creds, strict),
  stalePRs: (creds) => github.forEachRepo((repo) => github.scanStalePRs(repo, 3, creds, strict), creds),
  staleCards: (creds) => trello.scanStaleCards(5, creds, strict),
  content: async (creds) => {
    const prs = await github.forEachRepo((repo) => github.getMergedPRs(undefined, repo, creds, strict), creds);
    return prs.length ? [await content.draftChangelog(undefined, creds, strict)] : [];
  },
};

// Which digest sources have what they need to be read. Building a digest and
// serving a saved one must agree on this.
function sourceConnections(userId, creds, deps) {
  const google = Boolean(userId && deps.connected(userId));
  const hasGithub = github.isConfigured(creds);
  return {
    gmail: google,
    calendar: google,
    conflicts: google,
    notion: notionReady(creds),
    todoist: Boolean(creds.TODOIST_API_KEY),
    github: hasGithub,
    trello: Boolean(creds.TRELLO_API_KEY && creds.TRELLO_TOKEN && creds.TRELLO_BOARD_ID),
    content: hasGithub,
  };
}

// Each source settles independently: one failed provider cannot erase another's data.
// Coverage describes bounded queries, never a promise to have scanned the whole account.
export async function buildDigest(userId, { now = () => new Date(), deps = defaultDigestDeps } = {}) {
  const creds = await deps.creds(userId);
  const connected = sourceConnections(userId, creds, deps);
  const definitions = {
    gmail: { label: 'Gmail triage', connected: connected.gmail, coverage: 'Up to 15 unread inbox messages', read: () => deps.emails(userId, creds) },
    calendar: { label: 'Upcoming calendar', connected: connected.calendar, coverage: 'Next 5 events in the primary calendar', read: () => deps.events(userId) },
    conflicts: {
      label: 'Calendar conflicts',
      connected: connected.conflicts,
      coverage: 'Up to 50 events in the next 7 days',
      read: () => deps.conflicts(userId),
    },
    notion: { label: 'Notion tasks', connected: connected.notion, coverage: 'Up to 20 tasks in the configured database', read: () => deps.notionTasks(creds) },
    todoist: {
      label: 'Todoist tasks',
      connected: connected.todoist,
      coverage: 'Today and overdue tasks returned by the provider',
      read: () => deps.todoistTasks(creds),
    },
    github: {
      label: 'GitHub stale PRs',
      connected: connected.github,
      coverage: 'Up to 20 open PRs per configured repository; stale for at least 3 days',
      read: () => deps.stalePRs(creds),
    },
    trello: {
      label: 'Trello stale cards',
      connected: connected.trello,
      coverage: 'Configured board cards stale for at least 5 days',
      read: () => deps.staleCards(creds),
    },
    content: {
      label: 'Release drafts',
      connected: connected.content,
      coverage: 'Merged in the last 7 days, from up to 30 recently updated closed PRs per repository',
      read: () => deps.content(creds),
    },
  };
  const entries = await Promise.all(Object.entries(definitions).map(async ([key, definition]) => [key, await readReportSource(definition, now)]));
  const got = Object.fromEntries(entries);
  const sources = Object.fromEntries(entries.map(([key, result]) => [key, result.source]));
  return {
    comms: { pending: got.gmail.data.filter((e) => e.priority !== 'P3'), archived: got.gmail.data.filter((e) => e.priority === 'P3').length },
    calendar: { events: got.calendar.data, conflicts: got.conflicts.data },
    tasks: {
      tasks: [...got.notion.data, ...got.todoist.data],
      blockers: [
        ...got.github.data.map((p) => ({ type: 'pr', title: p.title, id: p.id, source: 'github' })),
        ...got.trello.data.map((c) => ({ type: 'card', title: c.title, id: c.id, source: 'trello' })),
      ],
    },
    content: { drafts: got.content.data },
    sources,
    coverage: reportCoverage(sources),
    generatedAt: now().toISOString(),
  };
}

async function _runDigest(userId = null, { sendToSlack = false } = {}) {
  const digest = await buildDigest(userId);
  if (sendToSlack) await slack.sendDigest(digest, await getUserCreds(userId));
  return digest;
}

// Builds a user's digest and saves it as their latest. It goes to Slack only
// when the caller says so: the scheduled brief does for users who chose Slack,
// and the Slack page's "Run now" does. A run from the Today page or the chat
// agent only refreshes what the app shows.
export async function runDigest(userId = null, { sendToSlack = false } = {}) {
  const digest = await _runDigest(userId, { sendToSlack });
  if (userId !== null && userId !== undefined) {
    // A failed save must not lose a digest that was built (and maybe sent).
    await dbSaveDigest(userId, digest).catch((err) => logger.error('lib/digest:89', `[digest] could not save digest for user ${userId}:`, err));
  }
  return digest;
}

const defaultLatestDeps = {
  digest: dbGetDigest,
  creds: defaultDigestDeps.creds,
  connected: defaultDigestDeps.connected,
};

// The user's saved digest, with any source connected since it ran marked as not
// checked. If the connections cannot be read this fails rather than guessing.
export async function getLatestDigest(userId, deps = defaultLatestDeps) {
  const digest = await deps.digest(userId);
  if (!Object.values(digest?.sources ?? {}).some((s) => s.status === 'not_connected')) return digest;
  return markNewlyConnected(digest, sourceConnections(userId, await deps.creds(userId), deps));
}

const defaultBriefDeps = {
  listUsers: dbListUsers,
  listPrefs: dbListBriefPrefs,
  claim: dbClaimBriefAttempt,
  transition: dbTransitionBriefAttempt,
  recover: dbRecoverBriefAttempt,
  run: (userId, options) => _runDigest(userId, options),
  save: dbSaveBriefAttemptDigest,
  prepare: async (userId) => {
    const creds = await getUserCreds(userId);
    if (!creds.SLACK_BOT_TOKEN || !creds.SLACK_USER_ID) throw new Error('Slack is not connected');
    return creds;
  },
  send: (digest, creds) => slack.sendDigest(digest, creds),
};

// Sends the morning brief to every user whose chosen local time has just
// passed. Users come from the database (not the Google token files), so someone
// with Slack or Notion but no Google still gets one. Each user claims a fenced
// generation attempt. Only confirmed delivery (or a saved app-only brief)
// records the day as complete. Uncertain delivery never automatically resends.
// Returns the ids that completed in this tick.
export async function runDueBriefs({ now = new Date(), deps = defaultBriefDeps } = {}) {
  const [users, prefRows] = await Promise.all([deps.listUsers(), deps.listPrefs()]);
  const prefsById = new Map(prefRows.map((row) => [String(row.userId), row]));

  const due = [];
  for (const user of users) {
    if (user.isActive === false) continue;
    try {
      const row = prefsById.get(String(user.id));
      const prefs = effectiveSettings(row);
      if (!prefs.enabled) continue;
      const date = dueBriefDate({ now, time: prefs.time, timezone: prefs.timezone, lastSentDate: row?.lastSentDate });
      if (!date) continue;
      const startedAt = now.toISOString();
      const cutoff = new Date(now.getTime() - ABANDONED_EXECUTION_MS).toISOString();
      await deps.recover(user.id, cutoff);
      const attempt = { id: randomUUID(), date, status: 'building', startedAt, updatedAt: startedAt };
      if (!(await deps.claim(user.id, attempt, cutoff))) continue;
      due.push({ userId: user.id, attempt, sendToSlack: prefs.channel === 'slack' });
    } catch (error) {
      logger.error('brief.claim.failed', error);
    }
  }

  // Users in the same tick are independent; one failing must not stop the rest.
  const completed = await Promise.allSettled(
    due.map(async ({ userId, attempt, sendToSlack }) => {
      const move = (from, to, patch = {}) => deps.transition(userId, attempt.id, from, to, { updatedAt: now.toISOString(), ...patch });
      let digest, creds;
      try {
        // Generation may retry safely: the Slack write happens only below, after
        // its own persisted transition. Persisting the digest must succeed first.
        digest = await executionTimeout(deps.run(userId, { sendToSlack: false }));
        if (!(await deps.save(userId, attempt.id, digest))) return null;
        if (sendToSlack) creds = await deps.prepare(userId);
      } catch (error) {
        logger.error('brief.build.failed', error);
        await move('building', 'retryable_error', { error: 'The brief was not delivered. It will retry during the morning delivery window.' });
        return null;
      }
      if (!sendToSlack) return (await move('building', 'complete')) ? userId : null;
      if (!(await move('building', 'sending'))) return null; // stale worker lost its claim
      const delivery = Promise.resolve().then(() => deps.send(digest, creds));
      try {
        const receipt = await executionTimeout(delivery);
        if (!receipt) throw new Error('No Slack delivery receipt');
        return (await move('sending', 'complete', { receipt })) ? userId : null;
      } catch (error) {
        logger.error('brief.delivery.unknown', error);
        await move('sending', 'unknown', { error: 'Delivery could not be confirmed. Check Slack before sending again.' });
        if (error.code === 'EXECUTION_TIMEOUT')
          delivery
            .then(async (receipt) => {
              if (!receipt) return;
              if (!(await move('unknown', 'complete', { receipt }))) {
                await move('not_delivered', 'complete', { lateReceipt: receipt, actualDelivered: true });
              }
            })
            .catch((error) => logger.warn('brief.late_receipt.failed', error));
        return null;
      }
    })
  );
  for (const outcome of completed) if (outcome.status === 'rejected') logger.error('brief.state.failed', outcome.reason);
  return completed.filter((r) => r.status === 'fulfilled' && r.value !== null).map((r) => r.value);
}

export const CALENDAR_CHECK_TIME = '07:00';

// The 7 AM check for one user: warn on Slack about double-booked meetings today,
// then protect a focus block.
async function checkCalendarFor(userId) {
  const creds = await getUserCreds(userId);
  const conflicts = await calendar.scanConflicts(userId);
  if (conflicts.length) {
    await slack.sendAlert(
      `${conflicts.length} calendar conflict(s) today`,
      conflicts.map((c) => `${c.eventA.title} ↔ ${c.eventB.title}`).join('\n'),
      'high',
      creds
    );
  }
  await calendar.blockFocusTime(userId);
}

const defaultCalendarCheckDeps = {
  connectedUserIds: () => auth.getConnectedUserIds(),
  listPrefs: dbListBriefPrefs,
  claim: dbClaimCalendarCheck,
  check: checkCalendarFor,
};

// Runs the calendar check for every Google-connected user whose own 7:00 has
// just passed, in their saved timezone (the server's if they have not saved
// one). The local date is claimed first, so it runs once per user per day even
// across restarts or overlapping ticks. Returns the ids it ran for.
export async function runDueCalendarChecks({ now = new Date(), deps = defaultCalendarCheckDeps } = {}) {
  const prefRows = await deps.listPrefs();
  const prefsById = new Map(prefRows.map((row) => [String(row.userId), row]));

  const due = [];
  for (const userId of deps.connectedUserIds()) {
    try {
      const row = prefsById.get(String(userId));
      const date = dueBriefDate({ now, time: CALENDAR_CHECK_TIME, timezone: row?.timezone, lastSentDate: row?.lastCalendarCheckDate });
      if (!date) continue;
      if (!(await deps.claim(userId, date))) continue;
      due.push(userId);
    } catch (err) {
      logger.error('lib/digest:175', `[cron/calendar] user ${userId}:`, err);
    }
  }

  // Each user's calendar/Slack work is independent; one failing must not stop the rest.
  await Promise.allSettled(due.map((userId) => deps.check(userId).catch((err) => logger.error('lib/digest:181', `[cron/calendar] user ${userId}:`, err))));
  return due;
}

export function setupCronJobs() {
  // Morning brief: every 5 minutes, send to whoever's chosen local time has just
  // passed (see runDueBriefs). Replaces the old fixed 9 AM server-time job.
  cron.schedule('*/5 * * * *', () => {
    runDueBriefs().catch((err) => logger.error('lib/digest:190', '[cron/brief]', err));
  });

  // 7 AM calendar check: every 5 minutes, run it for whoever's own 7 AM has just
  // passed (see runDueCalendarChecks), not at 7 AM server time for everyone.
  cron.schedule('*/5 * * * *', () => {
    runDueCalendarChecks().catch((err) => logger.error('lib/digest:196', '[cron/calendar]', err));
  });

  // End-of-day wrap-up: every 5 minutes, for users who turned it on and whose
  // chosen local time has just passed (see runDueWrapups in wrapup.js).
  cron.schedule('*/5 * * * *', () => {
    runDueWrapups().catch((err) => logger.error('lib/digest:202', '[cron/wrapup]', err));
  });

  // Alerts for VIP mail and GitHub review requests: every 5 minutes, for users who
  // linked a channel (see runDueAlerts in alerts.js). Users with none are skipped.
  cron.schedule('*/5 * * * *', () => {
    runDueAlerts().catch((err) => logger.error('lib/digest:208', '[cron/alerts]', err));
  });

  // Pre-meeting briefs: every 5 min, check each connected user's next few
  // events for one starting in ~10 minutes and push a Slack brief. Dedup via
  // an in-memory set (resets on restart — worst case a brief re-sends once,
  // never worse) since events aren't otherwise persisted anywhere to key off.
  const briefedEvents = new Set();
  cron.schedule('*/5 * * * *', async () => {
    // Sequential on purpose: each upcoming meeting a user is briefed on costs an
    // LLM call and a Slack post, and running users in parallel would burst the
    // provider's rate limit. Users without Slack or a matching event make none.
    for (const userId of auth.getConnectedUserIds()) {
      try {
        const creds = await getUserCreds(userId);
        if (!creds.SLACK_BOT_TOKEN) continue; // nothing to deliver to — skip the LLM call
        const events = await calendar.getUpcoming(userId, 5);
        for (const event of events) {
          if (!event.start?.includes('T')) continue; // all-day event, no meeting time
          const minsUntil = (new Date(event.start) - Date.now()) / 60000;
          const key = `${userId}:${event.id}`;
          if (minsUntil < 8 || minsUntil > 13 || briefedEvents.has(key)) continue;
          briefedEvents.add(key);
          const { brief } = await calendar.generateMeetingBrief(event);
          if (!brief) continue;
          const lines = [
            `*${event.title}* starts in ${Math.round(minsUntil)} min`,
            ...(brief.keyPoints ?? []).map((p) => `• ${p}`),
            brief.prepAction ? `_Prep: ${brief.prepAction}_` : null,
          ].filter(Boolean);
          await slack.sendAlert('Pre-meeting brief', lines.join('\n'), 'normal', creds);
        }
      } catch (err) {
        logger.error('lib/digest:241', `[cron/meeting-brief] user ${userId}:`, err);
      }
    }
    // Bound memory — briefed keys older than a day are irrelevant since the
    // 8-13 min window means an event can only ever match once anyway.
    if (briefedEvents.size > 500) briefedEvents.clear();
  });
}
