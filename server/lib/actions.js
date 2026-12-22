import { logger } from './secureLogger.js';
import llm from '../services/llm.js';
import notion from '../services/notion.js';
import gmail from '../services/gmail.js';
import calendar from '../services/calendar.js';
import github from '../services/github.js';
import { stoppedResult } from './notStarted.js';
import trello from '../services/trello.js';
import content from '../services/content.js';
import todoist from '../services/todoist.js';
import memory from '../services/memory.js';
import { runDigest, getLatestDigest } from './digest.js';
import { notionReady } from './creds.js';
import { resolveTimezone } from './briefSchedule.js';
import { getUserTimezone } from './userTimezone.js';
import { zonedInstant, parseInZone, localDate, addDays, weekdayOf } from './zonedTime.js';

// ─── Intent sets ─────────────────────────────────────────────────────────────

export const TASK_ACTION_INTENTS = new Set(['add_task', 'update_task', 'delete_task', 'get_tasks']);
export const CALENDAR_ACTION_INTENTS = new Set(['create_event', 'update_event', 'delete_event', 'get_calendar', 'scan_conflicts', 'block_focus_time']);
export const GITHUB_ACTION_INTENTS = new Set([
  'create_issue',
  'delete_issue',
  'close_issue',
  'reopen_issue',
  'update_issue',
  'comment_issue',
  'close_pr',
  'get_issues',
  'get_prs',
]);
export const EMAIL_ACTION_INTENTS = new Set(['draft_email', 'send_email', 'get_emails', 'get_emails_range', 'archive_email']);
export const DIGEST_ACTION_INTENTS = new Set(['run_digest', 'get_digest']);
export const QUERY_INTENTS_SET = new Set([
  'get_tasks',
  'get_emails',
  'get_emails_range',
  'get_calendar',
  'get_notes',
  'get_prs',
  'get_trello',
  'get_digest',
  'get_issues',
]);

// Write-capable intents that are destructive or externally visible (send,
// cancel, delete, or create/update something a person or another system will
// see) — see PRD P4 / SEC-2. Any route that lets an *autonomous* classifier
// (the /api/chat intent classifier, or the LangChain /api/chat/agent tools —
// see mkPending in langchain-agent.js) pick these must queue them as a
// pending_actions row (dbCreatePendingAction) instead of running them via
// executeAction, so a human approves/rejects via /api/actions/:id/approve|
// reject first. This is the single source of truth for that gate — both chat
// engines import it so the confirmation requirement can't drift between them.
//
// Deliberately NOT included (kept immediate — low risk, reviewed for P4):
//   - get_*            read-only
//   - draft_email, draft_linkedin  save a draft only; nothing is sent/posted
//   - archive_email    reversible, visible only to the user's own inbox
//   - add_vip          internal preference, no external side effect
//   - run_digest       just triggers the digest compute job, not a write itself
export const CONFIRM_REQUIRED_INTENTS = new Set([
  'add_task',
  'update_task',
  'delete_task',
  'create_note',
  'create_event',
  'update_event',
  'delete_event',
  'block_focus_time',
  'send_email',
  'create_issue',
  'delete_issue',
  'close_issue',
  'reopen_issue',
  'update_issue',
  'comment_issue',
  'close_pr',
  'save_memory',
]);

export const ACTION_STATUS = {
  add_task: 'Adding task…',
  update_task: 'Updating task…',
  delete_task: 'Deleting task…',
  get_tasks: 'Fetching tasks…',
  create_note: 'Creating note…',
  get_notes: 'Fetching notes…',
  draft_email: 'Drafting email…',
  send_email: 'Sending email…',
  get_emails: 'Checking inbox…',
  get_emails_range: 'Fetching emails…',
  archive_email: 'Archiving email…',
  create_event: 'Creating calendar event…',
  update_event: 'Updating event…',
  delete_event: 'Deleting event…',
  get_calendar: 'Checking calendar…',
  scan_conflicts: 'Scanning for conflicts…',
  block_focus_time: 'Blocking focus time…',
  get_prs: 'Fetching pull requests…',
  get_issues: 'Fetching issues…',
  create_issue: 'Creating issue…',
  close_issue: 'Closing issue…',
  run_digest: 'Running digest…',
  draft_linkedin: 'Drafting LinkedIn post…',
  get_trello: 'Fetching Trello board…',
  general_chat: 'Thinking…',
};

