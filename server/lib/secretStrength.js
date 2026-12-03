const placeholder = /change.?me|your.?[a-z_ -]*secret|placeholder|example|password|secret.?key|dev.?fallback/i;
export function productionEncryptionProblem(env = process.env) {
  if (env.NODE_ENV !== 'production') return null;
  const value = env.ENCRYPTION_SECRET;
  if (typeof value !== 'string' || value.length < 32 || new Set(value).size < 10 || placeholder.test(value)) {
    return 'ENCRYPTION_SECRET must be a generated secret of at least 32 characters; use openssl rand -hex 32';
  }
  return null;
}
