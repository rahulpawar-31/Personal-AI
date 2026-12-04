import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { createChatRouter } from '../routes/chat.js';
import { createChatRequests, CHAT_REQUEST_ACTIVE_MS } from '../lib/chatRequest.js';
import { createInMemoryChatRequestStore, createJsonFileChatRequestStore, createPostgresChatRequestStore } from '../services/stores/chatRequestStore.js';
import { runAgent, buildTools } from '../services/langchain-agent.js';

const id = 'synthetic-request-00000001';
const body = { requestId: id, message: 'Add a task to write the report', history: [] };

async function serverFor(t, overrides = {}, store = createInMemoryChatRequestStore()) {
  const router = createChatRouter({
    requireAuth: (req, _res, next) => { req.user = { userId: Number(req.get('x-test-user') || 7) }; next(); },
    getUserCreds: async () => ({}),
    memory: { buildContextSummary: async () => '', logActivity: async () => {} },
    chatRequests: createChatRequests(store),
    ...overrides,
  });
  const server = express().use(express.json()).use(router).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return (route = '/api/chat/agent', payload = body, userId = 7) => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-user': String(userId) }, body: JSON.stringify(payload),
  });
}

test('concurrent HTTP duplicates claim once, replay completion, isolate users and allow a new deliberate submission', async t => {
  let calls = 0, started;
  const running = new Promise(resolve => { started = resolve; });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const post = await serverFor(t, { langchainAgent: { runAgent: async () => {
    calls += 1; started(); await blocked; return { reply: 'Pending Action #1 is waiting', toolsUsed: ['add_task'] };
  } } });
  const first = post();
  await running;
  const duplicate = await post();
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, 'REQUEST_IN_PROGRESS');
  release();
  const original = await (await first).json();
  assert.deepEqual(await (await post()).json(), original);
  assert.equal(calls, 1);
  assert.equal((await post('/api/chat/agent', { ...body, message: 'different payload' })).status, 409);
  await post('/api/chat/agent', body, 99);
  await post('/api/chat/agent', { ...body, requestId: 'synthetic-request-00000002' });
  assert.equal(calls, 3, 'another user and a deliberate new submission each execute independently');
});

test('classic SSE replay returns the persisted terminal answer without repeating classifier or intents', async t => {
  let classifications = 0, executions = 0;
  const post = await serverFor(t, {
    llm: { classify: async () => { classifications += 1; return { actions: [{ intent: 'add_task', params: { title: 'report' } }] }; } },
    executeAgentAction: async () => { executions += 1; return { pending: true, pendingId: 81 }; },
  });
  const first = await (await post('/api/chat')).text();
  const replay = await (await post('/api/chat')).text();
  const terminal = text => text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).find(event => event.type === 'done');
  assert.deepEqual(terminal(replay), terminal(first));
  assert.match(replay, /approval/);
  assert.equal(classifications, 1);
  assert.equal(executions, 1);
});

test('persist failure after execution keeps the claim; HTTP retry never repeats the external effect', async t => {
  let effects = 0;
  const store = createInMemoryChatRequestStore();
  store.complete = async () => { throw new Error('synthetic DB outage'); };
  const post = await serverFor(t, { langchainAgent: { runAgent: async () => {
    effects += 1; return { reply: 'Draft saved', toolsUsed: ['draft_email'] };
  } } }, store);
  const response = await post();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'REQUEST_OUTCOME_UNKNOWN');
  assert.equal((await post()).status, 409);
  assert.equal(effects, 1);
});

test('durable encrypted replay survives a store restart; abandoned requests never become executable again', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'devos-chat-idempotency-')), 'requests.json');
  const initial = createChatRequests(createJsonFileChatRequestStore(file));
  const request = await initial.begin(7, id, { message: 'private synthetic email' });
  await request.complete({ status: 200, body: { reply: 'private synthetic reply' } });
  assert.equal(readFileSync(file, 'utf8').includes('private synthetic'), false);
  const restarted = createChatRequests(createJsonFileChatRequestStore(file));
  assert.equal((await restarted.begin(7, id, { message: 'private synthetic email' })).replay.body.reply, 'private synthetic reply');
  const store = createInMemoryChatRequestStore({ now: () => 0 });
  await createChatRequests(store, { now: () => 0 }).begin(7, id, {});
  await assert.rejects(() => createChatRequests(store, { now: () => CHAT_REQUEST_ACTIVE_MS + 1 }).begin(7, id, {}), { code: 'REQUEST_OUTCOME_UNKNOWN' });
  assert.equal(await store.claim(7, id, 'different'), false);
});

