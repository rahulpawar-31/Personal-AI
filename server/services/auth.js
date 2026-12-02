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

const SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/calendar',
];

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
        .catch(() => console.warn('[auth] Could not persist refreshed Google credentials'));
    });
  }
  return client;
}

export async function saveTokens(tokens, userId) {
  if (!userId) throw new Error('userId is required to save Google tokens');
  await tokenStore.save(userId, tokens);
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
// The local file and the database copy are read separately: a corrupt or
// unreadable file must not hide the database copy, or deleting the account would
// leave Google's grant active. `readLocal` / `readStored` exist for tests.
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
    console.warn('[auth] Could not revoke the Google token:', err.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function getConnectedUserIds() {
  return tokenStore.connectedIds();
}

export function getAuthUrl(baseURLOverride, state = '') {
  const opts = { access_type: 'offline', scope: SCOPES, prompt: 'consent' };
  if (state) opts.state = state;
  return createOAuth2Client(baseURLOverride).generateAuthUrl(opts);
}

export default { createOAuth2Client, getAuthClient, saveTokens, isConnected, getAuthUrl, getConnectedUserIds, restoreAllFromDB, disconnectUser, readGoogleTokens, revokeGoogleTokens };
