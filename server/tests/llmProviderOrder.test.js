import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatGroq } from '@langchain/groq';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';

process.env.JWT_SECRET = 'llm-provider-order-secret-32-characters-ok';
const llm = (await import('../services/llm.js')).default;

const GEMINI_FIRST_BEFORE = ['digest', 'brief', 'content', 'changelog', 'readme', 'research', 'data', 'blocker', 'unlisted'];
const GROQ_FIRST_BEFORE = ['chat', 'triage', 'classify', 'intent', 'alert'];

function setPrimary(t, value) {
  const saved = process.env.LLM_PRIMARY_PROVIDER;
  if (value === undefined) delete process.env.LLM_PRIMARY_PROVIDER;
  else process.env.LLM_PRIMARY_PROVIDER = value;
  t.after(() => {
    if (saved === undefined) delete process.env.LLM_PRIMARY_PROVIDER;
    else process.env.LLM_PRIMARY_PROVIDER = saved;
  });
}

// Replaces both providers' network calls and records which were tried.
function fakeProviders(t, { groqFails = false } = {}) {
  const tried = [];
  t.mock.method(ChatGroq.prototype, 'invoke', async () => {
    tried.push('groq');
    if (groqFails) throw Object.assign(new Error('synthetic provider unavailable'), { status: 503 });
    return { content: 'from groq' };
  });
  t.mock.method(ChatGoogleGenerativeAI.prototype, 'invoke', async () => {
    tried.push('gemini');
    return { content: 'from gemini' };
  });
  t.mock.method(console, 'log', () => {});
  return tried;
}

// A fresh key per call, so one test's provider health cannot reorder another's.
let n = 0;
const keys = () => {
  n += 1;
  return { GEMINI_API_KEY: `synthetic-gemini-${n}`, GROQ_API_KEY: `synthetic-groq-${n}` };
};
const run = (taskType, apiKeys = keys()) => llm.call([{ role: 'user', content: 'hi' }], { taskType, apiKeys });

test('every task tries Groq first', async (t) => {
  setPrimary(t, undefined);
  const tried = fakeProviders(t);
  for (const taskType of [...GEMINI_FIRST_BEFORE, ...GROQ_FIRST_BEFORE]) {
    tried.length = 0;
    assert.equal(await run(taskType), 'from groq', taskType);
    assert.deepEqual(tried, ['groq'], taskType);
  }
});

test('Gemini is still the backup when Groq fails', async (t) => {
  setPrimary(t, undefined);
  const tried = fakeProviders(t, { groqFails: true });
  assert.equal(await run('content'), 'from gemini');
  assert.deepEqual(tried, ['groq', 'gemini']);
});

test('LLM_PRIMARY_PROVIDER=gemini restores the earlier routing', async (t) => {
  setPrimary(t, 'gemini');
  const tried = fakeProviders(t);
  for (const [tasks, expected] of [
    [GEMINI_FIRST_BEFORE, 'gemini'],
    [GROQ_FIRST_BEFORE, 'groq'],
  ]) {
    for (const taskType of tasks) {
      tried.length = 0;
      await run(taskType);
      assert.deepEqual(tried, [expected], taskType);
    }
  }
});

test('an account with only a Gemini key still works', async (t) => {
  setPrimary(t, undefined);
  const saved = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  t.after(() => {
    if (saved !== undefined) process.env.GROQ_API_KEY = saved;
  });
  const tried = fakeProviders(t);
  assert.equal(await run('brief', { GEMINI_API_KEY: 'synthetic-gemini-only' }), 'from gemini');
  assert.deepEqual(tried, ['gemini']);
});

test('longer writing calls give gpt-oss low reasoning effort and room for it', async (t) => {
  setPrimary(t, undefined);
  const saved = process.env.GROQ_FAST_MODEL;
  delete process.env.GROQ_FAST_MODEL;
  t.after(() => {
    if (saved !== undefined) process.env.GROQ_FAST_MODEL = saved;
  });
  const seen = [];
  t.mock.method(ChatGroq.prototype, 'invoke', async function () {
    seen.push([this.maxTokens, this.reasoningEffort]);
    return { content: 'ok' };
  });
  t.mock.method(console, 'log', () => {});

  await llm.call([{ role: 'user', content: 'hi' }], { taskType: 'content', maxTokens: 2000, apiKeys: keys() });
  await llm.call([{ role: 'user', content: 'hi' }], { taskType: 'classify', maxTokens: 800, apiKeys: keys() });
  process.env.GROQ_FAST_MODEL = 'example/other-model';
  await llm.call([{ role: 'user', content: 'hi' }], { taskType: 'content', maxTokens: 2000, apiKeys: keys() });

  assert.deepEqual(seen, [
    [3000, 'low'],
    [800, undefined],
    [2000, undefined],
  ]);
});
