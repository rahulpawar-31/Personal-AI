import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latestOnly } from '../src/lib/latestOnly.js';

test('only the newest request is current, even after returning to the same repository', () => {
  const requests = latestOnly();
  const firstA = requests.next();
  const b = requests.next();
  const secondA = requests.next();
  assert.deepEqual([firstA(), b(), secondA()], [false, false, true]);
});

test('cancel leaves no request current', () => {
  const requests = latestOnly();
  const pending = requests.next();
  requests.cancel();
  assert.equal(pending(), false);
});
