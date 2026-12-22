import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readContributions } from '../src/lib/readContributions.js';

const reply = (body, status = 200) => Promise.resolve(new Response(body, { status }));

test('stats are returned as they are', async () => {
  const stats = { totalCommits: 0, dailyActivity: [] };
  assert.deepEqual(await readContributions(reply(JSON.stringify(stats))), stats);
});

test('an error, an empty reply or an unreadable one is not stats', async () => {
  for (const request of [reply('{"error":"x"}', 500), reply('{}'), reply('null'), reply('<html>'), Promise.reject(new Error('offline'))]) {
    assert.equal(await readContributions(request), null);
  }
});
