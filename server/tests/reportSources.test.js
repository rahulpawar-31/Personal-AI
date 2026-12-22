import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readReportSource, reportCoverage, reportCaveat } from '../lib/reportSources.js';

process.env.JWT_SECRET = 'report-sources-synthetic-test-secret-32-chars';
const { buildDigest, getLatestDigest } = await import('../lib/digest.js');
const { buildWrapup, formatWrapupSlack, withoutOpenTask, getLatestWrapup, wrapupViewer, refreshWrapup, runWrapup } = await import('../lib/wrapup.js');
const github = (await import('../services/github.js')).default;
const trello = (await import('../services/trello.js')).default;

const NOW = '2026-12-03T09:00:00.000Z';
const clock = () => new Date(NOW);
const creds = {
  TODOIST_API_KEY: 'synthetic',
  NOTION_API_KEY: 'synthetic',
  NOTION_TASKS_DB_ID: 'tasks',
  GITHUB_TOKEN: 'synthetic',
  GITHUB_REPOS: 'example/one',
  TRELLO_API_KEY: 'synthetic',
  TRELLO_TOKEN: 'synthetic',
  TRELLO_BOARD_ID: 'board',
};
function digestDeps(overrides = {}) {
  return {
    creds: async () => creds,
    connected: () => true,
    emails: async () => [],
    events: async () => [],
    conflicts: async () => [],
    notionTasks: async () => [],
    todoistTasks: async () => [],
    stalePRs: async () => [],
    staleCards: async () => [],
    content: async () => [],
    ...overrides,
  };
}
const fail = async () => {
  throw new Error('provider failed with Bearer synthetic-secret-value');
};

test('one failed digest source preserves the successful sources and has no false fetch time', async () => {
  const report = await buildDigest(1, {
    now: clock,
    deps: digestDeps({
      notionTasks: fail,
      todoistTasks: async () => [{ id: 't', title: 'Still available', source: 'todoist' }],
    }),
  });
  assert.equal(report.coverage.status, 'partial');
  assert.equal(report.sources.notion.status, 'error');
  assert.equal(report.sources.notion.fetchedAt, null);
  assert.equal(report.sources.notion.checkedAt, NOW);
  assert.equal(report.sources.todoist.fetchedAt, NOW);
  assert.equal(report.sources.todoist.status, 'ok');
  assert.deepEqual(
    report.tasks.tasks.map((t) => t.title),
    ['Still available']
  );
  assert.equal(report.sources.gmail.status, 'empty');
  assert.match(report.sources.gmail.coverage, /15 unread/);
  assert.doesNotMatch(JSON.stringify(report), /synthetic-secret-value|Bearer/);
});

test('all connected sources failing is unavailable rather than a successful empty report', async () => {
  const deps = digestDeps(
    Object.fromEntries(['emails', 'events', 'conflicts', 'notionTasks', 'todoistTasks', 'stalePRs', 'staleCards', 'content'].map((key) => [key, fail]))
  );
  const report = await buildDigest(1, { now: clock, deps });
  assert.equal(report.coverage.status, 'unavailable');
  assert.equal(report.coverage.checkedSources, 0);
  assert.equal(report.coverage.unavailableSources, 8);
  assert.match(reportCaveat(report), /Incomplete report/);
});

test('genuinely empty successful reads and disconnected tools have different states', async () => {
  const empty = await buildDigest(1, { now: clock, deps: digestDeps() });
  assert.equal(empty.coverage.status, 'complete');
  assert.equal(empty.sources.notion.status, 'empty');
  assert.equal(reportCaveat(empty), '');
  const disconnected = await buildDigest(1, { now: clock, deps: digestDeps({ creds: async () => ({}), connected: () => false, emails: fail }) });
  assert.equal(disconnected.coverage.status, 'not_connected');
  assert.ok(Object.values(disconnected.sources).every((s) => s.status === 'not_connected' && s.fetchedAt === null));
  assert.match(reportCaveat(disconnected), /No report sources are connected/);
});

