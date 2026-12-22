import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';

process.env.JWT_SECRET = 'github-read-failures-test-secret-32-chars';

const { createGitHubRouter } = await import('../routes/github.js');

const creds = { GITHUB_TOKEN: 'synthetic-token', GITHUB_REPOS: 'me/app' };
const paths = ['/api/prs', '/api/github/issues', '/api/github/merged', '/api/github/branches', '/api/github/changelog'];

async function serve(t, loadCreds = async () => creds) {
  const router = createGitHubRouter({
    requireAuth: (req, res, next) => {
      req.user = { userId: 7 };
      next();
    },
    getUserCreds: loadCreds,
  });
  const server = express().use(router).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

// Only calls to GitHub are faked; calls to the local test server go through.
function fakeGitHub(t, respond) {
  const real = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => (String(url).startsWith('https://api.github.com') ? respond() : real(url, options)));
}

test('a GitHub failure is reported by every read, never as an empty result', async (t) => {
  fakeGitHub(t, async () => new Response('{"message":"unavailable"}', { status: 502 }));
  const base = await serve(t);
  for (const path of paths) assert.equal((await fetch(base + path)).status, 503, path);
});

test('saved keys that cannot be loaded are an error, not an empty repository', async (t) => {
  const base = await serve(t, async (_id, { throwOnError } = {}) => {
    if (throwOnError) throw new Error('database down');
    return {};
  });
  for (const path of [...paths, '/api/github/repos']) assert.equal((await fetch(base + path)).status, 503, path);
});

test('a missing token or repository is an error, not an empty list', async (t) => {
  fakeGitHub(t, async () => assert.fail('GitHub should not be asked'));
  for (const incomplete of [{ GITHUB_REPOS: 'me/app' }, { GITHUB_TOKEN: 'synthetic-token' }, {}]) {
    const base = await serve(t, async () => incomplete);
    for (const path of paths) assert.equal((await fetch(base + path)).status, 503, `${path} ${Object.keys(incomplete)}`);
  }
});

test('with no repository saved, the list of repositories is still an empty list', async (t) => {
  const base = await serve(t, async () => ({}));
  assert.deepEqual(await (await fetch(`${base}/api/github/repos`)).json(), []);
});

test('a repository with nothing in it still answers with empty lists', async (t) => {
  fakeGitHub(t, async () => new Response('[]'));
  const base = await serve(t);
  for (const path of paths.slice(0, 4)) assert.deepEqual(await (await fetch(base + path)).json(), [], path);
});

test('a branch whose last commit cannot be read fails the check instead of looking active', async (t) => {
  const real = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).startsWith('https://api.github.com')) return real(url, options);
    if (String(url).includes('/commits?')) return new Response('{}', { status: 403 });
    return new Response(JSON.stringify([{ name: 'old-work', protected: false, commit: { sha: 'abcdef1234567' } }]));
  });
  const base = await serve(t);
  assert.equal((await fetch(`${base}/api/github/branches`)).status, 503);
});
