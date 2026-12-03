import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import cookieParser from 'cookie-parser';
import { google } from 'googleapis';
import auth from '../services/auth.js';
import router from '../routes/auth.js';
import { dbCreateGoogleUser, dbDeleteUser } from '../services/db.js';
import { signToken, verifyToken } from '../services/users.js';

const FRONTEND = 'https://personal-ai-blue.vercel.app';
const API = 'https://personal-ai-f2f9.onrender.com';
const decode = state => JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString());

async function setup(t, { googleId } = {}) {
  const env = { NODE_ENV: 'test', OWNER_USERNAME: 'owner', PUBLIC_URL: API, JWT_SECRET: 'test-only-oauth-routing-signature-secret' };
  const keys = [...Object.keys(env), 'FRONTEND_URL', 'EXTRA_ALLOWED_ORIGINS'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, env);
  t.after(() => { for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
  t.mock.method(auth, 'getAuthUrl', (origin, state) => {
    const url = new URL('/o/oauth2/v2/auth', 'https://accounts.google.com');
    url.searchParams.set('redirect_uri', `${origin}/api/auth/google/callback`);
    url.searchParams.set('state', state);
    return url.href;
  });
  const exchanges = [];
  const grants = [];
  t.mock.method(auth, 'createOAuth2Client', origin => ({ setCredentials() {}, getToken: async code => {
    exchanges.push({ origin, code });
    if (googleId) return { tokens: { access_token: 'test-only-google-access-token' } };
    throw new Error('test stops before any real Google or account operation');
  } }));
  if (googleId) {
    t.mock.method(auth, 'saveTokens', async (...args) => { grants.push(args); });
    t.mock.method(google, 'oauth2', () => ({ userinfo: { get: async () => ({ data: { id: googleId, email: `${googleId}@example.test`, verified_email: true } }) } }));
  }
  const app = express(); app.use(cookieParser()); app.use(router);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  let browserCookie;
  const request = (url, options = {}) => fetch(new URL(url, base), { ...options, headers: { ...(browserCookie ? { Cookie: browserCookie } : {}), ...options.headers }, redirect: 'manual' });
  const start = async origin => {
    const response = await request(`/api/auth/google/signin?origin=${encodeURIComponent(origin)}`);
    assert.equal(response.status, 302);
    browserCookie = response.headers.get('set-cookie').split(';')[0];
    return new URL(response.headers.get('location'));
  };
  const connect = async token => {
    const response = await request(`/api/auth/google/init?origin=${encodeURIComponent(API)}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    browserCookie = response.headers.get('set-cookie').split(';')[0];
    return new URL((await response.json()).url);
  };
  return { request, start, connect, exchanges, grants };
}

test('Google keeps its registered API callback while the browser returns and completes through Vercel', async t => {
  const { start, request, exchanges } = await setup(t);
  const google = await start(FRONTEND);
  assert.equal(google.searchParams.get('redirect_uri'), `${API}/api/auth/google/callback`);
  const state = google.searchParams.get('state');
  assert.equal(decode(state).origin, FRONTEND);
  assert.equal(decode(state).callbackOrigin, API);

  const first = await request(`/api/auth/google/callback?${new URLSearchParams({ state, code: 'test-code' })}`);
  assert.equal(first.status, 302);
  const forward = new URL(first.headers.get('location'));
  assert.equal(forward.origin, FRONTEND);
  assert.equal(forward.pathname, '/api/auth/google/callback');
  assert.equal(decode(forward.searchParams.get('state')).forwarded, true);
  assert.equal(forward.searchParams.get('code'), 'test-code');
  assert.equal(first.headers.get('set-cookie'), null, 'the API hop must not issue the browser session cookie');
  assert.deepEqual(exchanges, []);

  const second = await request(`${forward.pathname}${forward.search}`);
  assert.deepEqual(exchanges, [{ origin: API, code: 'test-code' }], 'the exchange still uses the exact callback registered with Google');
  assert.equal(new URL(second.headers.get('location')).origin, FRONTEND);
  assert.match(second.headers.get('location'), /auth_error=google_failed/);
});

test('untrusted requested origins fall back safely and a tampered forwarded state never exchanges a code', async t => {
  const { start, request, exchanges } = await setup(t);
  const google = await start('https://evil.example');
  const state = google.searchParams.get('state');
  assert.equal(decode(state).origin, FRONTEND);
  const [, signature] = state.split('.');
  const changed = { ...decode(state), origin: 'https://evil.example', forwarded: true };
  const tampered = `${Buffer.from(JSON.stringify(changed)).toString('base64url')}.${signature}`;
  const response = await request(`/api/auth/google/callback?${new URLSearchParams({ state: tampered, code: 'test-code' })}`);
  assert.equal(new URL(response.headers.get('location')).origin, FRONTEND);
  assert.match(response.headers.get('location'), /invalid_state/);
  assert.deepEqual(exchanges, []);
});

test('the forwarded sign-in issues a host-only refresh cookie that can restore the same account', async t => {
  const googleId = `routing-test-${Date.now()}`;
  const account = await dbCreateGoogleUser({ username: `oauth_${Date.now()}`, email: `${googleId}@example.test`, googleId });
  t.after(() => dbDeleteUser(account.id));
  const { start, request, exchanges } = await setup(t, { googleId });
  const googleUrl = await start(FRONTEND);
  const state = googleUrl.searchParams.get('state');
  const first = await request(`/api/auth/google/callback?${new URLSearchParams({ state, code: 'test-code' })}`);
  assert.equal(first.headers.get('set-cookie'), null);
  const forwarded = new URL(first.headers.get('location'));
  assert.equal(forwarded.origin, FRONTEND);
  const completed = await request(`${forwarded.pathname}${forwarded.search}`);
  assert.equal(completed.status, 302);
  const destination = new URL(completed.headers.get('location'));
  assert.equal(destination.origin, FRONTEND);
  assert.equal(destination.hash, '');
  assert.equal(destination.searchParams.get('google_signed_in'), 'true');
  assert.doesNotMatch(destination.href, /token=/);
  assert.deepEqual(exchanges, [{ origin: API, code: 'test-code' }]);
  const cookie = completed.headers.get('set-cookie');
  assert.match(cookie, /^refresh_token=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\/api\/auth\/refresh/);
  assert.doesNotMatch(cookie, /Domain=/i, 'the frontend response sets its own host-only cookie');
  const refreshed = await request('/api/auth/refresh', { method: 'POST', headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(refreshed.status, 200);
  const access = (await refreshed.json()).token;
  assert.equal(verifyToken(access).userId, account.id);
  const duplicate = await request('/api/auth/refresh', { method: 'POST', headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.headers.get('set-cookie'), null, 'a concurrent loser must not erase the winner cookie');
  const nextCookie = refreshed.headers.get('set-cookie').split(';')[0];
  const logout = await request('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${access}` } });
  assert.equal((await logout.json()).revoked, true);
  assert.equal((await request('/api/users/me', { headers: { Authorization: `Bearer ${access}` } })).status, 401);
  assert.equal((await request('/api/auth/refresh', { method: 'POST', headers: { Cookie: nextCookie } })).status, 401);
});