// ─── Schema ───────────────────────────────────────────────────────────────────

export const AGENT_SCHEMA = `{"actions":[{"intent":"add_task|update_task|delete_task|get_tasks|create_note|get_notes|draft_email|send_email|get_emails|get_emails_range|archive_email|create_event|update_event|delete_event|get_calendar|scan_conflicts|block_focus_time|get_prs|get_issues|create_issue|delete_issue|close_issue|reopen_issue|update_issue|comment_issue|close_pr|get_trello|run_digest|get_digest|add_vip|save_memory|draft_linkedin|general_chat","params":{"title":null,"body":null,"to":null,"date":null,"startDate":null,"endDate":null,"duration":null,"status":null,"taskId":null,"email":null,"source":null,"memKey":null,"memValue":null,"labels":null,"repo":null,"recurring":false,"days":null,"time":null}}],"reply":"brief reply"}`;

// ─── Date helpers ─────────────────────────────────────────────────────────────

export function buildDateAnchors() {
  const now = new Date();
  const iso = (d) => d.toISOString().slice(0, 10);
  const add = (n) => new Date(now.getTime() + n * 86400000);
  const prevWeekday = (wday) => {
    const d = new Date(now);
    d.setDate(d.getDate() - ((d.getDay() - wday + 7) % 7 || 7));
    return d;
  };
  return [
    `today=${iso(now)}`,
    `yesterday=${iso(add(-1))}`,
    `2_days_ago=${iso(add(-2))}`,
    `3_days_ago=${iso(add(-3))}`,
    `7_days_ago=${iso(add(-7))}`,
    `30_days_ago=${iso(add(-30))}`,
    `last_monday=${iso(prevWeekday(1))}`,
    `last_friday=${iso(prevWeekday(5))}`,
  ].join(', ');
}

export function buildRoutingRules() {
  return `
ROUTING RULES (follow exactly):
- "what do I have today / what's on today / show my day / what's my schedule" → TWO actions: get_calendar AND get_tasks (both in the actions array)
- "show my calendar / upcoming events / what meetings do I have" → intent:get_calendar
- "show my tasks / open tasks / todo list" → intent:get_tasks
- "add task / todo / reminder" → intent:add_task → Todoist only
- "add note / write note / save note" → intent:create_note → Notion only
- "read emails from <date>" → intent:get_emails_range, resolve dates using anchors: ${buildDateAnchors()}
- "add event tomorrow at 3pm / on May 20 at 2pm" → intent:create_event, date must be ISO format YYYY-MM-DDTHH:MM using date anchors above; duration in minutes
- "add event on Monday and Wednesday at 3pm" → intent:create_event, set recurring:true, days:[1,3] (Mon=1,Tue=2,Wed=3,Thu=4,Fri=5,Sat=6,Sun=7), time:"15:00", title
- "create issue in <repo>" → intent:create_issue, set repo to EXACTLY the repo name mentioned; NEVER create in a repo not mentioned
- "issues in <repo> / summary of <repo>" → intent:get_issues, set repo to the repo mentioned
- NEVER guess a repo; if no repo is mentioned and multiple are configured, ask the user which repo
- "delete event X / cancel meeting X" → intent:delete_event, title:X
- "reschedule event X to tomorrow at 3pm" → intent:update_event, title:X (to find it), date:ISO, duration optional
- "rename event X to Y" → intent:update_event, title:X, body:Y (body = new title)
- "delete task / remove task" → intent:delete_task, taskId if known, else title to search
- "rename task X to Y" → intent:update_task, taskId:X, title:Y
- "delete issue #N / remove issue #N / permanently delete issue #N" → intent:delete_issue, taskId:N (number only), repo; this uses GraphQL to truly delete
- "close issue #N" → intent:close_issue, taskId:N, repo (keeps issue, just closes it)
- "reopen issue #N" → intent:reopen_issue, taskId:N, repo
- "update issue #N title/body/labels" → intent:update_issue, taskId:N, title/body/labels, repo
- "comment on issue #N: ..." → intent:comment_issue, taskId:N, body:comment, repo
- "close PR #N / delete PR #N" → intent:close_pr, taskId:N, repo
- NEVER respond with general_chat for any GitHub issue/PR action — always use the correct intent
- NEVER respond with general_chat when the user asks about their calendar, tasks, emails, or PRs — always use the correct data-fetching intent`.trim();
}