test('credential-store failures fail the report instead of mislabelling all tools disconnected', async () => {
  await assert.rejects(buildDigest(1, { deps: digestDeps({ creds: fail }) }), /provider failed/);
});

test('source metadata and results are isolated between users', async () => {
  const deps = digestDeps({
    creds: async (uid) => ({ TODOIST_API_KEY: `synthetic-${uid}` }),
    connected: () => false,
    todoistTasks: async (c) => [{ id: c.TODOIST_API_KEY, title: c.TODOIST_API_KEY }],
  });
  const [a, b] = await Promise.all([buildDigest(1, { deps }), buildDigest(2, { deps })]);
  assert.equal(a.tasks.tasks[0].id, 'synthetic-1');
  assert.equal(b.tasks.tasks[0].id, 'synthetic-2');
  a.sources.todoist.status = 'error';
  assert.equal(b.sources.todoist.status, 'ok');
});

test('each source records completion time separately from report generation', async () => {
  let tick = 0;
  const source = await readReportSource({ label: 'Tasks', coverage: 'Today', read: async () => [] }, () => new Date(Date.parse(NOW) + tick++ * 1000));
  assert.equal(source.source.checkedAt, NOW);
  assert.equal(source.source.fetchedAt, '2026-12-03T09:00:01.000Z');
  const disconnected = await readReportSource({ label: 'Tasks', connected: false, read: fail }, clock);
  assert.equal(reportCoverage({ tasks: disconnected.source }).status, 'not_connected');
});

function wrapupDeps(overrides = {}) {
  return {
    timezone: async () => 'UTC',
    creds: async () => creds,
    connected: () => true,
    todoistDone: async () => [],
    todoistOpen: async () => [],
    notionDone: async () => [],
    notionOpen: async () => [],
    events: async () => [],
    ...overrides,
  };
}

test('partial wrap-ups warn in Slack and copied standup, including after moving a task', async () => {
  const report = await buildWrapup(1, {
    now: clock(),
    deps: wrapupDeps({
      todoistDone: fail,
      notionOpen: async () => [{ id: 'n', title: 'Available', status: 'In progress', source: 'notion' }],
    }),
  });
  assert.equal(report.coverage.status, 'partial');
  assert.match(report.standup, /^Incomplete report: Todoist completed tasks/);
  assert.match(formatWrapupSlack(report), /Incomplete report/);
  assert.match(withoutOpenTask(report, 'n').standup, /Incomplete report/);
  assert.doesNotMatch(JSON.stringify(report), /synthetic-secret-value/);
});

test('an all-error empty wrap-up does not claim nothing remains open', async () => {
  const report = await buildWrapup(1, {
    now: clock(),
    deps: wrapupDeps({ todoistDone: fail, todoistOpen: fail, notionDone: fail, notionOpen: fail, events: fail }),
  });
  assert.equal(report.empty, true);
  assert.equal(report.coverage.status, 'unavailable');
  assert.match(formatWrapupSlack(report), /Incomplete report/);
  assert.doesNotMatch(formatWrapupSlack(report), /Nothing completed and nothing left open/);
});

test('legacy report coverage is unknown, never retroactively asserted complete', () => {
  assert.match(reportCaveat({ generatedAt: NOW }), /not recorded/);
});

test('strict GitHub and Trello readers propagate failures which default callers swallow', async () => {
  const original = globalThis.fetch;
  const originalError = console.error;
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  console.error = () => {};
  try {
    assert.deepEqual(await github.getOpenPRs(undefined, creds), []);
    await assert.rejects(github.scanStalePRs(undefined, 3, creds, { throwOnError: true }), /503/);
    await assert.rejects(github.getMergedPRs(undefined, undefined, creds, { throwOnError: true }), /503/);
    assert.deepEqual(await trello.getCards(creds), []);
    await assert.rejects(trello.scanStaleCards(5, creds, { throwOnError: true }), /503/);
  } finally {
    globalThis.fetch = original;
    console.error = originalError;
  }
});

