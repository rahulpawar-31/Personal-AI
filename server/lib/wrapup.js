import { logger } from './secureLogger.js';
// server/lib/wrapup.js
// The end-of-day wrap-up: what got done today, what is still open (and can move
// to tomorrow), the meetings that happened, and a standup draft to copy.
//
// Built from the same sources as the morning brief (Todoist, Notion, Google
// Calendar), scheduled like it (per user, in their timezone, once a day, with the
// last-sent date saved), delivered the same way (Slack if they chose it; the
// latest one is always saved so the app can show it).
//
// The standup draft is plain text built from the lists. It makes no AI call, so
// a wrap-up always goes out, costs nothing to build, and reads the same way
// every day.
import auth from '../services/auth.js';
import todoist from '../services/todoist.js';
import * as notion from '../services/notion.js';
import calendar from '../services/calendar.js';
import slack from '../services/slack.js';
import { getUserCreds, notionReady } from './creds.js';
import { getUserTimezone } from './userTimezone.js';
import { dueBriefDate, effectiveSettings } from './briefSchedule.js';
import { zonedInstant, localDate } from './zonedTime.js';
import { readReportSource, reportCoverage, reportCaveat, markNewlyConnected } from './reportSources.js';
import { dbListUsers, dbListBriefPrefs, dbClaimWrapup, dbReleaseWrapup, dbSaveWrapup, dbGetWrapup } from '../services/db.js';

// How many items of each kind a message lists before saying "and N more".
export const MAX_LISTED = 8;

// ─── Pure pieces ──────────────────────────────────────────────────────────────

// The start of the user's local day, as an ISO instant.
export function dayStartISO(now, timezone) {
  return zonedInstant(localDate(now, timezone), '00:00', timezone).toISOString();
}

