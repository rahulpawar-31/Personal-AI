import { logger } from '../lib/secureLogger.js';
// server/services/calendar.js
import { google } from 'googleapis';
import { getAuthClient } from './auth.js';
import llm from './llm.js';
import { getUserTimezone } from '../lib/userTimezone.js';
import { nextOccurrence, parseInZone, localHour } from '../lib/zonedTime.js';

async function cal(userId) {
  return google.calendar({ version: 'v3', auth: await getAuthClient(userId) });
}

// ─── Read events ──────────────────────────────────────────────────────────────

export async function getUpcoming(userId, maxResults = 10, { throwOnError = false } = {}) {
  try {
    const c   = await cal(userId);
    const res = await c.events.list({
      calendarId: 'primary',
      timeMin:    new Date().toISOString(),
      maxResults,
      singleEvents: true,
      orderBy:    'startTime',
    });

    return (res.data.items ?? []).map(formatEvent);
  } catch (err) {
    if (err.code === 401 || err.message?.includes('invalid_grant') || err.message?.includes('Token has been expired')) {
      const authErr = new Error('Google authentication required');
      authErr.code = 'GOOGLE_AUTH_REQUIRED';
      throw authErr;
    }
    logger.error('services/calendar:32', '[calendar] getUpcoming:', err);
    if (throwOnError) throw err;
    return [];
  }
}

export async function getWeekEvents(userId, { throwOnError = false } = {}) {
  try {
    const now  = new Date();
    const week = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const c    = await cal(userId);
    const res  = await c.events.list({
      calendarId:   'primary',
      timeMin:      now.toISOString(),
      timeMax:      week.toISOString(),
      singleEvents: true,
      orderBy:      'startTime',
      maxResults:   50,
    });
    return (res.data.items ?? []).map(formatEvent);
  } catch (err) {
    if (err.code === 401 || err.message?.includes('invalid_grant') || err.message?.includes('Token has been expired')) {
      const authErr = new Error('Google authentication required');
      authErr.code = 'GOOGLE_AUTH_REQUIRED';
      throw authErr;
    }
    logger.error('services/calendar:57', '[calendar] getWeekEvents:', err);
    if (throwOnError) throw err;
    return [];
  }
}

// Events that start between two instants, oldest first. Used by the end-of-day
// wrap-up to list the meetings that already happened today.
export async function getEventsBetween(userId, startISO, endISO, { throwOnError = false } = {}) {
  try {
    const c   = await cal(userId);
    const res = await c.events.list({
      calendarId:   'primary',
      timeMin:      startISO,
      timeMax:      endISO,
      singleEvents: true,
      orderBy:      'startTime',
      maxResults:   50,
    });
    return (res.data.items ?? []).map(formatEvent);
  } catch (err) {
    logger.error('services/calendar:77', '[calendar] getEventsBetween:', err);
    if (throwOnError) throw err;
    return [];
  }
}

function formatEvent(e) {
  return {
    id:          e.id,
    title:       e.summary ?? 'Untitled',
    start:       e.start?.dateTime ?? e.start?.date,
    end:         e.end?.dateTime   ?? e.end?.date,
    attendees:   (e.attendees ?? []).map(a => a.email),
    declined:    (e.attendees ?? []).some(a => a.self && a.responseStatus === 'declined'),
    description: e.description ?? '',
    location:    e.location ?? '',
    htmlLink:    e.htmlLink,
  };
}

// ─── Create event ─────────────────────────────────────────────────────────────

export async function createEvent(userId, title, startISO, durationMinutes = 60, description = '') {
  try {
    const tz    = await getUserTimezone(userId);
    // A time with no offset ("2026-10-30T15:00") means 3 PM for the user, not for the server.
    const start = parseInZone(startISO, tz) ?? new Date(startISO);
    if (isNaN(start)) throw new Error(`Invalid start time "${startISO}"`);
    const end   = new Date(start.getTime() + durationMinutes * 60 * 1000);

    const c   = await cal(userId);
    const res = await c.events.insert({
      calendarId: 'primary',
      requestBody: {
        summary:     title,
        description,
        start: { dateTime: start.toISOString(), timeZone: tz },
        end:   { dateTime: end.toISOString(),   timeZone: tz },
      },
    });
    return formatEvent(res.data);
  } catch (err) {
    logger.error('services/calendar:118', '[calendar] createEvent:', err);
    throw err;
  }
}

