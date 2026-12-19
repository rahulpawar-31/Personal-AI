import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approveOutcome } from '../src/lib/approveOutcome.js';

test('a publish that did not happen keeps the draft and says so', () => {
  const outcome = approveOutcome(true, 200, { ok: true, posted: false });
  assert.equal(outcome.done, false);
  assert.match(outcome.message, /not confirmed/);
  assert.doesNotMatch(outcome.message, /^✓/);
  // Saved posts keeps only the start of a post, so it is not offered as a copy.
  assert.doesNotMatch(outcome.message, /Saved posts|copy/);
});

test('an error reply or unreadable reply keeps the draft', () => {
  for (const [status, data] of [
    [429, { error: 'Too many requests' }],
    [502, null],
    [200, null],
    [200, {}],
  ]) {
    for (const postNow of [true, false]) assert.equal(approveOutcome(postNow, status, data).done, false);
  }
});

test('only a refused publish is reported as not posted', () => {
  assert.match(approveOutcome(true, 429, { error: 'Too many requests' }).message, /^Not posted.*Too many requests/);
  for (const [status, data] of [
    [500, { error: 'Server error' }],
    [502, null],
    [504, null],
    [200, null],
  ]) {
    const { message } = approveOutcome(true, status, data);
    assert.match(message, /not confirmed.*Check LinkedIn/);
    assert.doesNotMatch(message, /Not posted/);
  }
});

test('only a confirmed result clears the editor', () => {
  assert.deepEqual(approveOutcome(true, 200, { ok: true, posted: true }), { done: true, message: '✓ Posted to LinkedIn' });
  assert.deepEqual(approveOutcome(false, 200, { ok: true, posted: false }), { done: true, message: '✓ Saved to voice profile' });
});
