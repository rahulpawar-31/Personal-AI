import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';

process.env.JWT_SECRET = 'content-approve-test-secret-32-characters';

const { createContentRouter } = await import('../routes/content.js');

async function approve(t, creds) {
  const posts = [];
  const pass = (req, res, next) => next();
  const router = createContentRouter({
    requireAuth: (req, res, next) => {
      req.user = { userId: 7 };
      next();
    },
    sendLimiter: pass,
    getUserCreds: async () => creds,
    postJson: async (url) => {
      posts.push(url);
      return { ok: true };
    },
    recordApprovedDraft: async () => {},
  });
  const server = express().use(express.json()).use(router).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/content/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ original: 'a', edited: 'b', postNow: true }),
  });
  return { posts, body: await response.json() };
}

test('an account without its own webhook never posts to the server-wide one', async (t) => {
  const saved = process.env.LINKEDIN_WEBHOOK_URL;
  process.env.LINKEDIN_WEBHOOK_URL = 'https://hooks.example.test/operator';
  t.after(() => {
    if (saved === undefined) delete process.env.LINKEDIN_WEBHOOK_URL;
    else process.env.LINKEDIN_WEBHOOK_URL = saved;
  });
  const { posts, body } = await approve(t, {});
  assert.deepEqual(posts, []);
  assert.deepEqual(body, { ok: true, posted: false });
});

test('an account with its own webhook still posts to it', async (t) => {
  const { posts, body } = await approve(t, { LINKEDIN_WEBHOOK_URL: 'https://hooks.example.test/mine' });
  assert.deepEqual(posts, ['https://hooks.example.test/mine']);
  assert.deepEqual(body, { ok: true, posted: true });
});
