import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { productionEncryptionProblem } from '../lib/secretStrength.js';
import { createCipher } from '../services/encryption.js';
const strong = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
test('production rejects missing, weak, repetitive and placeholder encryption secrets without printing values', () => {
  for (const value of ['', 'short', 'x'.repeat(64), 'your_32_char_random_secret_here', 'example-0123456789-abcdefghijklmnopqrstuvwxyz']) {
    assert.match(productionEncryptionProblem({ NODE_ENV: 'production', ENCRYPTION_SECRET: value }), /ENCRYPTION_SECRET/);
    const child = spawnSync(process.execPath, ['--input-type=module','-e', "await import('./server/services/encryption.js')"], { cwd: new URL('../../', import.meta.url), env: { PATH: process.env.PATH, NODE_ENV: 'production', ENCRYPTION_SECRET: value }, encoding: 'utf8' });
    assert.equal(child.status, 1);
    if (value) assert.equal((child.stderr + child.stdout).includes(value), false);
  }
  assert.equal(productionEncryptionProblem({ NODE_ENV: 'production', ENCRYPTION_SECRET: strong }), null);
  assert.equal(productionEncryptionProblem({ NODE_ENV: 'test' }), null);
});
test('a strong current secret can migrate data from a weaker previous secret', () => {
  const old = createCipher({ secret: 'old-development-style-secret' }).encrypt('synthetic-credential');
  const current = createCipher({ secret: strong, previousSecret: 'old-development-style-secret' });
  assert.equal(current.decrypt(old), 'synthetic-credential');
  assert.equal(current.needsReencrypt(old), true);
  assert.equal(current.needsReencrypt(current.encrypt(current.decrypt(old))), false);
});