// ─── Create recurring event ───────────────────────────────────────────────────
// days: array of ISO weekday numbers 1=Mon … 7=Sun
// time: "HH:MM" (24-hour, local time)

const RRULE_DAY = { 1: 'MO', 2: 'TU', 3: 'WE', 4: 'TH', 5: 'FR', 6: 'SA', 7: 'SU' };
const ISO_TO_JS  = { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 0 }; // JS getDay() uses 0=Sun

// What Google is sent for a weekly event. `time` is the wall clock in `timezone`
// (the user's), so the first occurrence is that time on the next matching day
// there, whatever zone the server runs in. Pure, so it can be tested directly.
export function recurringEventBody({ title, description = '', days, time, durationMinutes = 60, timezone, now = new Date() }) {
  const byDay  = days.map(d => RRULE_DAY[d]).join(',');
  const jsDays = days.map(d => ISO_TO_JS[d]);
  const start  = nextOccurrence({ now, jsDays, time, timezone });
  if (!start) throw new Error('Could not find a matching weekday');
  const end = new Date(start.getTime() + durationMinutes * 60 * 1000);
  return {
    summary:    title,
    description,
    start:      { dateTime: start.toISOString(), timeZone: timezone },
    end:        { dateTime: end.toISOString(),   timeZone: timezone },
    recurrence: [`RRULE:FREQ=WEEKLY;BYDAY=${byDay}`],
  };
}

export async function createRecurringEvent(userId, title, days, time, durationMinutes = 60, description = '') {
  if (!days?.length) throw new Error('At least one day is required');
  if (!/^\d{1,2}:\d{2}$/.test(time)) throw new Error('time must be HH:MM');

  const timezone = await getUserTimezone(userId);

  try {
    const requestBody = recurringEventBody({ title, description, days, time, durationMinutes, timezone });
    const c   = await cal(userId);
    const res = await c.events.insert({ calendarId: 'primary', requestBody });
    return formatEvent(res.data);
  } catch (err) {
    logger.error('services/calendar:160', '[calendar] createRecurringEvent:', err);
    throw err;
  }
}

// ─── Conflict detection ───────────────────────────────────────────────────────

export async function scanConflicts(userId, options = {}) {
  const events    = await getWeekEvents(userId, options);
  const conflicts = [];

  // events are sorted by start time (getWeekEvents uses orderBy:'startTime'),
  // so for a fixed `a`, gapMin only grows as `b` moves later — safe to break
  // out of the inner loop once we're past both overlap and back-to-back range.
  for (let i = 0; i < events.length; i += 1) {
    const a = events[i];
    if (!a.start || !a.end) continue;
    const aEnd = new Date(a.end).getTime();

    for (let j = i + 1; j < events.length; j += 1) {
      const b = events[j];
      if (!b.start) continue;

      const bStart = new Date(b.start).getTime();
      const gapMin = (bStart - aEnd) / 60000;

      if (gapMin < 0) {
        conflicts.push({ type: 'overlap',      eventA: a, eventB: b, overlapMin: Math.abs(gapMin) });
      } else if (gapMin < 10) {
        conflicts.push({ type: 'back_to_back', eventA: a, eventB: b, gapMin });
      } else {
        break;
      }
    }
  }

  return conflicts;
}

// ─── Focus block protection ───────────────────────────────────────────────────

