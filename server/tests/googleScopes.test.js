import { test } from 'node:test';
import assert from 'node:assert/strict';
import { googleScopes } from '../lib/googleScopes.js';
import { getAuthUrl } from '../services/auth.js';

test('sign-in requests identity only and basic connection requests read-only data', () => {
  assert.deepEqual(googleScopes(), ['openid','email','profile']);
  const scopes = googleScopes('read');
  assert.ok(scopes.includes('https://www.googleapis.com/auth/gmail.readonly'));
  assert.ok(scopes.includes('https://www.googleapis.com/auth/calendar.events.owned.readonly'));
  assert.equal(scopes.some(s => /modify|compose|send$/.test(s)), false);
});
test('write permissions are requested individually through incremental consent', () => {
  for (const capability of ['gmail-send','gmail-draft','gmail-archive','calendar-write']) {
    const scopes = googleScopes(capability);
    assert.equal(scopes.length, googleScopes('read').length + 1);
    assert.equal(scopes.includes('https://www.googleapis.com/auth/calendar'), false);
    const url = new URL(getAuthUrl('https://app.test', 'signed-state', capability));
    assert.equal(url.searchParams.get('include_granted_scopes'), 'true');
    assert.equal(url.searchParams.get('state'), 'signed-state');
  }
  assert.throws(() => googleScopes('all'), /Unknown/);
});
