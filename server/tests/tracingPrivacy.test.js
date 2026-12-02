import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tracingConfig, createMetadataTracer } from '../services/tracing.js';

test('a key and legacy tracing flags cannot enable payload or metadata export', () => {
  assert.equal(tracingConfig({ LANGSMITH_API_KEY: 'synthetic-key', LANGSMITH_TRACING: 'true' }).enabled, false);
  const settings = { LANGSMITH_API_KEY: 'synthetic-key', DEVOS_TRACING_ENABLED: 'true', DEVOS_TRACING_ACCESS_REVIEWED: 'true', DEVOS_TRACING_RETENTION_DAYS: '7' };
  assert.equal(tracingConfig(settings).enabled, true);
  for (const days of ['0','8','invalid']) assert.equal(tracingConfig({ ...settings, DEVOS_TRACING_RETENTION_DAYS: days }).enabled, false);
  assert.equal(process.env.LANGSMITH_TRACING, 'false');
});
test('synthetic secrets, prompts, tool payloads and provider failures never enter exported runs', async () => {
  const emitted = [];
  const tracer = createMetadataTracer({ emit: async run => emitted.push(run) });
  const privateData = { authorization: 'Bearer synthetic-secret', body: 'private email', messages: ['private chat'] };
  tracer.handleChatModelStart(privateData, [privateData], 'synthetic-run-1');
  await tracer.handleLLMEnd(privateData, 'synthetic-run-1');
  tracer.handleLLMStart(privateData, [JSON.stringify(privateData)], 'synthetic-run-2');
  await tracer.handleLLMError(new Error(JSON.stringify(privateData)), 'synthetic-run-2');
  assert.equal(emitted.length, 2);
  assert.doesNotMatch(JSON.stringify(emitted), /synthetic-secret|private email|private chat|authorization/);
  assert.equal(emitted[1].error, 'provider_failure');
  const broken = createMetadataTracer({ emit: async () => { throw new Error('sensitive-provider-error'); } });
  broken.handleLLMStart({}, [], 'x');
  await broken.handleLLMError(privateData, 'x');
});