test('same-origin sign-in exchanges directly and cancelled consent returns safely to the frontend', async t => {
  const { start, request, exchanges } = await setup(t);
  const direct = await start(API);
  const directResult = await request(`/api/auth/google/callback?${new URLSearchParams({ state: direct.searchParams.get('state'), code: 'direct-code' })}`);
  assert.deepEqual(exchanges, [{ origin: API, code: 'direct-code' }]);
  assert.equal(new URL(directResult.headers.get('location')).origin, API);
  const split = await start(FRONTEND);
  const cancelled = await request(`/api/auth/google/callback?${new URLSearchParams({ state: split.searchParams.get('state'), error: 'access_denied' })}`);
  assert.equal(new URL(cancelled.headers.get('location')).origin, FRONTEND);
  assert.equal(exchanges.length, 1, 'cancelled consent does not attempt a token exchange');
});

for (const [name, previousId, replace] of [
  ['the same identity', 'current', false],
  ['a different identity', 'different', true],
  ['an unbound legacy identity', null, true],
]) {
  test(`Google connection replaces credentials for ${name} only when required`, async t => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const googleId = `connect-${suffix}`;
    const account = await dbCreateGoogleUser({ username: `connect_${suffix}`, email: `old-${suffix}@example.test`,
      googleId: previousId === 'current' ? googleId : previousId === null ? null : `old-${suffix}` });
    t.after(() => dbDeleteUser(account.id));
    const { connect, request, grants } = await setup(t, { googleId });
    const url = await connect(signToken(account));
    const result = await request(`/api/auth/google/callback?${new URLSearchParams({ state: url.searchParams.get('state'), code: 'synthetic-connect-code' })}`);
    assert.equal(result.status, 302);
    assert.doesNotMatch(result.headers.get('location'), /auth_error/);
    assert.deepEqual(grants, [[{ access_token: 'test-only-google-access-token' }, account.id, { replace }]]);
  });
}

for (const [name, configured, render, expected] of [
  ['Render commit metadata', undefined, 'a'.repeat(40), 'a'.repeat(40)],
  ['an explicit VPS revision ahead of Render metadata', 'b'.repeat(40), 'a'.repeat(40), 'b'.repeat(40)],
  ['invalid revision metadata without exposing it', 'synthetic-private-setting', 'a'.repeat(40), null],
]) {
  test(`public readiness reports ${name}`, async t => {
    const values = { DEVOS_REVISION: configured, RENDER_GIT_COMMIT: render };
    const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    t.after(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    const { request } = await setup(t);
    const response = await request('/api/ready');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, revision: expected });
  });
}
