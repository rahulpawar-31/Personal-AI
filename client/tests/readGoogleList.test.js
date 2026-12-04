import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readGoogleList } from '../src/lib/readGoogleList.js';

test('only a successful array response can confirm an empty Google result', async () => {
  assert.deepEqual(await readGoogleList(new Response('[]')), { status: 'ok', items: [] });
  assert.deepEqual(await readGoogleList(new Response('{"error":"unavailable"}', { status: 503 })), { status: 'error' });
  assert.deepEqual(await readGoogleList(new Response('{"error":"unavailable"}')), { status: 'error' });
  assert.deepEqual(await readGoogleList(new Response('not json')), { status: 'error' });
});

test('expired Google grant is distinct from other authentication failures', async () => {
  assert.deepEqual(await readGoogleList(new Response('{"error":"google_auth_required"}', { status: 401 })), { status: 'auth' });
  assert.deepEqual(await readGoogleList(new Response('{"error":"Session ended"}', { status: 401 })), { status: 'error' });
});
