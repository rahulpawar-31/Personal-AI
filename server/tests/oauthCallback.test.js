import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import cookieParser from 'cookie-parser';
import router from '../routes/auth.js';
import auth from '../services/auth.js';

test('OAuth proxy callbacks require the initiating browser and allow one exchange only', async t => {
  const saved = { PUBLIC_URL: process.env.PUBLIC_URL, FRONTEND_URL: process.env.FRONTEND_URL };
  process.env.PUBLIC_URL = 'https://api.example.test';
  process.env.FRONTEND_URL = 'https://frontend.example.test';
  const original = auth.createOAuth2Client;
  let exchanges = 0;
  auth.createOAuth2Client = () => ({ getToken: async () => { exchanges += 1; throw new Error('synthetic exchange failure'); } });
  const server = express().use(cookieParser()).use(router).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    auth.createOAuth2Client = original;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const start = await fetch(`${base}/api/auth/google/signin`, { redirect: 'manual' });
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const cookie = start.headers.get('set-cookie').split(';')[0];
  const first = await fetch(`${base}/api/auth/google/callback?${new URLSearchParams({ state, code: 'synthetic-code' })}`, { redirect: 'manual' });
  const target = new URL(first.headers.get('location'));
  assert.equal(target.origin, 'https://frontend.example.test');
  assert.equal(exchanges, 0, 'API hop forwards without consuming state or exchanging credentials');
  const final = `${base}${target.pathname}${target.search}`;
  for (const headers of [{}, { cookie: 'devos_oauth_browser=attacker' }]) {
    const response = await fetch(final, { headers, redirect: 'manual' });
    assert.match(response.headers.get('location'), /invalid_state/);
    assert.equal(exchanges, 0);
  }
  await fetch(final, { headers: { cookie }, redirect: 'manual' });
  assert.equal(exchanges, 1);
  const replay = await fetch(final, { headers: { cookie }, redirect: 'manual' });
  assert.match(replay.headers.get('location'), /invalid_state/);
  assert.equal(exchanges, 1);
});
