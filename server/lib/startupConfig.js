import { productionEncryptionProblem } from './secretStrength.js';
// server/lib/startupConfig.js
// Fail-closed startup checks. In production a missing or weak setting must stop
// the process, because each development fallback (a throwaway JWT secret, the
// JSON-file user store, open signup) silently weakens authentication.
import { isProduction } from './env.js';
import { parseAllowedHosts } from './outboundRequest.js';

export const MIN_JWT_SECRET_LENGTH = 32;
// Entropy can't be measured from the value alone, but a 32-character secret
// that repeats a few characters ("aaaa…", "abababab…") or reads as a
// placeholder is certainly guessable. `openssl rand -hex 32` yields ~16
// distinct characters, so this floor never rejects a properly generated one.
export const MIN_JWT_DISTINCT_CHARS = 10;
const PLACEHOLDER_JWT = /change.?me|your.?secret|placeholder|example|password|secret.?key/i;

// Returns a list of human-readable problems; empty outside production or when
// the configuration is complete.
export function productionConfigProblems(env = process.env) {
  if (!isProduction(env)) return [];
  const problems = [];
  const encryptionProblem = productionEncryptionProblem(env);
  if (encryptionProblem) problems.push(encryptionProblem);
  const jwt = env.JWT_SECRET ?? '';
  if (jwt.length < MIN_JWT_SECRET_LENGTH) {
    problems.push(`JWT_SECRET must be set to at least ${MIN_JWT_SECRET_LENGTH} characters`);
  } else if (new Set(jwt).size < MIN_JWT_DISTINCT_CHARS || PLACEHOLDER_JWT.test(jwt)) {
    problems.push('JWT_SECRET looks guessable (repetitive or a placeholder); generate one with `openssl rand -hex 32`');
  }
  if (!env.DATABASE_URL?.trim()) {
    problems.push('DATABASE_URL must be set (the JSON-file store is for development only)');
  }
  if (!env.OWNER_USERNAME?.trim()) {
    problems.push('OWNER_USERNAME must be set for out-of-band owner provisioning');
  } else if (!/^\w{3,32}$/.test(env.OWNER_USERNAME.trim())) {
    problems.push('OWNER_USERNAME must be 3–32 letters, numbers or underscores');
  }
  return problems;
}

// Production is declared only by NODE_ENV=production, so if that variable goes
// missing on the live host every check above is silently skipped and the app
// boots in development mode (open signup, JSON-file store, localhost CORS).
// Render sets RENDER=true on every service it runs, which is never the case on
// a developer's machine, so seeing it without NODE_ENV=production means the
// service is misconfigured. Deliberately not folded into isProduction().
export function hostingProblems(env = process.env) {
  if (isProduction(env)) return [];
  const host = env.RENDER === 'true' ? 'Render' : env.VERCEL === '1' ? 'Vercel' : null;
  return host ? [`NODE_ENV must be "production" on ${host}; without it the production safety checks are skipped`] : [];
}

// Things worth saying at boot that are not reason to stop. A webhook allow-list
// that is set but holds no valid entry allows no host at all (it fails closed on
// purpose), which is easy to cause with a typo and otherwise looks like a broken
// webhook with no explanation.
export function configWarnings(env = process.env) {
  const warnings = [];
  const hosts = parseAllowedHosts(env.WEBHOOK_ALLOWED_HOSTS);
  if (hosts && hosts.length === 0) {
    warnings.push('WEBHOOK_ALLOWED_HOSTS is set but has no valid entry, so the outgoing webhook is blocked for every host. Use host names like hook.make.com or *.make.com.');
  }
  return warnings;
}

export function assertProductionConfig(env = process.env, exit = process.exit, warn = console.warn) {
  for (const w of configWarnings(env)) warn(`[config] Warning: ${w}`);
  const problems = [...hostingProblems(env), ...productionConfigProblems(env)];
  if (problems.length === 0) return;
  console.error('[config] Refusing to start with an unsafe or incomplete configuration:');
  for (const p of problems) console.error(`[config]  - ${p}`);
  exit(1);
}
