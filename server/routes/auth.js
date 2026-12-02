import { Router } from 'express';
import crypto      from 'crypto';
import auth        from '../services/auth.js';
import * as userService from '../services/users.js';
import * as integrations from '../services/integrations.js';
import tracing     from '../services/tracing.js';
import { requireAuth } from '../middleware/auth.js';
import { authLimiter, loginAccountLimiter, logoutLimiter } from '../middleware/rateLimiter.js';
import { getUserCreds } from '../lib/creds.js';
import github from '../services/github.js';
import { publicOrigin, frontendOrigin, isAllowedOrigin } from '../lib/env.js';
import { trustedGoogleEmail } from '../lib/googleProfile.js';
import { googleReturnPath, googleCallbackForward } from '../lib/googleReturn.js';

const router = Router();

const frontendURL = () => frontendOrigin() ?? (process.env.APP_URL ?? 'http://localhost:5173');

// The browser page that starts the OAuth flow may be on a different origin
// than this server (e.g. Vercel proxying /api/* here). So the client tells us
// its current origin, we validate it against the trusted allow-list, and if
// valid we return to that origin. Google's registered callback stays at the API;
// its validated response is forwarded through the frontend before setting cookies.
function resolveRequestOrigin(req) {
  const requested = req.query.origin;
  if (requested && isAllowedOrigin(requested)) return requested.replace(/\/+$/, '');
  return null;
}

// OAuth CSRF protection without a cookie: the `state` param itself carries a
// short-lived, HMAC-signed payload (mode/uid/fromSettings/origin/issued-at).
// A cookie-based nonce has to survive an entire browser round-trip through
// Google's redirect chain untouched — path/domain/SameSite/Secure/proxy
// timing all have to line up. Signing the state has no such dependency:
// whatever Google echoes back in `state` is exactly what we signed.
const STATE_TTL_MS = 10 * 60 * 1000;

function signState(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, t: Date.now() })).toString('base64url');
  const sig  = crypto.createHmac('sha256', userService.getJwtSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyState(stateStr) {
  const [body, sig] = String(stateStr ?? '').split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', userService.getJwtSecret()).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (typeof payload.t !== 'number' || Date.now() - payload.t > STATE_TTL_MS) return null;
    return payload;
  } catch {
    return null;
  }
}

// ─── Health ───────────────────────────────────────────────────────────────────

router.get('/api/health', requireAuth, async (req, res) => {
  const creds = await getUserCreds(req.user.userId);
  const googleForUser = auth.isConnected(req.user.userId);
  const geminiShared  = Boolean(process.env.GEMINI_API_KEY);
  const groqShared    = Boolean(process.env.GROQ_API_KEY);
  res.json({
    ok:           true,
    google:       googleForUser,
    gemini:       Boolean(creds.GEMINI_API_KEY) || geminiShared,
    groq:         Boolean(creds.GROQ_API_KEY)   || groqShared,
    geminiShared,
    groqShared,
    notion:       Boolean(creds.NOTION_API_KEY),
    slack:        Boolean(creds.SLACK_BOT_TOKEN),
    github:       github.isConfigured(creds),
    trello:       Boolean(creds.TRELLO_API_KEY),
    todoist:      Boolean(creds.TODOIST_API_KEY),
    linkedin:     Boolean(creds.LINKEDIN_WEBHOOK_URL),
    tracing:      tracing.tracingStatus().enabled,
  });
});

// ─── Google OAuth ─────────────────────────────────────────────────────────────

router.get('/api/auth/google/init', requireAuth, (req, res) => {
  const fromSettings = req.query.from === 'settings';
  const origin = resolveRequestOrigin(req) ?? frontendURL();
  const callbackOrigin = publicOrigin() ?? origin;
  const state  = signState({ mode: 'connect', uid: req.user.userId, fromSettings, origin, callbackOrigin });
  res.json({ url: auth.getAuthUrl(callbackOrigin, state) });
});

router.get('/api/auth/google/signin', (req, res) => {
  const origin = resolveRequestOrigin(req) ?? frontendURL();
  const callbackOrigin = publicOrigin() ?? origin;
  const state  = signState({ mode: 'signin', origin, callbackOrigin });
  res.redirect(auth.getAuthUrl(callbackOrigin, state));
});

