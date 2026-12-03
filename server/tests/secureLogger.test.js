import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeDiagnostic, logger } from '../lib/secureLogger.js';

test('nested synthetic credentials, provider payloads and error wording are never emitted', t => {
  const lines = [];
  t.mock.method(console, 'error', line => lines.push(line));
  const secret = 'synthetic-private-secret';
  const error = Object.assign(new Error(`provider URL includes ${secret}`), { code: 'ECONNRESET', status: 503, requestId: 'request-123', headers: { authorization: `Bearer ${secret}` }, response: { data: { access_token: secret } } });
  logger.error('auth.refresh.failed', error, { details: { status: 503, headers: { cookie: secret }, password: secret }, count: 2, body: secret }, `Bearer ${secret}`);
  const text = lines.join('');
  assert.doesNotMatch(text, /synthetic-private-secret|Bearer/);
  const out = JSON.parse(lines[0]);
  assert.equal(out.event, 'auth.refresh.failed');
  assert.equal(out.details[0].code, 'ECONNRESET');
  assert.equal(out.details[0].requestId, 'request-123');
  assert.equal(out.details[1].count, 2);
  assert.match(out.diagnosticId, /^[a-f0-9-]+$/);
});
test('sanitizing circular objects and hostile getters remains safe', () => {
  const value = { status: 500 }; value.details = value;
  Object.defineProperty(value, 'error', { enumerable: true, get() { throw new Error('must not evaluate'); } });
  assert.deepEqual(sanitizeDiagnostic(value), { status: 500, details: '[Circular]', error: '[REDACTED]' });
});

test('provider Error getters cannot break diagnostic logging', () => {
  const error = new Error('private error');
  Object.defineProperty(error, 'code', { get() { throw new Error('private getter'); } });
  assert.deepEqual(sanitizeDiagnostic(error), { name: 'Error', code: '[REDACTED]' });
});
