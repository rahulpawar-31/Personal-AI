import { logger } from '../lib/secureLogger.js';
import { googleScopes } from '../lib/googleScopes.js';
// server/services/auth.js
// Google OAuth2 — per-user token storage.
// Primary store: Postgres (via user_integrations) — survives container restarts.
// Encrypted integrations persistence in every environment; in-memory cache only.

import { google } from 'googleapis';
import path from 'path';
import { fileURLToPath } from 'url';
import * as integrations from './integrations.js';
import { createGoogleTokenStore } from './stores/googleTokenStore.js';
import { publicOrigin } from '../lib/env.js';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const TOKENS_DIR = path.join(__dirname, '..', 'tokens');
const LEGACY_TOKEN_PATH = path.join(__dirname, '..', 'tokens.json');

const tokenStore = createGoogleTokenStore({
  tokensDir: TOKENS_DIR, legacyFile: LEGACY_TOKEN_PATH,
  persistence: {
    get: id => integrations.getKey(id, 'google', 'GOOGLE_OAUTH_TOKENS'),
    set: (id, value) => integrations.saveKey(id, 'google', 'GOOGLE_OAUTH_TOKENS', value),
    delete: id => integrations.deleteService(id, 'google'),
    listIds: () => integrations.listUserIdsWithService('google'),
  },
});

// baseURLOverride: used when the OAuth flow was initiated from a different
// browser-visible origin than this server's own (e.g. a CDN-fronted deploy
// that proxies /api/* here) — the redirect_uri must match exactly between
// the authorize and token-exchange steps, so the callback re-derives the
// same override from the OAuth `state` param. Callers must validate it
// against lib/env.js's isAllowedOrigin() before passing it in.
export function createOAuth2Client(baseURLOverride) {
  const baseURL = baseURLOverride ?? publicOrigin() ?? 'http://localhost:3001';

  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    `${baseURL}/api/auth/google/callback`
  );
}

export async function getAuthClient(userId) {
  const client = createOAuth2Client();
  const tokens = await tokenStore.get(userId);
  if (tokens) {
    client.setCredentials(tokens);
    const expectedGeneration = tokenStore.generation(userId);
    client.on('tokens', updated => {
      tokenStore.save(userId, updated, { merge: true, expectedGeneration })
        .catch(() => logger.warn('services/auth:52', '[auth] Could not persist refreshed Google credentials'));
    });
  }
  return client;
}

export async function saveTokens(tokens, userId, { replace = false, store = tokenStore } = {}) {
  if (!userId) throw new Error('userId is required to save Google tokens');
  // Incremental consent can omit the refresh token for the same identity.
  // A different (or previously unbound) identity must start with its own grant.
  const previous = replace ? null : await store.get(userId);
  await store.save(userId, { ...previous, ...tokens });
}

export async function restoreAllFromDB() {
  await tokenStore.restore();
}

export function isConnected(userId) {
  return tokenStore.isConnected(userId);
}

export async function disconnectUser(userId) {
  await tokenStore.disconnect(userId);
}

// The Google tokens held for a user (memory first, then encrypted persistence), or
// null. Read before an account is deleted: its database rows go with it.
// Memory and encrypted persistence are read separately so a missing cache
// cannot hide the stored grant during account deletion. `readLocal` is the
// legacy injection name retained for regression tests.
export async function readGoogleTokens(userId, {
  readLocal = () => tokenStore.peek(userId),
  readStored = async () => {
    const raw = await integrations.getKey(String(userId), 'google', 'GOOGLE_OAUTH_TOKENS');
    return raw ? JSON.parse(raw) : null;
  },
} = {}) {
  try {
    const local = readLocal();
    if (local) return local;
  } catch { /* fall through to the database copy */ }
  try {
    return await readStored();
  } catch {
    return null;
  }
}

// Tells Google to cancel the access this app was given, so a removed account
// leaves nothing usable behind. Best effort: Google being slow, or the token
// already cancelled, must not stop the removal, so it never throws. Returns
// true only when Google confirmed.
export async function revokeGoogleTokens(tokens, { client = createOAuth2Client(), timeoutMs = 5000 } = {}) {
  const token = tokens?.refresh_token || tokens?.access_token;
  if (!token) return false;
  let timer;
  try {
    await Promise.race([
      client.revokeToken(token),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), timeoutMs); }),
    ]);
    return true;
  } catch (err) {
    logger.warn('services/auth:114', '[auth] Could not revoke the Google token:', err);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function getConnectedUserIds() {
  return tokenStore.connectedIds();
}

export function getAuthUrl(baseURLOverride, state = '', capability = 'signin') {
  const opts = { access_type: 'offline', scope: googleScopes(capability), prompt: 'consent', include_granted_scopes: true };
  if (state) opts.state = state;
  return createOAuth2Client(baseURLOverride).generateAuthUrl(opts);
}

export default { createOAuth2Client, getAuthClient, saveTokens, isConnected, getAuthUrl, getConnectedUserIds, restoreAllFromDB, disconnectUser, readGoogleTokens, revokeGoogleTokens };