router.get('/api/auth/google/callback', async (req, res) => {
  // CSRF/tamper check + everything we need about the initiating request all
  // come from this one signature verification — no cookie involved.
  const state = verifyState(req.query.state);

  // Re-validate the origin (defense in depth; the signature above is the
  // real CSRF guard) so a state that somehow verified with an untrusted
  // origin can't be used as an open-redirect target.
  const originAllowed = Boolean(state?.origin && isAllowedOrigin(state.origin));
  const redirectBase  = originAllowed ? state.origin : frontendURL();
  // Old in-flight states used the return origin as their registered callback.
  const callbackOrigin = state?.callbackOrigin ?? redirectBase;

  if (!state || !originAllowed || !isAllowedOrigin(callbackOrigin)) {
    console.warn('[auth/google/callback] invalid or expired OAuth state — possible CSRF attempt or a stale/reused link');
    return res.redirect(`${redirectBase}/?auth_error=google_failed&detail=invalid_state`);
  }

  if (req.query.error) return res.redirect(`${redirectBase}/?auth_error=google_failed`);

  const forward = googleCallbackForward({
    origin: redirectBase, callbackOrigin, forwarded: state.forwarded,
    code: req.query.code, state: signState({ ...state, forwarded: true }),
  });
  if (forward) return res.redirect(forward);

  try {
    const client     = auth.createOAuth2Client(callbackOrigin);
    const { tokens } = await client.getToken(req.query.code);

    if (state.mode === 'signin') {
      client.setCredentials(tokens);
      const { google: googleapis } = await import('googleapis');
      const oauth2   = googleapis.oauth2({ version: 'v2', auth: client });
      const profile  = await oauth2.userinfo.get();
      const googleId = profile.data.id;
      const name     = profile.data.name ?? '';

      let user = await userService.dbFindByGoogleId(googleId);
      if (!user) {
        // From here the email decides which account this Google identity joins
        // (or creates), so it must be one Google has verified. See lib/googleProfile.js.
        const email = trustedGoogleEmail(profile.data);
        if (!email) {
          console.warn('[auth/google/callback] rejected sign-in: Google did not return a verified email');
          return res.redirect(`${redirectBase}/?auth_error=email_not_verified`);
        }
        const existing = await userService.dbFindByEmail(email);
        if (existing) {
          await userService.dbLinkGoogleId(existing.id, googleId);
          user = existing;
        } else if (!userService.isSignupAllowed('', process.env.OWNER_USERNAME)) {
          // Same P0 gate as password signup (server/services/users.js
          // createUser) — no existing account matched this Google identity,
          // so this would silently provision a brand-new account. In
          // production (OWNER_USERNAME set) that's not allowed.
          console.warn(`[auth/google/callback] rejected new-account provisioning via Google for unrecognized email (${email}) — signups are invite-only in production`);
          return res.redirect(`${redirectBase}/?auth_error=signup_disabled`);
        } else {
          const base = (email.split('@')[0] ?? name).replace(/\W/g, '').slice(0, 28) || 'user';
          let username = base;
          const MAX_ATTEMPTS = 20; // bounded so a pathological collision streak can't hang the request forever
          let attempt = 1;
          for (; attempt <= MAX_ATTEMPTS; attempt += 1) {
            try {
              // Each retry depends on whether the previous username was taken —
              // inherently sequential, can't be parallelized.
              user = await userService.dbCreateGoogleUser({ username, email, googleId });
              break;
            } catch (e) {
              if (!e.message.includes('already taken') && !e.message.includes('unique')) throw e;
              if (attempt === MAX_ATTEMPTS) throw new Error(`Could not find an available username after ${MAX_ATTEMPTS} attempts`);
              username = `${base}_${attempt}`;
            }
          }
        }
      }

      await auth.saveTokens(tokens, user.id);
      const jwtUser = { id: user.id, username: user.username, tokenVersion: userService.tokenVersionOf(user) };
      const token   = userService.signToken(jwtUser);
      userService.setRefreshCookie(res, jwtUser);
      return res.redirect(`${redirectBase}/#google_token=${token}`);
    }

    const userId = typeof state.uid === 'number' ? state.uid : null;
    if (!userId) {
      console.error('[auth/google/callback] missing uid in OAuth state');
      return res.redirect(`${redirectBase}/?auth_error=google_failed`);
    }
    await auth.saveTokens(tokens, userId);
    res.redirect(`${redirectBase}${googleReturnPath({ fromSettings: state.fromSettings })}`);
  } catch (err) {
    console.error('[auth/google/callback] FULL ERROR:', err);
    // A fixed code, never err.message: the redirect URL is visible in the
    // browser and is rendered as text on the sign-in page, so raw error text
    // would leak internals and let a crafted link show arbitrary wording.
    res.redirect(`${redirectBase}/?auth_error=google_failed&detail=server_error`);
  }
});

router.get('/api/auth/google/email', requireAuth, async (req, res) => {
  const uid = req.user.userId;
  if (!auth.isConnected(uid)) return res.json({ connected: false, email: null });
  try {
    const { google: googleapis } = await import('googleapis');
    const client  = await auth.getAuthClient(uid);
    const gmailApi = googleapis.gmail({ version: 'v1', auth: client });
    const profile = await gmailApi.users.getProfile({ userId: 'me' });
    res.json({ connected: true, email: profile.data.emailAddress });
  } catch {
    res.json({ connected: true, email: null });
  }
});