// Tasks completed since `startISO`, each listed once, newest first.
export function completedSince(tasks, startISO) {
  const start = Date.parse(startISO);
  const seen = new Set();
  return tasks
    .filter((t) => t?.completedAt && Date.parse(t.completedAt) >= start)
    .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))
    .filter((t) => {
      const key = `${t.source}:${t.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

// The app's own focus blocks (see calendar.blockFocusTime) are time the user
// set aside, not meetings.
const isFocusBlock = (e) => String(e.title ?? '').startsWith('Focus — ');

// Meetings that have finished: timed events (not all-day) that ended by `now`,
// leaving out ones the user declined and the app's own focus blocks.
export function meetingsSoFar(events, now) {
  return events
    .filter((e) => e?.start && String(e.start).includes('T') && e.end && Date.parse(e.end) <= now.getTime())
    .filter((e) => !e.declined && !isFocusBlock(e))
    .map((e) => ({ id: e.id, title: e.title, start: e.start, end: e.end }));
}

// The calendar date after `date` ('YYYY-MM-DD'), for "move to tomorrow": the
// day after the wrap-up's own day, however long after it the button is pressed.
export function nextDate(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

// Whether a task belongs in "still open". A Todoist task is open until it is
// done, and the list is already limited to today and overdue. Notion tasks have
// no due date, so the whole backlog would be "open"; only the ones the user is
// working on (the board's In progress column) count as today's.
export function isOpenToday(t) {
  if (t?.status === 'Done') return false;
  if (t?.source === 'notion') return /^in progress$/i.test(String(t.status ?? '').trim());
  return true;
}

// A recurring Todoist task you finished today comes back as the next occurrence,
// which can still be due today or overdue. It is done for today, so it is not
// "still open". Matched by id first. Todoist's completed list does not always
// carry the open task's id, so a done item whose id matched nothing falls back to
// its title, and then hides at most one open recurring task: two different
// recurring tasks with the same title are not both hidden by finishing one.
export function withoutDoneRecurring(open, done) {
  const doneTodoist = done.filter((t) => t.source === 'todoist');
  const isRecurring = (t) => t.source === 'todoist' && t.recurring;
  const doneIds = new Set(doneTodoist.map((t) => String(t.id)));
  const openIds = new Set(open.filter(isRecurring).map((t) => String(t.id)));
  const hidden = new Set(open.filter((t) => isRecurring(t) && doneIds.has(String(t.id))));
  // Done items that matched an open task by id are accounted for; the rest are
  // matched by title, one open recurring task per done item.
  const byTitle = doneTodoist.filter((t) => !openIds.has(String(t.id)));
  for (const d of byTitle) {
    const match = open.find((t) => isRecurring(t) && !hidden.has(t) && t.title === d.title);
    if (match) hidden.add(match);
  }
  return open.filter((t) => !hidden.has(t));
}

const more = (total, shown) => (total > shown ? ` (+${total - shown} more)` : '');
const titles = (list, n = MAX_LISTED) =>
  list
    .slice(0, n)
    .map((i) => i.title)
    .join('; ') + more(list.length, n);

// Notion does not record when a task was finished, so its "done today" is "edited
// today" (see notion.getCompletedSince). That is fine to show with a caveat, but
// not to put in a note that gets pasted to other people as fact.
export const NOTION_DONE_NOTE = 'Notion does not record when a task was finished, so its tasks are counted when they were last edited today.';

// A short note to paste into a standup channel. Empty when there is nothing to say.
export function standupDraft({ done, open, meetings, sources }) {
  const caveat = sources ? reportCaveat({ sources }) : '';
  const lines = caveat ? [caveat] : [];
  const doneForStandup = done.filter((t) => t.source !== 'notion');
  if (doneForStandup.length) lines.push(`Done: ${titles(doneForStandup)}`);
  if (meetings.length) lines.push(`Meetings: ${titles(meetings)}`);
  if (open.length) lines.push(`Carrying over: ${titles(open)}`);
  return lines.join('\n');
}

// The saved shape. Only Todoist tasks can move to tomorrow: Notion tasks here
// have no due date to change. A recurring Todoist task stays put too, because
// giving it a new due date would turn it into a one-off.
export function composeWrapup({ date, now = new Date(), done = [], open = [], meetings = [], sources }) {
  const doneItems = done.map((t) => ({ id: t.id, title: t.title, source: t.source }));
  const openItems = open.map((t) => ({
    id: t.id,
    title: t.title,
    source: t.source,
    due: t.due ?? null,
    canMove: t.source === 'todoist' && !t.recurring,
  }));
  return {
    date,
    generatedAt: now.toISOString(),
    // Nothing finished and nothing left: say so briefly. Meetings alone do not make a wrap-up.
    empty: doneItems.length === 0 && openItems.length === 0,
    done: doneItems,
    open: openItems,
    meetings,
    standup: standupDraft({ done: doneItems, open: openItems, meetings, sources }),
    ...(sources ? { sources, coverage: reportCoverage(sources) } : {}),
  };
}

// Drops one open task after it has been moved to tomorrow.
export function withoutOpenTask(wrapup, taskId) {
  const open = wrapup.open.filter((t) => String(t.id) !== String(taskId));
  const next = { ...wrapup, open };
  next.empty = next.done.length === 0 && open.length === 0;
  next.standup = standupDraft({ done: next.done, open, meetings: next.meetings, sources: next.sources });
  return next;
}

function dateLabel(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

const bullets = (list, n = MAX_LISTED) => [...list.slice(0, n).map((i) => `• ${i.title}`), ...(list.length > n ? [`…and ${list.length - n} more`] : [])];

// The Slack message.
export function formatWrapupSlack(w) {
  const head = `*End of day, ${dateLabel(w.date)}*`;
  const caveat = reportCaveat(w);
  if (w.empty) {
    const met = w.meetings.length ? ` You had ${w.meetings.length} ${w.meetings.length === 1 ? 'meeting' : 'meetings'}.` : '';
    return caveat
      ? `${head}\n${caveat}\nNo task results are available from the sources checked.${met}`
      : `${head}\nNo completed or open tasks in the sources checked.${met}`;
  }
  const parts = [head, ...(caveat ? [caveat] : [])];
  if (w.done.length) parts.push(`*Done today (${w.done.length})*`, ...bullets(w.done));
  if (w.done.some((t) => t.source === 'notion')) parts.push(`_${NOTION_DONE_NOTE}_`);
  if (w.open.length) parts.push(`*Still open (${w.open.length})*`, ...bullets(w.open));
  if (w.meetings.length) parts.push(`*Meetings (${w.meetings.length})*`, ...bullets(w.meetings));
  if (w.standup) parts.push('*Standup draft*', ...w.standup.split('\n').map((l) => `> ${l}`));
  return parts.join('\n');
}

// ─── Gathering ────────────────────────────────────────────────────────────────

const defaultGatherDeps = {
  timezone: getUserTimezone,
  creds: (userId) => getUserCreds(userId, { throwOnError: true }),
  connected: (userId) => auth.isConnected(userId),
  todoistDone: (creds) => todoist.getRecentlyCompleted(creds, 2, { throwOnError: true }),
  todoistOpen: (creds) => todoist.getTasks('today | overdue', creds, { throwOnError: true }),
  notionDone: (creds, sinceISO) => (notionReady(creds) ? notion.getCompletedSince(creds, sinceISO, { throwOnError: true }) : []),
  notionOpen: (creds) => (notionReady(creds) ? notion.getTasks(creds, { throwOnError: true }) : []),
  events: (userId, startISO, endISO) => calendar.getEventsBetween(userId, startISO, endISO, { throwOnError: true }),
};

// Which wrap-up sources have what they need to be read. Building a wrap-up and
// serving a saved one must agree on this.
function wrapupConnections(userId, creds, deps) {
  const hasTodoist = Boolean(creds.TODOIST_API_KEY);
  const hasNotion = notionReady(creds);
  return {
    todoistDone: hasTodoist,
    todoistOpen: hasTodoist,
    notionDone: hasNotion,
    notionOpen: hasNotion,
    events: Boolean(deps.connected(userId)),
  };
}

// Reads the user's tasks and calendar and composes today's wrap-up. A source
// that fails is left out (and logged) rather than failing the whole wrap-up.
export async function buildWrapup(userId, { now = new Date(), deps = defaultGatherDeps } = {}) {
  const timezone = await deps.timezone(userId);
  const date = localDate(now, timezone);
  const startISO = dayStartISO(now, timezone);
  const creds = await deps.creds(userId);
  const connected = wrapupConnections(userId, creds, deps);

  const definitions = {
    todoistDone: {
      label: 'Todoist completed tasks',
      connected: connected.todoistDone,
      coverage: 'Completed in the last 2 days; up to 3 pages of 200 tasks',
      read: () => deps.todoistDone(creds),
    },
    notionDone: {
      label: 'Notion completed tasks',
      connected: connected.notionDone,
      coverage: 'Up to 50 Done tasks edited since local midnight; edit time is not completion time',
      read: () => deps.notionDone(creds, startISO),
    },
    todoistOpen: {
      label: 'Todoist open tasks',
      connected: connected.todoistOpen,
      coverage: 'Today and overdue tasks returned by the provider',
      read: () => deps.todoistOpen(creds),
    },
    notionOpen: {
      label: 'Notion open tasks',
      connected: connected.notionOpen,
      coverage: 'Up to 20 tasks; only In progress tasks count as today',
      read: () => deps.notionOpen(creds),
    },
    events: {
      label: 'Calendar meetings',
      connected: connected.events,
      coverage: 'Up to 50 primary-calendar events between local midnight and this report',
      read: () => deps.events(userId, startISO, now.toISOString()),
    },
  };
  const entries = await Promise.all(Object.entries(definitions).map(async ([key, definition]) => [key, await readReportSource(definition)]));
  const got = Object.fromEntries(entries.map(([key, result]) => [key, result.data]));
  const sources = Object.fromEntries(entries.map(([key, result]) => [key, result.source]));

  const done = completedSince([...got.todoistDone, ...got.notionDone], startISO);
  return composeWrapup({
    date,
    now,
    sources,
    done,
    open: withoutDoneRecurring([...got.todoistOpen, ...got.notionOpen].filter(isOpenToday), done),
    meetings: meetingsSoFar(got.events, now),
  });
}

const defaultRunDeps = {
  timezone: getUserTimezone,
  build: buildWrapup,
  save: dbSaveWrapup,
  creds: (userId) => (userId == null ? {} : getUserCreds(userId, { throwOnError: true })),
  send: (text, creds) => slack.sendDM(text, creds),
};

// One change to a user's saved wrap-up at a time. A run builds a report and saves
// it; a move reads it and writes it back. Overlapping, the later write would bring
// back a moved task or replace a newer report. Held in memory, so it covers one
// server process.
const turns = new Map();
export function inWrapupTurn(userId, job) {
  const key = String(userId);
  const run = (turns.get(key) ?? Promise.resolve()).then(job, job);
  const tail = run.catch(() => {});
  turns.set(key, tail);
  tail.then(() => {
    if (turns.get(key) === tail) turns.delete(key);
  });
  return run;
}

// A provider call that never answers must not hold the user's turn for ever.
export const BUILD_LIMIT_MS = 90_000;

async function withinLimit(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`wrap-up not built within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

// Builds a user's wrap-up and saves it as their latest. It goes to Slack only
// when asked (the scheduled one does for users who chose Slack). With `mustSave`
// a failed save fails the run, so the app never shows a report that the next
// reload would swap back for the old one. With `onlyDate` the run is for that day
// alone: if the user's date is different once their turn comes, nothing is built
// and the result is null.
export async function runWrapup(
  userId,
  { sendToSlack = false, mustSave = false, onlyDate, now, clock = () => new Date(), buildLimitMs = BUILD_LIMIT_MS, deps = defaultRunDeps } = {}
) {
  const wrapup = await inWrapupTurn(userId, async () => {
    // Read and checked here, not before queueing: the wait can cross the user's midnight.
    const at = now ?? clock();
    if (onlyDate !== undefined && onlyDate !== localDate(at, await deps.timezone(userId))) return null;
    const built = await withinLimit(deps.build(userId, { now: at }), buildLimitMs);
    try {
      await deps.save(userId, built);
    } catch (err) {
      if (mustSave) throw err;
      // Otherwise a failed save must not lose a wrap-up that was built (and maybe sent).
      logger.error('lib/wrapup:236', `[wrapup] could not save for user ${userId}:`, err);
    }
    return built;
  });
  if (!wrapup) return null;
  // A day with nothing done and nothing open stays in the app: a DM saying so
  // every weekend and holiday is noise. The send is outside the user's turn, so a
  // slow Slack does not hold up the app.
  if (sendToSlack && (!wrapup.empty || (wrapup.sources && reportCaveat(wrapup)))) await deps.send(formatWrapupSlack(wrapup), await deps.creds(userId));
  return wrapup;
}

const defaultRefreshDeps = { timezone: getUserTimezone, run: runWrapup, clock: () => new Date() };

// Rebuilds today's wrap-up for the app (never to Slack). A caller that names the
// day it is showing gets null when that is not today in the user's timezone, so
// refreshing an earlier wrap-up cannot replace it with today's.
export async function refreshWrapup(userId, shownDate, { deps = defaultRefreshDeps } = {}) {
  // The time is read when the user's turn comes (see runWrapup's onlyDate).
  const wrapup = await deps.run(userId, { mustSave: true, onlyDate: shownDate, clock: deps.clock });
  if (!wrapup) return null;
  // The build itself can cross midnight, so this is worked out after it.
  return { ...wrapup, refreshable: wrapup.date === localDate(deps.clock(), await deps.timezone(userId)) };
}

const defaultLatestDeps = {
  saved: dbGetWrapup,
  creds: defaultGatherDeps.creds,
  connected: defaultGatherDeps.connected,
  timezone: getUserTimezone,
  now: () => new Date(),
};

// Returns how to show a saved wrap-up now: a copy saying whether it is still
// today's in the user's timezone (so can be refreshed), with any source connected
// since it was built marked as not checked. Show the result; never save it. If
// the connections cannot be read this fails.
export async function wrapupViewer(userId, saved, deps = defaultLatestDeps) {
  if (!saved) return (w) => w;
  const today = localDate(deps.now(), await deps.timezone(userId));
  const mayHaveNew = Object.values(saved.sources ?? {}).some((s) => s.status === 'not_connected');
  const connections = mayHaveNew ? wrapupConnections(userId, await deps.creds(userId), deps) : null;
  return (wrapup) => {
    const marked = connections ? markNewlyConnected(wrapup, connections) : wrapup;
    const shown = marked === wrapup ? wrapup : { ...marked, standup: standupDraft(marked) };
    return { ...shown, refreshable: wrapup.date === today };
  };
}

// The user's saved wrap-up, as it should be shown now.
export async function getLatestWrapup(userId, deps = defaultLatestDeps) {
  const saved = await deps.saved(userId);
  return (await wrapupViewer(userId, saved, deps))(saved);
}

// ─── Scheduling ───────────────────────────────────────────────────────────────

const defaultDueDeps = {
  listUsers: dbListUsers,
  listPrefs: dbListBriefPrefs,
  claim: dbClaimWrapup,
  release: dbReleaseWrapup,
  run: runWrapup,
};

// Sends the wrap-up to every user who turned it on and whose chosen local time
// has just passed. Same rules as the morning brief (runDueBriefs): users come
// from the database, the local date is claimed before the wrap-up is built so a
// restart or overlapping tick cannot send a second one that day, and one user
// failing does not stop the rest. A user whose wrap-up fails has the day's
// claim given back, so a later tick in the window tries again. Returns the ids
// it ran for.
export async function runDueWrapups({ now = new Date(), deps = defaultDueDeps } = {}) {
  const [users, prefRows] = await Promise.all([deps.listUsers(), deps.listPrefs()]);
  const prefsById = new Map(prefRows.map((row) => [String(row.userId), row]));

  const due = [];
  for (const user of users) {
    if (user.isActive === false) continue;
    const row = prefsById.get(String(user.id));
    const prefs = effectiveSettings(row);
    if (!prefs.wrapupEnabled) continue;
    const date = dueBriefDate({ now, time: prefs.wrapupTime, timezone: prefs.timezone, lastSentDate: row?.lastWrapupDate });
    if (!date) continue;
    if (!(await deps.claim(user.id, date))) continue;
    due.push({ userId: user.id, date, sendToSlack: prefs.channel === 'slack' });
  }

  await Promise.allSettled(
    due.map(({ userId, date, sendToSlack }) =>
      deps.run(userId, { sendToSlack, now }).catch(async (err) => {
        logger.error('lib/wrapup:282', `[cron/wrapup] user ${userId}:`, err);
        await deps.release?.(userId, date).catch((e) => logger.error('lib/wrapup:283', `[cron/wrapup] could not release user ${userId}:`, e));
      })
    )
  );
  return due.map((d) => d.userId);
}
