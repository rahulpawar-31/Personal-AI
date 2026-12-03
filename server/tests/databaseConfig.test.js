import { test } from 'node:test';
import assert from 'node:assert/strict';
import tls from 'node:tls';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { databaseConfig } from '../lib/databaseConfig.js';

test('remote TLS policy survives pg parsing and URL attempts to weaken it', () => {
  for (const query of ['sslmode=disable', 'sslmode=no-verify', 'ssl=false', 'sslmode=require&uselibpqcompat=true', 'sslmode=verify-ca']) {
    const config = databaseConfig({ DATABASE_URL: `postgres://user:password@db.example.test/db?${query}` });
    assert.equal(new pg.Client(config).connectionParameters.ssl.rejectUnauthorized, true, query);
  }
  assert.throws(() => databaseConfig({ DATABASE_URL: 'not-a-url-with-private-data' }), { message: 'DATABASE_URL must be a valid PostgreSQL URL' });
});

test('plaintext opt-out is limited to explicit local development', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const env = { DATABASE_URL: `postgres://user:password@${host}/db`, DATABASE_SSL: 'false' };
    assert.equal(databaseConfig(env).ssl, false);
    assert.throws(() => databaseConfig({ ...env, NODE_ENV: 'production' }), /loopback/);
  }
  for (const url of ['postgres://db.example.test/db', 'postgres://localhost/db?host=remote.example.test']) {
    assert.throws(() => databaseConfig({ DATABASE_URL: url, DATABASE_SSL: 'false' }), /loopback/);
  }
});

test('TLS accepts a trusted certificate and refuses untrusted certificates and wrong hosts', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'devos-db-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  const server = tls.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, socket => socket.end());
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const connect = (ssl, servername = 'localhost') => new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port: server.address().port, ...ssl, servername }, () => { socket.end(); resolve(socket.authorized); });
    socket.on('error', reject);
  });
  const env = { DATABASE_URL: 'postgres://db.example.test/db' };
  const ssl = databaseConfig({ ...env, DATABASE_CA_FILE: cert }).ssl;
  assert.equal(await connect(ssl), true);
  assert.equal(databaseConfig({ ...env, DATABASE_CA_CERT: readFileSync(cert, 'utf8') }).ssl.ca, ssl.ca);
  await assert.rejects(connect(databaseConfig(env).ssl), /self.signed|certificate/i);
  await assert.rejects(connect(ssl, 'wrong.example.test'), /hostname|altnames/i);
});