export async function blockFocusTime(userId, projectName = 'Deep work', minBlockMinutes = 90) {
  const events   = await getWeekEvents(userId);
  const blocks   = [];
  const timezone = await getUserTimezone(userId);

  // Intentionally sequential with early exit — only one focus block is ever
  // created per run (see `break` below), so at most one createEvent call
  // actually happens; there's nothing to parallelize.
  for (let i = 0; i < events.length - 1; i += 1) {
    const gapStart = new Date(events[i].end);
    const gapEnd   = new Date(events[i + 1].start);
    const gapMin   = (gapEnd - gapStart) / 60000;
    const hour     = localHour(gapStart, timezone);

    // Only block during working hours (9-16 local, so the block ends by 18) and gaps big enough
    if (gapMin >= minBlockMinutes && hour >= 9 && hour <= 16) {
      const created = await createEvent(
        userId,
        `Focus — ${projectName}`,
        gapStart.toISOString(),
        Math.min(gapMin, 120),
        'Auto-blocked by DevOS Agent. Marked busy.'
      );
      blocks.push(created);
      break; // one focus block per run
    }
  }

  return blocks;
}

// ─── Meeting brief ─────────────────────────────────────────────────────────────

export async function generateMeetingBrief(event) {
  try {
    const prompt = `Generate a concise pre-meeting brief for this calendar event.
Event: ${event.title}
Attendees: ${event.attendees.join(', ')}
Description/Agenda: ${event.description || 'None provided'}
Time: ${event.start}

Return a JSON object:
{
  "keyPoints": ["list of 3 agenda items or goals"],
  "suggestedTalkingPoints": ["2 suggested points to raise"],
  "prepAction": "one sentence on what to review beforehand"
}`;

    const brief = await llm.call(
      [{ role: 'user', content: prompt }],
      { taskType: 'brief', json: true }
    );

    return { event, brief };
  } catch (err) {
    logger.error('services/calendar:256', '[calendar] generateMeetingBrief:', err);
    return { event, brief: null };
  }
}

// ─── Find event by title (for chat commands that don't know the ID) ───────────

async function findByTitle(userId, title) {
  const events = await getUpcoming(userId, 30);
  const q = title.toLowerCase();
  return events.find(e => e.title.toLowerCase().includes(q)) ?? null;
}

// ─── Delete event ─────────────────────────────────────────────────────────────

export async function deleteEvent(userId, idOrTitle) {
  try {
    let eventId = idOrTitle;
    let title   = idOrTitle;
    // Heuristic: Google event IDs are long alphanumeric strings
    if (!/^\w{15,}$/.test(idOrTitle)) {
      const ev = await findByTitle(userId, idOrTitle);
      if (!ev) throw new Error(`No upcoming event found matching "${idOrTitle}"`);
      eventId = ev.id;
      title   = ev.title;
    }
    const c = await cal(userId);
    await c.events.delete({ calendarId: 'primary', eventId });
    return { deleted: true, id: eventId, title };
  } catch (err) {
    logger.error('services/calendar:286', '[calendar] deleteEvent:', err);
    throw err;
  }
}

// ─── Update event ─────────────────────────────────────────────────────────────
// patches: { title?, date?, duration? }

export async function updateEvent(userId, idOrTitle, patches = {}) {
  try {
    let eventId = idOrTitle;
    let current = null;
    if (!/^\w{15,}$/.test(idOrTitle)) {
      current = await findByTitle(userId, idOrTitle);
      if (!current) throw new Error(`No upcoming event found matching "${idOrTitle}"`);
      eventId = current.id;
    }

    const tz          = await getUserTimezone(userId);
    const requestBody = {};
    if (patches.title) requestBody.summary = patches.title;
    if (patches.date) {
      const start  = parseInZone(patches.date, tz) ?? new Date(patches.date);
      if (isNaN(start)) throw new Error(`Invalid start time "${patches.date}"`);
      const durMin = patches.duration ?? (current ? Math.round((new Date(current.end) - new Date(current.start)) / 60000) : 60);
      requestBody.start = { dateTime: start.toISOString(), timeZone: tz };
      requestBody.end   = { dateTime: new Date(start.getTime() + durMin * 60000).toISOString(), timeZone: tz };
    }

    const c   = await cal(userId);
    const res = await c.events.patch({ calendarId: 'primary', eventId, requestBody });
    return formatEvent(res.data);
  } catch (err) {
    logger.error('services/calendar:319', '[calendar] updateEvent:', err);
    throw err;
  }
}

export default { getUpcoming, getWeekEvents, getEventsBetween, createEvent, createRecurringEvent, deleteEvent, updateEvent, scanConflicts, blockFocusTime, generateMeetingBrief };