test('strict Google readers surface missing access instead of a successful empty result', async () => {
  const gmail = (await import('../services/gmail.js')).default;
  const calendar = (await import('../services/calendar.js')).default;
  const originalError = console.error;
  console.error = () => {};
  try {
    const absentUser = 900991;
    assert.deepEqual(await gmail.getInbox(absentUser), []);
    await assert.rejects(gmail.triageInbox(absentUser, 15, { throwOnError: true }));
    assert.deepEqual(await calendar.getEventsBetween(absentUser, NOW, NOW), []);
    await assert.rejects(calendar.getEventsBetween(absentUser, NOW, NOW, { throwOnError: true }));
    await assert.rejects(calendar.getUpcoming(absentUser, 5, { throwOnError: true }));
    await assert.rejects(calendar.scanConflicts(absentUser, { throwOnError: true }));
  } finally {
    console.error = originalError;
  }
});

test('strict Notion completed-task reads report query failures', async () => {
  const { Client } = await import('@notionhq/client');
  const notion = await import('../services/notion.js');
  const request = Client.prototype.request;
  const originalError = console.error;
  Client.prototype.request = async () => {
    throw new Error('synthetic Notion query failure');
  };
  console.error = () => {};
  try {
    assert.deepEqual(await notion.getCompletedSince(creds, NOW), []);
    await assert.rejects(notion.getCompletedSince(creds, NOW, { throwOnError: true }), /synthetic Notion query failure/);
  } finally {
    Client.prototype.request = request;
    console.error = originalError;
  }
});

const savedWithout = async () =>
  buildDigest(1, { now: clock, deps: digestDeps({ creds: async () => ({ TODOIST_API_KEY: 'synthetic' }), connected: () => false }) });
const latestDeps = (saved, overrides = {}) => ({
  digest: async () => saved,
  creds: async () => ({ TODOIST_API_KEY: 'synthetic' }),
  connected: () => false,
  ...overrides,
});

test('a tool connected after the digest ran is reported as not checked', async () => {
  const saved = await savedWithout();
  const before = structuredClone(saved);
  const latest = await getLatestDigest(1, latestDeps(saved, { creds: async () => creds, connected: () => true }));
  for (const key of ['gmail', 'calendar', 'conflicts', 'notion', 'github', 'trello', 'content']) {
    assert.equal(latest.sources[key].status, 'not_checked', key);
    assert.equal(latest.sources[key].fetchedAt, null, key);
  }
  assert.equal(latest.sources.todoist.status, 'empty');
  assert.deepEqual(latest.coverage, { status: 'partial', checkedSources: 1, unavailableSources: 0 });
  assert.match(reportCaveat(latest), /not checked yet.*GitHub stale PRs/);
  assert.deepEqual(saved, before, 'the saved digest is not rewritten');
});

test('tools still not connected stay that way, including a half-configured one', async () => {
  const saved = await savedWithout();
  // Keys without a Notion database or Trello board give a digest run nothing to read.
  const latest = await getLatestDigest(
    1,
    latestDeps(saved, { creds: async () => ({ TODOIST_API_KEY: 'synthetic', NOTION_API_KEY: 'synthetic', TRELLO_API_KEY: 'synthetic' }) })
  );
  assert.equal(latest.sources.notion.status, 'not_connected');
  assert.equal(latest.sources.trello.status, 'not_connected');
  assert.equal(latest.coverage.status, 'complete');
});

test('a first connection after an unconnected digest is unchecked, not clear', async () => {
  const saved = await buildDigest(1, { now: clock, deps: digestDeps({ creds: async () => ({}), connected: () => false }) });
  const latest = await getLatestDigest(1, latestDeps(saved));
  assert.deepEqual(latest.coverage, { status: 'unavailable', checkedSources: 0, unavailableSources: 0 });
});

test('the latest digest is not served as checked when connections cannot be read', async () => {
  await assert.rejects(getLatestDigest(1, latestDeps(await savedWithout(), { creds: fail })), /provider failed/);
});

test('a missing or older digest without source records is returned unchanged', async () => {
  assert.equal(await getLatestDigest(1, latestDeps(null, { creds: fail })), null);
  const legacy = { generatedAt: NOW };
  assert.equal(await getLatestDigest(1, latestDeps(legacy, { creds: fail })), legacy);
});

