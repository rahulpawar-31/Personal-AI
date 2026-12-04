import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLocalToday } from '../src/dateInput.js';

test('only the date on the local calendar counts as today', () => {
  const justAfterMidnight = new Date(2026, 0, 5, 0, 10);
  assert.equal(isLocalToday('2026-01-05', justAfterMidnight), true);
  assert.equal(isLocalToday('2026-01-04', justAfterMidnight), false);
  assert.equal(isLocalToday(undefined, justAfterMidnight), false);
});