router.get('/api/auth/status', requireAuth, (req, res) => {
  res.json({ connected: auth.isConnected(req.user.userId) });
});

router.post('/api/auth/google/disconnect', requireAuth, async (req, res) => {
  try {
    await auth.disconnectUser(req.user.userId);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Account auth ─────────────────────────────────────────────────────────────

router.post('/api/auth/signup', authLimiter, async (req, res) => {
  try {
    const { username, password, email } = req.body;
    const user  = await userService.createUser(username, password, email);
    const token = userService.signToken(user);
    userService.setRefreshCookie(res, user);
    res.json({ token, user: { id: user.id, username: user.username, email: user.email, role: user.role ?? null } });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/api/auth/login', authLimiter, loginAccountLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;
    const user  = await userService.loginUser(username, password);
    const token = userService.signToken(user);
    userService.setRefreshCookie(res, user);
    res.json({ token, user: { id: user.id, username: user.username, email: user.email, role: user.role ?? null } });
  } catch (err) {
    // Only a real credential failure is a 401 (and counts against the account's
    // limit). A server-side failure, such as a database outage, is a 503 with a
    // fixed message, so it neither locks anyone out nor leaks internals.
    const status = userService.loginFailureStatus(err);
    if (status !== 401) console.error('[auth/login] sign-in failed on the server:', err.message);
    res.status(status).json({ error: status === 401 ? err.message : 'Sign-in is temporarily unavailable. Please try again in a moment.' });
  }
});

// Silent refresh — frontend calls this when the access token expires.
// The httpOnly refresh cookie is sent automatically by the browser.
router.post('/api/auth/refresh', authLimiter, async (req, res) => {
  const rt = req.cookies?.refresh_token;
  if (!rt) return res.status(401).json({ error: 'No refresh token' });
  let payload;
  try {
    payload = userService.verifyToken(rt);
    if (payload.type !== 'refresh') return res.status(401).json({ error: 'Invalid token type' });
  } catch {
    userService.clearRefreshCookie(res);
    return res.status(401).json({ error: 'Refresh token expired — please log in again' });
  }

  // The cookie outlives the account: a deleted or deactivated user must not
  // be able to mint new access tokens for the rest of its 30 days.
  let account;
  try {
    account = await userService.getUserById(payload.userId);
  } catch (err) {
    // A failed lookup says nothing about the account. Keep the cookie so the
    // user isn't signed out by a database blip; the client retries later.
    console.error('[auth/refresh] account lookup failed:', err.message);
    return res.status(503).json({ error: 'Temporarily unavailable — please try again' });
  }
  if (!account || account.isActive === false) {
    userService.clearRefreshCookie(res);
    return res.status(401).json({ error: 'Refresh token expired — please log in again' });
  }

  // Logout and a password change raise the account's number, which ends the
  // sessions that were signed in before.
  if (!userService.refreshTokenIsCurrent(payload, account)) {
    userService.clearRefreshCookie(res);
    return res.status(401).json({ error: 'Session ended — please log in again' });
  }

  const user  = { id: account.id, username: account.username, tokenVersion: account.tokenVersion };
  const token = userService.signToken(user);
  userService.setRefreshCookie(res, user); // rotate the cookie
  res.json({ token });
});

// Ends the session on the server as well as in the browser. The refresh cookie
// is only sent to /api/auth/refresh, so this finds the user from the access
// token instead. Logging out ends every session of the account.
router.post('/api/auth/logout', logoutLimiter, async (req, res) => {
  userService.clearRefreshCookie(res);
  const header = req.headers.authorization;
  const userId = header?.startsWith('Bearer ') ? userService.identifyForLogout(header.slice(7)) : null;
  let revoked = false;
  if (userId) {
    try {
      revoked = (await userService.endSessions(userId)) !== null;
    } catch (err) {
      console.error('[auth/logout] could not end sessions:', err.message);
    }
  }
  res.json({ ok: true, revoked });
});

router.get('/api/users/me', async (req, res) => {
  const auth_header = req.headers.authorization;
  if (!auth_header?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });
  try {
    const payload = userService.verifyAccessToken(auth_header.slice(7));
    const user    = await userService.getUserById(payload.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const { dbIsAdmin } = await import('../services/db.js');
    const isAdmin = await dbIsAdmin(payload.userId);
    res.json({ id: user.id, username: user.username, email: user.email, isAdmin, role: user.role ?? null });
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
});

export default router;
