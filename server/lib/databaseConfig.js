import { readFileSync } from 'node:fs';
import { isProduction } from './env.js';

export function databaseConfig(env = process.env) {
  let url;
  try {
    url = new URL(env.DATABASE_URL);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error();
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL URL');
  }
  const host = url.searchParams.get('host') || url.hostname;
  const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
  const disable = env.DATABASE_SSL === 'false';
  if (disable && (isProduction(env) || !local)) {
    throw new Error('DATABASE_SSL=false is allowed only for loopback databases outside production');
  }
  const ssl = { rejectUnauthorized: true };
  const caFile = env.DATABASE_CA_FILE || url.searchParams.get('sslrootcert');
  if (env.DATABASE_CA_CERT) ssl.ca = env.DATABASE_CA_CERT;
  else if (caFile) ssl.ca = readFileSync(caFile, 'utf8');
  for (const [param, key] of [['sslcert', 'cert'], ['sslkey', 'key']]) {
    if (url.searchParams.get(param)) ssl[key] = readFileSync(url.searchParams.get(param), 'utf8');
  }
  // pg parses connectionString after the explicit options. Remove every TLS
  // parameter so sslmode=no-verify/require/disable cannot replace our policy.
  for (const param of [...url.searchParams.keys()]) {
    if (param.startsWith('ssl') || param === 'uselibpqcompat') url.searchParams.delete(param);
  }
  const neon = host.endsWith('.neon.tech');
  return {
    connectionString: url.toString(), ssl: disable ? false : ssl,
    max: neon ? 5 : 10, idleTimeoutMillis: neon ? 10000 : 30000,
    connectionTimeoutMillis: 5000,
  };
}
