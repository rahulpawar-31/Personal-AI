import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOAuthState, oauthBrowserNonce, OAUTH_STATE_TTL_MS } from '../lib/oauthState.js';

function fixture() {
  let time = 1_800_000_000_000;
  const used = new Set();
  const state = createOAuthState({ secret: () => 'synthetic-oauth-state-test-secret', now: () => time,
    consumeNonce: async nonce => { if (used.has(nonce)) return false; used.add(nonce); return true; },
  });
  const browser = 'a'.repeat(43);
  const payload = { mode: 'connect', uid: 7, origin: 'https://frontend.test', callbackOrigin: 'https://api.test' };
  return { state, browser, payload, advance: ms => { time += ms; } };
}

test('state is browser-bound, single-use and atomic under concurrent callbacks', async () => {
  const { state, browser, payload } = fixture();
  const signed = state.issue(payload, browser);
  assert.equal(await state.consume(signed, undefined), null);
  assert.equal(await state.consume(signed, 'other-browser'), null);
  const results = await Promise.all([state.consume(signed, browser), state.consume(signed, browser)]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(await state.consume(signed, browser), null);
});

test('malformed, tampered, future and expired state is refused', async () => {
  const f = fixture();
  const signed = f.state.issue(f.payload, f.browser);
  for (const bad of [null, '', [], signed + '.extra', 'invalid.state', signed.replace(/^./, 'X')]) {
    assert.equal(f.state.verify(bad), null);
  }
  f.advance(-1);
  assert.equal(f.state.verify(signed), null);
  f.advance(OAUTH_STATE_TTL_MS + 1);
  assert.equal(await f.state.consume(signed, f.browser), null);
});

test('frontend forwarding preserves browser binding, single use and original expiry', async () => {
  const f = fixture();
  const original = f.state.issue(f.payload, f.browser);
  f.advance(OAUTH_STATE_TTL_MS - 100);
  const forwarded = f.state.forward(f.state.verify(original));
  const out = await f.state.consume(forwarded, f.browser);
  assert.equal(out.forwarded, true);
  assert.equal(out.uid, 7);
  assert.equal(out.origin, f.payload.origin);
  assert.equal(out.callbackOrigin, f.payload.callbackOrigin);
  assert.equal(await f.state.consume(original, f.browser), null);
  f.advance(101);
  assert.equal(f.state.verify(forwarded), null);
});

test('browser cookie is host-only, HttpOnly, Lax and Secure for the HTTPS proxy origin', () => {
  let saved;
  const res = { cookie: (name, value, opts) => { saved = { name, value, opts }; } };
  const nonce = oauthBrowserNonce({ cookies: {} }, res, 'https://frontend.test');
  assert.equal(saved.opts.httpOnly, true);
  assert.equal(saved.opts.secure, true);
  assert.equal(saved.opts.sameSite, 'lax');
  assert.equal(saved.opts.domain, undefined);
  assert.equal(saved.opts.path, '/api/auth/google');
  assert.equal(oauthBrowserNonce({ cookies: { [saved.name]: nonce } }, res, 'https://frontend.test'), nonce);
});