test('PostgreSQL adapter uses an atomic tenant/request unique claim and tenant-scoped replay', async () => {
  const queries = [];
  const store = createPostgresChatRequestStore({ query: async (sql, params) => {
    queries.push({ sql, params }); return { rowCount: queries.length === 1 ? 1 : 0, rows: [] };
  } });
  assert.equal(await store.claim(7, id, 'fingerprint'), true);
  assert.equal(await store.claim(7, id, 'fingerprint'), false);
  await store.get(99, id);
  assert.match(queries[0].sql, /ON CONFLICT DO NOTHING/);
  assert.deepEqual(queries[0].params, [7, id, 'fingerprint']);
  assert.match(queries[2].sql, /user_id = \$1 AND request_id = \$2/);
  assert.deepEqual(queries[2].params, [99, id]);
});

test('deleting an account clears only its replay claims before a development user ID can be reused', async () => {
  const store = createInMemoryChatRequestStore();
  await store.claim(7, id, 'first-account');
  await store.claim(99, id, 'different-account');
  await store.deleteUser(7);
  assert.equal(await store.get(7, id), null);
  assert.equal((await store.get(99, id)).fingerprint, 'different-account');
  assert.equal(await store.claim(7, id, 'new-account'), true);
});

test('agent does not re-plan on a fallback provider after queueing a Pending Action', async () => {
  let queued = 0, agentRuns = 0;
  const result = await runAgent({ message: 'Add report task', userId: 7, executeAction: async () => assert.fail('Protected intent must not execute') }, {
    candidates: [{ provider: 'first', make: () => ({}) }, { provider: 'second', make: () => ({}) }],
    createPendingAction: async () => ({ id: ++queued }),
    makeAgent: ({ tools }) => ({ invoke: async () => {
      agentRuns += 1;
      await tools.find(tool => tool.name === 'add_task').invoke({ title: agentRuns === 1 ? 'report' : 'changed fallback proposal' });
      throw new Error('synthetic provider failure after tool result');
    } }),
  });
  assert.equal(queued, 1);
  assert.equal(agentRuns, 1);
  assert.match(result.reply, /Pending Action #1/);
  assert.match(result.reply, /has not run/);
});

test('identical tools with new tool-call identities coalesce in a request; later user requests remain independent', async () => {
  let drafts = 0;
  const args = { userId: 7, message: 'Draft a reply', creds: {}, executeAction: async () => ({ draftId: ++drafts }) };
  const tools = buildTools(args);
  const tool = tools.find(tool => tool.name === 'draft_email');
  const params = { to: 'recipient@example.test', title: 'report', body: 'Synthetic body' };
  const [a, b] = await Promise.all([tool.invoke(params), tool.invoke({ ...params })]);
  assert.equal(a, b);
  assert.equal(drafts, 1);
  await buildTools(args).find(tool => tool.name === 'draft_email').invoke(params);
  assert.equal(drafts, 2);
});

test('failure after an immediate external effect returns an uncertain receipt rather than repeating it', async () => {
  let attempts = 0;
  const result = await runAgent({ message: 'Draft a reply', userId: 7, executeAction: async () => {
    attempts += 1; throw new Error('synthetic response lost after draft creation');
  } }, {
    candidates: [{ provider: 'first', make: () => ({}) }, { provider: 'second', make: () => ({}) }],
    makeAgent: ({ tools }) => ({ invoke: async () => {
      await tools.find(tool => tool.name === 'draft_email').invoke({ to: 'recipient@example.test', body: 'Synthetic body' });
    } }),
  });
  assert.equal(attempts, 1);
  assert.match(result.reply, /outcome uncertain/);
});

test('a timed-out model attempt cannot start a tool call after the next provider has answered', async () => {
  const controller = new AbortController();
  const tools = buildTools({ userId: 7, message: 'Write a draft', creds: {}, signal: controller.signal,
    executeAction: async () => assert.fail('An aborted attempt must never start an external effect') });
  controller.abort();
  await assert.rejects(() => tools.find(tool => tool.name === 'draft_email').invoke({ to: 'recipient@example.test', body: 'Synthetic body' }), { name: 'AbortError' });
});

test('classic classifier duplicate intents coalesce while a summary failure reports the existing Pending Action', async t => {
  let queued = 0;
  const post = await serverFor(t, {
    llm: {
      classify: async () => ({ actions: [
        { intent: 'add_task', params: { title: 'report' } },
        { intent: 'add_task', params: { title: 'report' } },
        { intent: 'get_issues', params: {} },
      ] }),
      async *streamTokens() { throw new Error('synthetic reply failure'); },
    },
    executeAgentAction: async intent => intent === 'add_task' ? { pending: true, pendingId: ++queued } : { issues: [] },
  });
  const response = await (await post('/api/chat')).text();
  assert.equal(queued, 1);
  assert.match(response, /Pending Action #1/);
  assert.match(response, /has not run/);
  assert.match(await (await post('/api/chat')).text(), /Pending Action #1/);
  assert.equal(queued, 1);
});

test('actual provider timeout blocks a late tool invocation while a safe fallback answers', async t => {
  const before = { attempt: process.env.AGENT_ATTEMPT_TIMEOUT_MS, total: process.env.AGENT_TOTAL_TIMEOUT_MS };
  process.env.AGENT_ATTEMPT_TIMEOUT_MS = '15'; process.env.AGENT_TOTAL_TIMEOUT_MS = '1000';
  t.after(() => {
    if (before.attempt === undefined) delete process.env.AGENT_ATTEMPT_TIMEOUT_MS; else process.env.AGENT_ATTEMPT_TIMEOUT_MS = before.attempt;
    if (before.total === undefined) delete process.env.AGENT_TOTAL_TIMEOUT_MS; else process.env.AGENT_TOTAL_TIMEOUT_MS = before.total;
  });
  let late, effects = 0;
  const lateInvocation = new Promise(resolve => { late = resolve; });
  const result = await runAgent({ message: 'Write a draft', userId: 'timeout-test', executeAction: async () => { effects += 1; } }, {
    candidates: ['first', 'second'].map(provider => ({ provider, healthKey: `late-invocation-test:${provider}`, make: () => ({ provider }) })),
    makeAgent: ({ model, tools }) => ({ invoke: async () => {
      if (model.provider === 'second') return { messages: [{ content: 'Fallback reply' }] };
      setTimeout(async () => {
        try {
          await tools.find(tool => tool.name === 'draft_email').invoke({ to: 'recipient@example.test', body: 'Synthetic body' });
          late(null);
        } catch (error) { late(error); }
      }, 50);
      return new Promise(() => {}); // simulate an SDK that ignores model cancellation
    } }),
  });
  assert.equal(result.reply, 'Fallback reply');
  assert.equal((await lateInvocation).code, 'AI_TIMEOUT');
  assert.equal(effects, 0);
});

test('timeout after an effect stops fallback before the next provider is even constructed', async t => {
  const before = process.env.AGENT_ATTEMPT_TIMEOUT_MS;
  process.env.AGENT_ATTEMPT_TIMEOUT_MS = '15';
  t.after(() => { if (before === undefined) delete process.env.AGENT_ATTEMPT_TIMEOUT_MS; else process.env.AGENT_ATTEMPT_TIMEOUT_MS = before; });
  let queued = 0, fallbackBuilt = false;
  const result = await runAgent({ message: 'Add task', userId: 'effect-timeout-test', executeAction: async () => {} }, {
    candidates: [{ provider: 'first', healthKey: 'effect-timeout-test:first', make: () => ({}) }, { provider: 'second', healthKey: 'effect-timeout-test:second', make: () => { fallbackBuilt = true; return {}; } }],
    createPendingAction: async () => ({ id: ++queued }),
    makeAgent: ({ tools }) => ({ invoke: async () => {
      await tools.find(tool => tool.name === 'add_task').invoke({ title: 'report' });
      return new Promise(() => {});
    } }),
  });
  assert.equal(queued, 1);
  assert.equal(fallbackBuilt, false);
  assert.match(result.reply, /Pending Action #1/);
});

test('interrupted agent receipts keep queued intents pending in activity and do not refresh panels as completed', async t => {
  const activity = [];
  const post = await serverFor(t, {
    memory: { buildContextSummary: async () => '', logActivity: async (...args) => { activity.push(args); } },
    langchainAgent: { runAgent: input => runAgent(input, {
      candidates: [{ provider: 'audit-test', make: () => ({}) }],
      createPendingAction: async () => ({ id: 123 }),
      makeAgent: ({ tools }) => ({ invoke: async () => {
        await tools.find(tool => tool.name === 'add_task').invoke({ title: 'report' });
        throw new Error('synthetic reply interrupted');
      } }),
    }) },
  });
  const response = await (await post()).json();
  assert.match(response.reply, /Pending Action #123/);
  assert.deepEqual(response.affectedPanels, []);
  assert.equal(activity[0][3], 'pending');
});
