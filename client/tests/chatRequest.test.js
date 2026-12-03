import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChatSubmission, canRetryChat } from '../src/lib/chatRequest.js';

test('a submission keeps its original payload through retry and a deliberate repeat gets a different identity', () => {
  let next = 0;
  const history = [{ role: 'assistant', content: 'What next?' }];
  const request = createChatSubmission({ message: 'Write a draft', history, agent: true, userId: 7 }, () => `synthetic-request-${++next}`);
  history[0].content = 'changed later';
  const retryAfterReload = JSON.parse(JSON.stringify(request));
  assert.equal(retryAfterReload.requestId, request.requestId);
  assert.equal(retryAfterReload.history[0].content, 'What next?');
  assert.equal(retryAfterReload.agent, true);
  const repeated = createChatSubmission({ ...request }, () => `synthetic-request-${++next}`);
  assert.notEqual(repeated.requestId, request.requestId);
});

test('only transport/in-progress errors offer a same-request retry; uncertain effects require inspection', () => {
  assert.equal(canRetryChat(new TypeError('connection lost')), true);
  assert.equal(canRetryChat({ name: 'AbortError' }), true);
  assert.equal(canRetryChat({ code: 'REQUEST_IN_PROGRESS' }), true);
  assert.equal(canRetryChat({ code: 'CHAT_STREAM_INTERRUPTED' }), true);
  assert.equal(canRetryChat({ code: 'REQUEST_OUTCOME_UNKNOWN' }), false);
  assert.equal(canRetryChat({ code: 'REQUEST_ID_CONFLICT' }), false);
});
