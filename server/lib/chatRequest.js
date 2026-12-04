import { createHash, randomUUID } from 'node:crypto';
import { encrypt, decrypt } from '../services/encryption.js';

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

export class ChatRequestError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}

// Longer than the server's complete model-attempt budget; expiry changes only
// the explanation. It NEVER releases a claim or retries uncertain effects.
export const CHAT_REQUEST_ACTIVE_MS = 5 * 60_000;

export function createChatRequests(store, { now = Date.now, seal = encrypt, open = decrypt } = {}) {
  return {
    async begin(userId, suppliedId, payload) {
      const requestId = suppliedId ?? randomUUID();
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(requestId)) {
        throw new ChatRequestError('INVALID_REQUEST_ID', 'requestId must contain 16–128 letters, digits, hyphens or underscores.', 400);
      }
      const fingerprint = createHash('sha256').update(stableJson(payload)).digest('hex');
      if (await store.claim(userId, requestId, fingerprint)) return {
        requestId,
        async complete(response) { await store.complete(userId, requestId, seal(JSON.stringify(response))); },
      };
      const existing = await store.get(userId, requestId);
      if (!existing) throw new ChatRequestError('REQUEST_OUTCOME_UNKNOWN', 'Request state is unavailable. Check Pending Actions and the connected service before making another request.');
      if (existing.fingerprint !== fingerprint) throw new ChatRequestError('REQUEST_ID_CONFLICT', 'This request ID belongs to different chat content.');
      if (existing.status === 'completed') {
        try { return { requestId, replay: JSON.parse(open(existing.response)) }; }
        catch { throw new ChatRequestError('REQUEST_OUTCOME_UNKNOWN', 'The saved result cannot be read. Check Pending Actions and the connected service before making another request.'); }
      }
      if (now() - Date.parse(existing.createdAt) < CHAT_REQUEST_ACTIVE_MS) {
        throw new ChatRequestError('REQUEST_IN_PROGRESS', 'This request is still processing. Retry the same request shortly to retrieve its result.');
      }
      throw new ChatRequestError('REQUEST_OUTCOME_UNKNOWN', 'The request was interrupted and its outcome is uncertain. Check Pending Actions and the connected service before making another request.');
    },
  };
}
