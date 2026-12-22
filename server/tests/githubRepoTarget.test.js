import { test } from 'node:test';
import assert from 'node:assert/strict';
import github from '../services/github.js';
import { executeAction } from '../lib/actions.js';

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

const shared = { GITHUB_TOKEN: 'synthetic-token', GITHUB_REPOS: 'acme/app,me/app,me/tool' };

test('a short name two repositories share is refused without calling GitHub', async (t) => {
  const urls = recordFetch(t);
  await assert.rejects(github.deleteIssue(7, 'app', shared), /"app" matches more than one repository \(acme\/app, me\/app\)/);
  assert.deepEqual(urls, []);
  await github.closeIssue(7, 'me/app', shared);
  assert.match(urls[0], /repos\/me\/app\//);
});

test('the repositories offered use full names only where short names clash', () => {
  assert.deepEqual(github.repoChoices(github.getRepos(shared)), ['acme/app', 'me/app', 'tool']);
});

test('closing an issue in an unknown repository reports that, not a missing issue', async (t) => {
  const urls = recordFetch(t);
  await assert.rejects(executeAction('close_issue', { taskId: 7, repo: 'sandbox' }, '', creds), /not one of your configured repositories/);
  assert.deepEqual(urls, []);
});

test('asking which repository is marked as stopped before anything was sent', async (t) => {
  const urls = recordFetch(t);
  const result = await executeAction('delete_issue', { taskId: 7 }, '', creds);
  assert.match(result.error, /Which repo/);
  assert.equal(result.notStarted, true);
  assert.deepEqual(urls, []);
});

test('a close that GitHub rejects is not marked, since a write was attempted', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 500 }));
  t.mock.method(console, 'error', () => {});
  const result = await executeAction('close_issue', { taskId: 7, repo: 'side-app' }, '', creds);
  assert.ok(result.error);
  assert.notEqual(result.notStarted, true);
});
