import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setRefreshCookie, clearRefreshCookie } from '../services/users.js';

test('HTTPS refresh cookies are host-only, HttpOnly, Secure and Lax, with a narrow path', async () => {
  const saved = process.env.PUBLIC_URL;
  process.env.PUBLIC_URL = 'https://api.example.test';
  try {
    let cookie;
    await setRefreshCookie(
      {
        cookie: (name, value, options) => {
          cookie = { name, value, options };
        },
      },
      { id: 7, username: 'test-owner' },
      { token: 'synthetic-refresh-token', expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000 }
    );
    assert.equal(cookie.name, 'refresh_token');
    assert.equal(cookie.value, 'synthetic-refresh-token');
    assert.ok(cookie.options.maxAge > 29 * 24 * 60 * 60 * 1000);
    cookie.options.maxAge = 30 * 24 * 60 * 60 * 1000;
    assert.deepEqual(cookie.options, { httpOnly: true, sameSite: 'lax', secure: true, maxAge: 30 * 24 * 60 * 60 * 1000, path: '/api/auth/refresh' });
    let cleared;
    clearRefreshCookie({
      clearCookie: (name, options) => {
        cleared = { name, options };
      },
    });
    assert.equal(cleared.name, cookie.name);
    assert.equal(cleared.options.path, cookie.options.path);
    assert.equal(cleared.options.domain, undefined);
    assert.equal(cleared.options.secure, true);
    assert.equal(cleared.options.httpOnly, true);
  } finally {
    if (saved === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = saved;
  }
});
