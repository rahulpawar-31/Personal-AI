import crypto from 'node:crypto';
const sensitive = /authorization|cookie|token|secret|password|credential|api.?key|headers|body|prompt|message|config|request$|response$|url|params|inputs|outputs|data/i;
const safeCodes = /^(?:E[A-Z_]{2,30}|[0-9]{5}|invalid_grant|model_not_found|tool_use_failed|MISSING_API_KEY|GOOGLE_AUTH_REQUIRED)$/;
export function sanitizeDiagnostic(value, key = '', seen = new WeakSet(), depth = 0) {
  if (sensitive.test(key)) return '[REDACTED]';
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (key === 'code' && safeCodes.test(value)) return value;
    if (key === 'name' && ['Error','TypeError','SyntaxError','LoginError'].includes(value)) return value;
    if (key === 'requestId' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)) return value;
    if (key === 'provider' && ['gemini','groq','google','github','slack','notion','todoist','trello'].includes(value)) return value;
    return '[REDACTED]';
  }
  if (typeof value !== 'object' || depth >= 6) return '[REDACTED]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (value instanceof Error) {
    const fields = Object.getOwnPropertyDescriptors(value);
    const result = { name: 'Error' };
    for (const k of ['name','code','status','statusCode','requestId']) {
      if (fields[k]) result[k] = 'value' in fields[k] ? sanitizeDiagnostic(fields[k].value, k, seen, depth + 1) : '[REDACTED]';
    }
    return result;
  }
  if (Array.isArray(value)) return value.slice(0, 30).map(v => sanitizeDiagnostic(v, '', seen, depth + 1));
  const result = {};
  for (const [k, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value)).slice(0, 30)) {
    // Unknown object keys can themselves contain private data. Only structured
    // diagnostic keys are emitted; credentials/payload fields are never traversed.
    if (!['code','status','statusCode','requestId','provider','name','count','userId','durationMs','attempt','error','details'].includes(k)) continue;
    result[k] = 'value' in descriptor ? sanitizeDiagnostic(descriptor.value, k, seen, depth + 1) : '[REDACTED]';
  }
  return result;
}
function write(level, event, details) {
  console[level](JSON.stringify({ level, event, diagnosticId: crypto.randomUUID(), details: details.map(d => sanitizeDiagnostic(d)) }));
}
export const logger = {
  error: (event, ...details) => write('error', event, details),
  warn: (event, ...details) => write('warn', event, details),
  info: (event, ...details) => write('log', event, details),
};
