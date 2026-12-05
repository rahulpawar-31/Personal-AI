import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approveOutcome } from '../src/lib/approveOutcome.js';

test('a publish that did not happen keeps the draft and says so', () => {
  const outcome = approveOutcome(true, true, { ok: true, posted: false });
  assert.equal(outcome.done, false);
  assert.match(outcome.message, /not confirmed/);
  assert.doesNotMatch(outcome.message, /^✓/);
});

test('an error reply or unreadable reply keeps the draft', () => {
  for (const [ok, data] of [
    [false, { error: 'Too many requests' }],
    [false, null],
    [true, null],
    [true, {}],
  ]) {
    for (const postNow of [true, false]) assert.equal(approveOutcome(postNow, ok, data).done, false);
  }
  assert.match(approveOutcome(true, false, { error: 'Too many requests' }).message, /Not posted.*Too many requests/);
});

test('only a confirmed result clears the editor', () => {
  assert.deepEqual(approveOutcome(true, true, { ok: true, posted: true }), { done: true, message: '✓ Posted to LinkedIn' });
  assert.deepEqual(approveOutcome(false, true, { ok: true, posted: false }), { done: true, message: '✓ Saved to voice profile' });
});
