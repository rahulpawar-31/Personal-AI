import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIRM_REQUIRED_INTENTS } from '../lib/actions.js';
import { APPROVAL_SCHEMAS, validateApprovalParams, ApprovalValidationError } from '../lib/approvalParams.js';
const valid = {
  add_task: { title: 'Review the launch plan' },
  update_task: { taskId: '123', status: 'Done', source: 'todoist' },
  delete_task: { taskId: 'task-123', source: 'notion' },
  create_note: { title: 'Meeting notes', body: 'Reviewed plan' },
  create_event: { title: 'Review', date: '2030-01-01T10:00', duration: 30 },
  update_event: { taskId: 'event-123', date: '2030-01-02T10:00' },
  delete_event: { title: 'Review' },
  block_focus_time: {},
  send_email: { to: 'reviewer@example.test', title: 'Review', body: 'Please review.' },
  create_issue: { title: 'Fix issue', body: 'Exact reviewed body', repo: 'owner/repo', labels: ['bug'] },
  delete_issue: { taskId: 123 }, close_issue: { taskId: '123' }, reopen_issue: { taskId: '123' },
  update_issue: { taskId: '123', labels: [] }, comment_issue: { taskId: '123', body: 'Reviewed.' },
  close_pr: { taskId: '123' }, save_memory: { memKey: 'timezone', memValue: 'Asia/Kolkata' },
};
test('every protected intent has an approval schema and accepts representative valid parameters', () => {
  assert.deepEqual(new Set(Object.keys(APPROVAL_SCHEMAS)), CONFIRM_REQUIRED_INTENTS);
  for (const [intent, params] of Object.entries(valid)) assert.doesNotThrow(() => validateApprovalParams(intent, params), intent);
});
test('malformed edits, credential/identity overrides and unsupported action types fail closed', () => {
  for (const edited of [[], 'approved', null, { userId: 99 }, { userId: null }, { creds: {} }, { intent: 'send_email' }, { title: { nested: 'object' } }, JSON.parse('{"__proto__":{"admin":true}}')]) {
    assert.throws(() => validateApprovalParams('add_task', valid.add_task, { edited }), ApprovalValidationError);
  }
  assert.throws(() => validateApprovalParams('add_task', valid.add_task, { approved: true }), ApprovalValidationError);
  assert.throws(() => validateApprovalParams('get_emails', {}, {}), ApprovalValidationError);
  assert.throws(() => validateApprovalParams('toString', {}, {}), ApprovalValidationError);
});
test('unsafe headers, invalid targets, dates and resource limits are rejected before execution', () => {
  for (const [intent, edited] of [
    ['send_email', { to: 'a@example.test\r\nBcc: b@example.test' }], ['send_email', { title: 'Subject\nBcc: b@example.test' }],
    ['create_event', { duration: -1 }], ['create_event', { date: 'not a date' }], ['create_event', { duration: '30' }],
    ['create_event', { recurring: true, days: [8], time: '99:00' }], ['create_issue', { repo: 'https://evil.test/repo' }],
    ['close_issue', { taskId: '../other' }], ['update_issue', { status: 'unknown' }], ['save_memory', { memValue: 'x'.repeat(65001) }],
  ]) assert.throws(() => validateApprovalParams(intent, valid[intent], { edited }), ApprovalValidationError, intent);
});
test('reviewed edits override the draft and classic inert placeholders do not break valid approvals', () => {
  const params = validateApprovalParams('send_email', { ...valid.send_email, taskId: null, recurring: false }, { edited: { body: 'Reviewed final email' } });
  assert.equal(params.body, 'Reviewed final email');
  assert.equal(Object.hasOwn(params, 'taskId'), false);
  assert.equal(Object.hasOwn(params, 'recurring'), false);
  assert.deepEqual(validateApprovalParams('create_event', { title: 'Recurring review', recurring: true, days: [1, 3], time: '15:00' }).days, [1, 3]);
});
