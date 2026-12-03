import { readFileSync } from 'node:fs';
import { assertProductionConfig } from '../lib/startupConfig.js';
import { provisionOwner } from '../lib/provisionOwner.js';
import { initDB, getPool, dbFindByUsername, dbCreateUser, dbSetAdmin } from '../services/db.js';

try {
  if (process.stdin.isTTY || process.argv[2] !== '--password-stdin') {
    throw new Error('Pass --password-stdin and pipe the password over stdin (never as a command argument)');
  }
  assertProductionConfig();
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  await initDB();
  await provisionOwner({ username: process.env.OWNER_USERNAME, email: process.env.OWNER_EMAIL, password }, {
    findByUsername: dbFindByUsername, createUser: dbCreateUser, setAdmin: dbSetAdmin,
  });
  console.log('Owner account provisioned. Sign in with the configured username and password.');
} catch {
  // Database errors may contain values; never print the password or raw error.
  console.error('Owner provisioning failed. Check configuration, password length (12+), and whether the account already exists.');
  process.exitCode = 1;
} finally {
  await getPool()?.end();
}
