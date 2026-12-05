import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readList } from '../src/lib/readList.js';

const reply = (body, status = 200) => Promise.resolve(new Response(body, { status }));

test('only a successful array response can confirm an empty list', async () => {
  assert.deepEqual(await readList(reply('[]')), []);
  assert.equal(await readList(reply('{"error":"unavailable"}', 503)), null);
  assert.equal(await readList(reply('[]', 500)), null);
  assert.equal(await readList(reply('{"error":"unavailable"}')), null);
  assert.equal(await readList(reply('not json')), null);
  assert.equal(await readList(Promise.reject(new TypeError('network down'))), null);
});
