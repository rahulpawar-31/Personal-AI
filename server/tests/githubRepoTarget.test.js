import { test } from 'node:test';
import assert from 'node:assert/strict';
import github from '../services/github.js';

const creds = { GITHUB_TOKEN: 'synthetic-token', GITHUB_REPOS: 'me/prod-app,me/side-app' };

function recordFetch(t, reply = { number: 7, title: 'Synthetic', state: 'closed', node_id: 'n1' }) {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify(String(url).endsWith('/graphql') ? { data: {} } : reply));
  });
  return urls;
}

const writes = {
  createIssue: () => github.createIssue('Title', 'sandbox', '', [], creds),
  deleteIssue: () => github.deleteIssue(7, 'sandbox', creds),
  closeIssue: () => github.closeIssue(7, 'sandbox', creds),
  reopenIssue: () => github.reopenIssue(7, 'sandbox', creds),
  updateIssue: () => github.updateIssue(7, 'sandbox', { title: 'New' }, creds),
  commentOnIssue: () => github.commentOnIssue(7, 'Hello', 'sandbox', creds),
  closePR: () => github.closePR(7, 'sandbox', creds),
};

for (const [name, call] of Object.entries(writes)) {
  test(`${name} refuses an unknown repository name without calling GitHub`, async (t) => {
    const urls = recordFetch(t);
    await assert.rejects(call, /"sandbox" is not one of your configured repositories/);
    assert.deepEqual(urls, []);
  });
}

test('a short name, a full name and no name still pick the right repository', async (t) => {
  const urls = recordFetch(t);
  await github.closeIssue(7, 'Side-App', creds);
  await github.closeIssue(7, 'me/side-app', creds);
  await github.closeIssue(7, undefined, creds);
  assert.deepEqual(
    urls.map((u) => u.match(/repos\/([^/]+\/[^/]+)/)[1]),
    ['me/side-app', 'me/side-app', 'me/prod-app']
  );
});
