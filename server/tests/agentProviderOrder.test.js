import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatGroq } from '@langchain/groq';
import { runAgent } from '../services/langchain-agent.js';

function setup(t, primary) {
  const values = { AGENT_PRIMARY_PROVIDER: primary, AGENT_ATTEMPT_TIMEOUT_MS: '30', AGENT_TOTAL_TIMEOUT_MS: '1000',
    GROQ_API_KEY: undefined, GEMINI_API_KEY: undefined };
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}
const keys = { GEMINI_API_KEY: 'synthetic-gemini-key', GROQ_API_KEY: 'synthetic-groq-key' };
let nextUser = 0;
const input = creds => ({ message: 'What is two plus two?', creds, userId: `synthetic-provider-order-${++nextUser}`, executeAction: async () => assert.fail('No integration should execute') });
const answer = provider => ({ messages: [{ content: `Reply from ${provider}` }] });
const providerOf = model => model instanceof ChatGroq ? 'groq' : 'gemini';

test('a cold agent reply uses Groq without attempting a stalled Gemini provider', async t => {
  setup(t);
  const tried = [];
  const result = await runAgent(input(keys), { makeAgent: ({ model }) => ({ invoke: async () => {
    const provider = providerOf(model); tried.push(provider);
    if (provider === 'gemini') return new Promise(() => {});
    return answer(provider);
  } }) });
  assert.equal(result.reply, 'Reply from groq');
  assert.deepEqual(tried, ['groq']);
});

test('the agent still falls back to Gemini when Groq fails', async t => {
  setup(t);
  const tried = [];
  const result = await runAgent(input(keys), { makeAgent: ({ model }) => ({ invoke: async () => {
    const provider = providerOf(model); tried.push(provider);
    if (provider === 'groq') throw Object.assign(new Error('synthetic provider unavailable'), { status: 503 });
    return answer(provider);
  } }) });
  assert.equal(result.reply, 'Reply from gemini');
  assert.deepEqual(tried, ['groq', 'gemini']);
});

test('Gemini-only accounts can still use the agent', async t => {
  setup(t);
  const tried = [];
  const result = await runAgent(input({ GEMINI_API_KEY: keys.GEMINI_API_KEY }), { makeAgent: ({ model }) => ({ invoke: async () => {
    const provider = providerOf(model); tried.push(provider); return answer(provider);
  } }) });
  assert.equal(result.reply, 'Reply from gemini');
  assert.deepEqual(tried, ['gemini']);
});

test('operators can explicitly restore Gemini as the preferred agent provider', async t => {
  setup(t, 'gemini');
  const tried = [];
  await runAgent(input(keys), { makeAgent: ({ model }) => ({ invoke: async () => {
    const provider = providerOf(model); tried.push(provider); return answer(provider);
  } }) });
  assert.deepEqual(tried, ['gemini']);
});