// Turns what the agent or user said into an exact instant (ISO string, UTC).
// `timezone` is the user's: "tomorrow at 3pm" and "2026-10-30T15:00" mean 3 PM
// there, whatever zone the server runs in. A full timestamp with an offset is
// used as is. A date with no time means 09:00. Formats only the JS engine can
// read ("Oct 30 2026 3pm") still go through `new Date`, which assumes the
// server's zone when there is no offset.
export function resolveDate(raw, timezone = null, now = new Date()) {
  if (!raw) return null;
  const tz = resolveTimezone(timezone);

  const parsed = parseInZone(String(raw), tz);
  if (parsed) return parsed.toISOString();
  const direct = new Date(raw);
  if (!isNaN(direct)) return direct.toISOString();

  const s = String(raw).toLowerCase().trim();
  const today = localDate(now, tz);
  const at = (date) => {
    const t = extractTime(s);
    const time = t ? `${String(t.h).padStart(2, '0')}:${String(t.m).padStart(2, '0')}` : '09:00';
    return zonedInstant(date, time, tz).toISOString();
  };

  for (const [kw, offset] of Object.entries({ today: 0, tomorrow: 1, yesterday: -1 })) {
    if (s.includes(kw)) return at(addDays(today, offset));
  }

  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  for (let i = 0; i < days.length; i += 1) {
    if (s.includes(days[i])) {
      const diff = (i - weekdayOf(today) + 7) % 7 || 7;
      return at(addDays(today, diff));
    }
  }
  return null;
}

function extractTime(s) {
  const m12 = s.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (m12) {
    let h = parseInt(m12[1], 10);
    const min = parseInt(m12[2] ?? '0', 10);
    if (m12[3].toLowerCase() === 'pm' && h !== 12) h += 12;
    if (m12[3].toLowerCase() === 'am' && h === 12) h = 0;
    return { h, m: min };
  }
  const m24 = s.match(/(\d{1,2}):(\d{2})/);
  if (m24) return { h: parseInt(m24[1], 10), m: parseInt(m24[2], 10) };
  return null;
}

