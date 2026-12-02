// client/src/api.js
// Thin fetch wrapper that attaches the auth token to every request, and the
// session module: getToken/setToken/clearSession are the only code that
// owns the in-memory access token. Durable sessions use the HttpOnly cookie.
const TOKEN_KEY      = 'devos_token';
const ONBOARDING_KEY = 'devos_onboarding'; // cleared alongside the token — see clearSession()
let accessToken = null;
let sessionVersion = 0;
let refreshPromise = null;

function removeLegacyToken() {
  try { globalThis.localStorage?.removeItem(TOKEN_KEY); } catch { /* storage may be disabled */ }
}
removeLegacyToken();

export function getToken() {
  removeLegacyToken();
  return accessToken;
}

export function setToken(token) {
  accessToken = token;
  sessionVersion += 1;
  refreshPromise = null;
  removeLegacyToken();
}

// Token-only clear — for call sites that must not touch the onboarding flag
// (e.g. a 401 mid-onboarding, or account deletion). Does not navigate or
// reset React state; callers keep doing that themselves.
export function clearToken() {
  accessToken = null;
  sessionVersion += 1;
  refreshPromise = null;
  removeLegacyToken();
}

// Removes every cached copy of account data (emails, GitHub, chat history and
// the like) — all `devos_*` keys except the token and onboarding flag, which
// have their own clearers. Without this, the next person on a shared browser
// finds the previous user's email bodies still in localStorage.
export function clearCachedData() {
  const stale = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith('devos_') && key !== TOKEN_KEY && key !== ONBOARDING_KEY) stale.push(key);
  }
  stale.forEach(key => localStorage.removeItem(key));
}

// Clears the token, the onboarding flag and all cached account data together —
// done in lockstep at logout and at a 401 on the startup auth check.
export function clearSession() {
  clearToken();
  localStorage.removeItem(ONBOARDING_KEY);
  clearCachedData();
}

// The access token is short-lived (15m) — the server keeps a long-lived
// refresh token in an httpOnly cookie and exposes POST /api/auth/refresh to
// silently mint a new access token from it. Share one in-flight refresh
// across concurrent 401s so we don't hit the endpoint once per request.
function refreshAccessToken() {
  if (!refreshPromise) {
    const version = sessionVersion;
    const pending = fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' })
      .then(async r => {
        if (!r.ok) {
          const error = new Error('Could not refresh your session. Try again.');
          // Only an explicit rejection means the saved session is invalid. Server
          // outages and rate limits must reach callers as temporary failures.
          if (r.status === 401) error.code = 'SESSION_EXPIRED';
          throw error;
        }
        const data = await r.json();
        if (typeof data?.token !== 'string' || !data.token) throw new Error('Could not refresh your session. Try again.');
        if (version !== sessionVersion) {
          const error = new Error('Session changed while refreshing.');
          error.code = 'SESSION_CHANGED';
          throw error;
        }
        accessToken = data.token;
        removeLegacyToken();
        return data.token;
      })
      .finally(() => { if (refreshPromise === pending) refreshPromise = null; });
    refreshPromise = pending;
  }
  return refreshPromise;
}

export async function apiFetch(url, opts = {}) {
  const token   = getToken();
  const headers = { 'Content-Type': 'application/json', ...opts.headers };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(url, { ...opts, headers });

  // Access token expired mid-session — refresh once and retry transparently.
  if (res.status === 401 && token) {
    try {
      const newToken = await refreshAccessToken();
      return fetch(url, { ...opts, headers: { ...headers, Authorization: `Bearer ${newToken}` } });
    } catch (error) {
      if (error.code !== 'SESSION_EXPIRED') throw error;
      // The refresh endpoint explicitly rejected the session: surface the 401.
    }
  }

  return res;
}

// Reloads and new tabs have no access token. Recover only through the HttpOnly
// cookie; a removed legacy localStorage token is never trusted as a fallback.
export async function fetchSession() {
  if (!getToken()) {
    try { await refreshAccessToken(); }
    catch (error) {
      if (error.code === 'SESSION_EXPIRED') return new Response(null, { status: 401 });
      throw error;
    }
  }
  return apiFetch('/api/users/me');
}