const todoistOnly = { TODOIST_API_KEY: 'synthetic' };
const savedWrapup = () =>
  buildWrapup(1, {
    now: clock(),
    deps: wrapupDeps({
      creds: async () => todoistOnly,
      connected: () => false,
      todoistOpen: async () => [
        { id: 'a', title: 'First', source: 'todoist' },
        { id: 'b', title: 'Second', source: 'todoist' },
      ],
    }),
  });
const latestWrapupDeps = (saved, overrides = {}) => ({
  saved: async () => saved,
  creds: async () => todoistOnly,
  connected: () => false,
  timezone: async () => 'UTC',
  now: clock,
  ...overrides,
});

test('a tool connected after the wrap-up was built is reported as not checked', async () => {
  const saved = await savedWrapup();
  const before = structuredClone(saved);
  const latest = await getLatestWrapup(1, latestWrapupDeps(saved, { creds: async () => creds, connected: () => true }));
  for (const key of ['notionDone', 'notionOpen', 'events']) assert.equal(latest.sources[key].status, 'not_checked', key);
  assert.equal(latest.sources.todoistOpen.status, 'ok');
  assert.equal(latest.coverage.status, 'partial');
  assert.match(latest.standup, /^Incomplete report: Connected since this report and not checked yet: .*Calendar meetings\.\nCarrying over: First; Second$/);
  assert.deepEqual(saved, before, 'the saved wrap-up is not rewritten');
});

test('moving a task keeps the marks on screen and out of the saved wrap-up', async () => {
  const saved = await savedWrapup();
  const view = await wrapupViewer(1, saved, latestWrapupDeps(saved, { connected: () => true }));
  const next = withoutOpenTask(saved, 'a');
  const shown = view(next);
  assert.equal(next.sources.events.status, 'not_connected');
  assert.doesNotMatch(next.standup, /Connected since/);
  assert.equal(shown.sources.events.status, 'not_checked');
  assert.deepEqual(
    shown.open.map((t) => t.id),
    ['b']
  );
  assert.match(shown.standup, /not checked yet: Calendar meetings/);
});

test('a wrap-up with nothing newly connected is served as saved', async () => {
  const saved = await savedWrapup();
  assert.deepEqual(await getLatestWrapup(1, latestWrapupDeps(saved)), { ...saved, refreshable: true });
  assert.equal(await getLatestWrapup(1, latestWrapupDeps(null, { creds: fail })), null);
  const legacy = { generatedAt: NOW };
  assert.deepEqual(await getLatestWrapup(1, latestWrapupDeps(legacy, { creds: fail })), { ...legacy, refreshable: false });
  await assert.rejects(getLatestWrapup(1, latestWrapupDeps(saved, { creds: fail })), /provider failed/);
});

test("refreshing rebuilds the day on screen without sending it, and never replaces another day's wrap-up", async () => {
  const built = [];
  const saved = [];
  const sent = [];
  const run = {
    timezone: async () => 'Asia/Kolkata',
    build: async (userId, { now }) => {
      built.push(now);
      return { date: '2026-12-04' };
    },
    save: async (...args) => saved.push(args),
    creds: async () => ({}),
    send: async (...args) => sent.push(args),
  };
  const now = new Date('2026-12-03T20:00:00Z'); // already 4 December in the user's zone
  const deps = { timezone: run.timezone, clock: () => now, run: (id, options) => runWrapup(id, { ...options, deps: run }) };
  assert.deepEqual(await refreshWrapup(1, '2026-12-04', { deps }), { date: '2026-12-04', refreshable: true });
  assert.equal(await refreshWrapup(1, '2026-12-03', { deps }), null);
  assert.equal(await refreshWrapup(1, 42, { deps }), null);
  assert.equal(saved.length, 1);
  await refreshWrapup(1, undefined, { deps }); // callers that name no day still rebuild today's
  assert.deepEqual(built, [now, now]);
  assert.deepEqual(sent, []);
});