function extractIssueBody(message, title) {
  const mdStart = message.search(/##\s+\w/);
  if (mdStart > 0) return message.slice(mdStart).trim();
  return (
    message
      .replace(/^creates?\s+(?:a\s+)?(?:github\s+)?issue(?:\s+in\s+\S+)?[^:]*:\s*/i, '')
      .replace(new RegExp(`^#?\\s*Issue\\s*\\d*\\s*:?\\s*${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`, 'i'), '')
      .replace(/^\*\*Labels:\*\*[^\n]*\n?/im, '')
      .trim() || message
  );
}

// ─── Pre-classifier ───────────────────────────────────────────────────────────

// The patterns below use `.*` between keywords, which is quadratic on long
// text (about 240 ms for 20,000 characters). Quick commands are short, so
// anything longer skips the shortcut and goes to the LLM classifier.
export const PRECLASSIFY_MAX_LENGTH = 300;

export function preClassify(message) {
  const m = message.toLowerCase().trim();
  if (m.length > PRECLASSIFY_MAX_LENGTH) return null;
  const acts = (...intents) => ({ actions: intents.map((intent) => ({ intent, params: {} })), reply: '' });

  const asksScheduleToday =
    /what.*(do i have|'?s on|s on).*(today|this week)/i.test(m) ||
    /show.*(my day|today'?s?|schedule)/i.test(m) ||
    /today.*(schedule|plan|agenda|on)/i.test(m) ||
    /what'?s? (up|happening) today/i.test(m) ||
    /what'?s? my (schedule|day|plan)/i.test(m);
  if (asksScheduleToday) return acts('get_calendar', 'get_tasks');

  const asksCalendar =
    /show.*(my )?(calendar|events?|meetings?)/i.test(m) ||
    /upcoming (events?|meetings?)/i.test(m) ||
    /what.*(meetings?|events?).*(today|this week|tomorrow)/i.test(m) ||
    /check.*(calendar|schedule)/i.test(m);
  if (asksCalendar) return acts('get_calendar');

  const asksTasks =
    /show.*(my )?(tasks?|todos?|to-dos?)/i.test(m) || /what.*(tasks?|todos?).*have/i.test(m) || /open tasks?/i.test(m) || /list.*tasks?/i.test(m);
  if (asksTasks) return acts('get_tasks');

  const asksEmails =
    /show.*(my )?(emails?|inbox)/i.test(m) ||
    /check.*(emails?|inbox)/i.test(m) ||
    /any.*(urgent|unread|new).*(emails?|messages?)/i.test(m) ||
    /what.*emails?/i.test(m);
  if (asksEmails) return acts('get_emails');

  const asksPRs = /show.*(my )?(open )?(prs?|pull requests?)/i.test(m) || /open prs?/i.test(m) || /any.*(prs?|pull requests?)/i.test(m);
  if (asksPRs) return acts('get_prs');

  const asksIssues = /show.*(my |open )?(github )?issues?/i.test(m) || /open issues?/i.test(m) || /list.*issues?/i.test(m);
  if (asksIssues) return acts('get_issues');

  const asksRunDigest = /run.*(digest|briefing)/i.test(m) || /morning (digest|brief|summary)/i.test(m) || /daily (digest|brief)/i.test(m);
  if (asksRunDigest) return acts('run_digest');

  const asksGetDigest = /(get|show|latest|today'?s?).*(digest|briefing)/i.test(m) || /what'?s? (the |my )?(digest|briefing)/i.test(m);
  if (asksGetDigest) return acts('get_digest');

  return null;
}

// ─── Action executor ──────────────────────────────────────────────────────────

export async function executeAction(intent, params, originalMessage = '', creds = {}, userId = null) {
  const apiKeys = { GEMINI_API_KEY: creds.GEMINI_API_KEY, GROQ_API_KEY: creds.GROQ_API_KEY };

  // One async handler per intent, closing over params/creds/originalMessage/
  // userId/apiKeys — replaces a 32-case switch (SonarJS max-switch-cases) with
  // a lookup. Each handler's body is unchanged from its former case block.
  const handlers = {
    async add_task() {
      if (!params.title?.trim()) return stoppedResult('Could not extract a task title from your message — please try again with a clear title.');
      if (todoist.isConfigured(creds)) return await todoist.createTask(params.title.trim(), 'today', creds);
      if (notionReady(creds)) return await notion.createTask(params.title.trim(), 'Not started', creds);
      return stoppedResult('No task service configured. Add a Todoist or Notion key in Settings.');
    },

    async update_task() {
      if (!params.taskId) return stoppedResult('taskId is required');
      const isTodoist = /^\d+$/.test(params.taskId) || params.source === 'todoist';
      if (params.status && !params.title) {
        return isTodoist
          ? await todoist.updateTaskStatus(params.taskId, params.status, creds)
          : await notion.updateTaskStatus(params.taskId, params.status, creds);
      }
      const patches = {};
      if (params.title) patches.title = params.title;
      if (params.status) patches.status = params.status;
      return isTodoist ? await todoist.updateTask(params.taskId, patches, creds) : await notion.updateTask(params.taskId, patches, creds);
    },

    async get_tasks() {
      const [nt, tt] = await Promise.all([
        notionReady(creds) ? notion.getTasks(creds) : [],
        todoist.isConfigured(creds) ? todoist.getTasks('today | overdue', creds) : [],
      ]);
      return { notion: nt, todoist: tt };
    },

    async delete_task() {
      if (!params.taskId) return stoppedResult('taskId is required');
      const isTodoist = /^\d+$/.test(params.taskId) || params.source === 'todoist';
      return isTodoist ? await todoist.deleteTask(params.taskId, creds) : await notion.deleteTask(params.taskId, creds);
    },

    async create_note() {
      if (!params.title) return null;
      if (!notionReady(creds)) return stoppedResult('Notion is not configured');
      return await notion.createNote(params.title, params.body ?? '', creds);
    },

    async get_notes() {
      return { notes: await notion.getNotes(creds) };
    },

    async get_emails() {
      return { emails: await gmail.triageInbox(userId, 10) };
    },

    async get_emails_range() {
      const { startDate, endDate } = params;
      if (!startDate) return stoppedResult('startDate is required');
      const emails = await gmail.getEmailsByDateRange(userId, startDate, endDate ?? new Date().toISOString().slice(0, 10));
      return { emails, count: emails.length, range: { startDate, endDate } };
    },

    async draft_email() {
      if (params.to && params.body) {
        return await gmail.createDraft(userId, params.to, params.title ?? 'No subject', params.body);
      }
      return null;
    },

    async send_email() {
      if (params.to && params.body) {
        return await gmail.sendEmail(userId, params.to, params.title ?? 'No subject', params.body);
      }
      return null;
    },

    async archive_email() {
      return params.taskId ? await gmail.archiveEmail(userId, params.taskId) : null;
    },

    async create_event() {
      if (!params.title) return stoppedResult('title is required');
      if (params.recurring && params.days?.length && params.time) {
        return await calendar.createRecurringEvent(userId, params.title, params.days, params.time, params.duration ?? 60);
      }
      if (params.date) {
        const resolved = resolveDate(params.date, await getUserTimezone(userId));
        if (!resolved) return stoppedResult(`Could not parse date "${params.date}". Use format: YYYY-MM-DDTHH:MM`);
        logger.info('lib/actions:349', `[create_event] title="${params.title}" raw="${params.date}" resolved="${resolved}"`);
        return await calendar.createEvent(userId, params.title, resolved, params.duration ?? 60);
      }
      return stoppedResult('Provide a date for a single event, or days + time for a recurring event.');
    },

    async delete_event() {
      const target = params.title || params.taskId;
      if (!target) return stoppedResult('Provide the event name to delete');
      return await calendar.deleteEvent(userId, target);
    },

    async update_event() {
      const target = params.title || params.taskId;
      if (!target) return stoppedResult('Provide the event name to update');
      const patches = {};
      if (params.body) patches.title = params.body;
      if (params.date) patches.date = resolveDate(params.date, await getUserTimezone(userId)) ?? params.date;
      if (params.duration) patches.duration = Number(params.duration);
      return await calendar.updateEvent(userId, target, patches);
    },

    async get_calendar() {
      return { events: await calendar.getUpcoming(userId, 5) };
    },

    async scan_conflicts() {
      return { conflicts: await calendar.scanConflicts(userId) };
    },

    async block_focus_time() {
      return { blocks: await calendar.blockFocusTime(userId, params.title ?? 'Deep work') };
    },

    async get_prs() {
      return { prs: await github.getOpenPRs(params.repo, creds), stale: await github.scanStalePRs(params.repo, 3, creds) };
    },

    async create_issue() {
      if (!params.title) return stoppedResult('title is required');
      const repos = github.getRepos(creds);
      if (!params.repo && repos.length > 1) {
        return stoppedResult(`Which repo? Available: ${github.repoChoices(repos).join(', ')}`);
      }
      let labels;
      if (Array.isArray(params.labels)) {
        labels = params.labels.map((l) => String(l).trim()).filter(Boolean);
      } else if (params.labels) {
        labels = String(params.labels)
          .split(',')
          .map((l) => l.trim())
          .filter(Boolean);
      } else {
        labels = [];
      }
      const userContext = extractIssueBody(originalMessage, params.title);
      const body =
        params.body ??
        (await llm
          .generate(
            `Write a detailed GitHub issue body in markdown for the issue titled: "${params.title}"\n\nUser context: ${userContext}\n\n` +
              `Structure it with these sections (use only the ones that apply):\n` +
              `## Summary\n## Goals\n## Suggested approach\n## Tests\n## Considerations\n\n` +
              `Use bullet points. Be specific and actionable. Do not repeat the title. Output only the markdown body.`,
            '',
            'content',
            apiKeys
          )
          .catch(() => userContext));
      return await github.createIssue(params.title, params.repo, body, labels, creds);
    },

    async get_issues() {
      const repos = github.getRepos(creds);
      if (!params.repo && repos.length > 1) {
        return stoppedResult(`Which repo? Available: ${github.repoChoices(repos).join(', ')}`);
      }
      return { issues: await github.getIssues(params.repo, 'open', creds), repo: params.repo };
    },

    async delete_issue() {
      if (!params.taskId) return stoppedResult('Issue number is required');
      const repos = github.getRepos(creds);
      if (!params.repo && repos.length > 1) return stoppedResult(`Which repo? Available: ${github.repoChoices(repos).join(', ')}`);
      return await github.deleteIssue(params.taskId, params.repo, creds);
    },

    async close_issue() {
      if (!params.taskId) return stoppedResult('Issue number (taskId) is required');
      const repos = github.getRepos(creds);
      if (!params.repo && repos.length > 1) return stoppedResult(`Which repo? Available: ${github.repoChoices(repos).join(', ')}`);
      try {
        return await github.closeIssue(params.taskId, params.repo, creds);
      } catch (err) {
        if (err.notStarted) throw err;
        const open = await github.getIssues(params.repo, 'open', creds).catch(() => []);
        const list = open.length ? open.map((i) => `#${i.id} ${i.title}`).join(', ') : 'none';
        return { error: `Issue #${params.taskId} not found. Open issues: ${list}` };
      }
    },

    async reopen_issue() {
      if (!params.taskId) return stoppedResult('Issue number (taskId) is required');
      const repos = github.getRepos(creds);
      if (!params.repo && repos.length > 1) return stoppedResult(`Which repo? Available: ${github.repoChoices(repos).join(', ')}`);
      return await github.reopenIssue(params.taskId, params.repo, creds);
    },

    async update_issue() {
      if (!params.taskId) return stoppedResult('Issue number (taskId) is required');
      const repos = github.getRepos(creds);
      if (!params.repo && repos.length > 1) return stoppedResult(`Which repo? Available: ${github.repoChoices(repos).join(', ')}`);
      const patches = {};
      if (params.title) patches.title = params.title;
      if (params.body) patches.body = params.body;
      if (params.labels)
        patches.labels = Array.isArray(params.labels)
          ? params.labels
          : String(params.labels)
              .split(',')
              .map((l) => l.trim());
      if (params.status) patches.state = params.status === 'closed' ? 'closed' : 'open';
      return await github.updateIssue(params.taskId, params.repo, patches, creds);
    },

    async comment_issue() {
      if (!params.taskId || !params.body) return stoppedResult('Issue number and comment body are required');
      const repos = github.getRepos(creds);
      if (!params.repo && repos.length > 1) return stoppedResult(`Which repo? Available: ${github.repoChoices(repos).join(', ')}`);
      return await github.commentOnIssue(params.taskId, params.body, params.repo, creds);
    },

    async close_pr() {
      if (!params.taskId) return stoppedResult('PR number (taskId) is required');
      const repos = github.getRepos(creds);
      if (!params.repo && repos.length > 1) return stoppedResult(`Which repo? Available: ${github.repoChoices(repos).join(', ')}`);
      return await github.closePR(params.taskId, params.repo, creds);
    },

    async get_trello() {
      return { cards: await trello.getCards(creds), stale: await trello.scanStaleCards(5, creds) };
    },

    async run_digest() {
      runDigest(userId).catch((error) => logger.error('lib/actions:478', error));
      return { triggered: true, message: 'Digest is running in the background.' };
    },

    async get_digest() {
      return (await getLatestDigest(userId)) ?? { message: 'No digest yet — run one first.' };
    },

    async add_vip() {
      return params.email ? { vips: await memory.addVIP(userId, params.email) } : null;
    },

    async save_memory() {
      if (!params.memKey || !params.memValue) return null;
      const facts = await memory.saveFact(userId, params.memKey, params.memValue);
      return { saved: true, key: params.memKey, value: params.memValue, totalFacts: facts.length };
    },

    async draft_linkedin() {
      return params.source ? await content.draftLinkedInPost(params.source, userId) : null;
    },
  };

  const handler = handlers[intent];
  return handler ? await handler() : null;
}
