import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.ENCRYPTION_SECRET = 'integration-names-test-secret-32-chars';

const { integrationNameProblem, keyMetaByService } = await import('../services/integrations.js');
const { encrypt } = await import('../services/encryption.js');

test('only supported service and key name pairs may be saved', () => {
  assert.equal(integrationNameProblem('github', 'GITHUB_TOKEN'), null);
  assert.equal(integrationNameProblem('linkedin', 'LINKEDIN_WEBHOOK_URL'), null);
  for (const [service, keyName] of [
    ['__proto__', 'toString'],
    ['constructor', 'prototype'],
    ['toString', 'GITHUB_TOKEN'],
    ['github', '__proto__'],
    ['other', 'LINKEDIN_WEBHOOK_URL'],
    ['google', 'GOOGLE_OAUTH_TOKENS'],
  ]) {
    assert.equal(typeof integrationNameProblem(service, keyName), 'string', `${service} / ${keyName}`);
  }
});

test('a hostile row already in the database cannot change Object.prototype', (t) => {
  const original = Object.prototype.toString;
  t.after(() => {
    Object.prototype.toString = original;
  });
  const row = (service, keyName) => ({ service, keyName, keyValue: encrypt('synthetic-value-000000000000'), updatedAt: null });

  const result = keyMetaByService([row('__proto__', 'toString'), row('constructor', 'name'), row('github', '__proto__'), row('github', 'GITHUB_TOKEN')]);

  assert.equal(Object.prototype.toString, original);
  assert.deepEqual(Object.keys(result), ['github']);
  assert.deepEqual(Object.keys(result.github), ['GITHUB_TOKEN']);
});
