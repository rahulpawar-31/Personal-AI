import { logger } from '../lib/secureLogger.js';
import { GOOGLE_CAPABILITIES } from '../lib/googleScopes.js';
import { linkVerifiedIdentity, recentlyAuthenticated } from '../lib/identityLink.js';
import { dbLinkVerifiedGoogleIdentity } from '../services/db.js';
import { refreshSessions } from '../services/refreshSessions.js';
import { Router } from 'express';
import auth from '../services/auth.js';
import * as userService from '../services/users.js';
import * as integrations from '../services/integrations.js';
import tracing from '../services/tracing.js';
import { requireAuth } from '../middleware/auth.js';
import { authLimiter, loginAccountLimiter, logoutLimiter, signupLimiter } from '../middleware/rateLimiter.js';
import { getUserCreds } from '../lib/creds.js';
import github from '../services/github.js';
import { publicOrigin, frontendOrigin, isAllowedOrigin } from '../lib/env.js';
import { trustedGoogleEmail } from '../lib/googleProfile.js';
import { googleReturnPath, googleCallbackForward } from '../lib/googleReturn.js';
import { createOAuthState, oauthBrowserNonce, OAUTH_BROWSER_COOKIE } from '../lib/oauthState.js';
import { dbConsumeOAuthNonce } from '../services/db.js';

const router = Router();

const frontendURL = () => frontendOrigin() ?? process.env.APP_URL ?? 'http://localhost:5173';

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

// The signed state binds an unpredictable browser cookie to one database-backed
// nonce. Only the final browser-origin callback consumes it, after proxy forwarding.
const oauthState = createOAuthState({ secret: userService.getJwtSecret, consumeNonce: dbConsumeOAuthNonce });

router.get('/api/ready', async (req, res) => {
  try {
    const { getPool } = await import('../services/db.js');
    const pool = getPool();
    if (pool) await pool.query('SELECT 1');
    const revision = process.env.DEVOS_REVISION ?? process.env.RENDER_GIT_COMMIT;
    res.json({ ok: true, revision: /^[a-f0-9]{40}$/.test(revision ?? '') ? revision : null });
  } catch {
    res.status(503).json({ ok: false });
  }
});

// ─── Health ───────────────────────────────────────────────────────────────────

router.get('/api/health', requireAuth, async (req, res) => {
  const creds = await getUserCreds(req.user.userId);
  const googleForUser = auth.isConnected(req.user.userId);
  const geminiShared = Boolean(process.env.GEMINI_API_KEY);
  const groqShared = Boolean(process.env.GROQ_API_KEY);
  res.json({
    ok: true,
    google: googleForUser,
    gemini: Boolean(creds.GEMINI_API_KEY) || geminiShared,
    groq: Boolean(creds.GROQ_API_KEY) || groqShared,
    geminiShared,
    groqShared,
    notion: Boolean(creds.NOTION_API_KEY),
    slack: Boolean(creds.SLACK_BOT_TOKEN),
    github: github.isConfigured(creds),
    trello: Boolean(creds.TRELLO_API_KEY),
    todoist: Boolean(creds.TODOIST_API_KEY),
    linkedin: Boolean(creds.LINKEDIN_WEBHOOK_URL),
    tracing: tracing.tracingStatus().enabled,
  });
});

// ─── Google OAuth ─────────────────────────────────────────────────────────────

router.get('/api/auth/google/init', requireAuth, (req, res) => {
  if (!recentlyAuthenticated(req.user.authTime)) return res.status(403).json({ error: 'Sign in again before changing your Google connection' });
  const capability = req.query.capability ?? 'read';
  if (typeof capability !== 'string' || !Object.hasOwn(GOOGLE_CAPABILITIES, capability))
    return res.status(400).json({ error: 'Unknown Google permission request' });
  const fromSettings = req.query.from === 'settings';
  const origin = resolveRequestOrigin(req) ?? frontendURL();
  const callbackOrigin = publicOrigin() ?? origin;
  const state = oauthState.issue(
    {
      mode: 'connect',
      uid: req.user.userId,
      authTime: req.user.authTime,
      tv: req.account.tokenVersion ?? 0,
      previousGoogleId: req.account.googleId ?? null,
      fromSettings,
      origin,
      callbackOrigin,
    },
    oauthBrowserNonce(req, res, origin)
  );
  res.json({ url: auth.getAuthUrl(callbackOrigin, state, capability) });
});

router.get('/api/auth/google/signin', (req, res) => {
  const origin = resolveRequestOrigin(req) ?? frontendURL();
  const callbackOrigin = publicOrigin() ?? origin;
  const state = oauthState.issue({ mode: 'signin', origin, callbackOrigin }, oauthBrowserNonce(req, res, origin));
  res.redirect(auth.getAuthUrl(callbackOrigin, state));
});

router.get('/api/auth/google/callback', async (req, res) => {
  const state = oauthState.verify(req.query.state);

  // Re-validate the origin (defense in depth; the signature above is the
  // real CSRF guard) so a state that somehow verified with an untrusted
  // origin can't be used as an open-redirect target.
  const originAllowed = Boolean(state?.origin && isAllowedOrigin(state.origin));
  const redirectBase = originAllowed ? state.origin : frontendURL();
  // Old in-flight states used the return origin as their registered callback.
  const callbackOrigin = state?.callbackOrigin ?? redirectBase;

  if (!state || !originAllowed || !isAllowedOrigin(callbackOrigin)) {
    logger.warn('routes/auth:95', '[auth/google/callback] invalid or expired OAuth state — possible CSRF attempt or a stale/reused link');
    return res.redirect(`${redirectBase}/?auth_error=google_failed&detail=invalid_state`);
  }

  const forward = googleCallbackForward({
    origin: redirectBase,
    callbackOrigin,
    forwarded: state.forwarded,
    code: req.query.code,
    state: oauthState.forward(state),
  });
  if (forward) {
    const target = new URL(forward);
    if (typeof req.query.error === 'string') target.searchParams.set('error', 'access_denied');
    return res.redirect(target.href);
  }

  try {
    const consumed = await oauthState.consume(req.query.state, req.cookies?.[OAUTH_BROWSER_COOKIE]);
    if (!consumed) return res.redirect(`${redirectBase}/?auth_error=google_failed&detail=invalid_state`);
    if (req.query.error || typeof req.query.code !== 'string' || !req.query.code) {
      return res.redirect(`${redirectBase}/?auth_error=google_failed`);
    }
    const client = auth.createOAuth2Client(callbackOrigin);
    const { tokens } = await client.getToken(req.query.code);

    if (state.mode === 'signin') {
      client.setCredentials(tokens);
      const { google: googleapis } = await import('googleapis');
      const oauth2 = googleapis.oauth2({ version: 'v2', auth: client });
      const profile = await oauth2.userinfo.get();
      const googleId = profile.data.id;
      const name = profile.data.name ?? '';

      let user = await userService.dbFindByGoogleId(googleId);
      if (!user) {
        // From here the email decides which account this Google identity joins
        // (or creates), so it must be one Google has verified. See lib/googleProfile.js.
        const email = trustedGoogleEmail(profile.data);
        if (!email) {
          logger.warn('routes/auth:132', '[auth/google/callback] rejected sign-in: Google did not return a verified email');
          return res.redirect(`${redirectBase}/?auth_error=email_not_verified`);
        }
        const existing = await userService.dbFindByEmail(email);
        if (existing) {
          // An editable or provisioned contact email is not proof of account ownership.
          return res.redirect(`${redirectBase}/?auth_error=signup_disabled`);
        } else {
          const base = (email.split('@')[0] ?? name).replace(/\W/g, '').slice(0, 28) || 'user';
          let username = base;
          const MAX_ATTEMPTS = 20; // bounded so a pathological collision streak can't hang the request forever
          let attempt = 1;
          for (; attempt <= MAX_ATTEMPTS; attempt += 1) {
            if (!userService.isSignupAllowed(username, process.env.OWNER_USERNAME)) {
              username = `${base}_${attempt}`;
              continue;
            }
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

      if (user.isActive === false || user.is_active === false) return res.redirect(`${redirectBase}/?auth_error=google_failed`);
      // Identity-only sign-in never replaces the separate integration grant.
      const jwtUser = { id: user.id, username: user.username, tokenVersion: userService.tokenVersionOf(user) };
      await userService.setRefreshCookie(res, jwtUser);
      return res.redirect(`${redirectBase}/?google_signed_in=true`);
    }

    const userId = typeof state.uid === 'number' ? state.uid : null;
    if (!userId) {
      logger.error('routes/auth:175', '[auth/google/callback] missing uid in OAuth state');
      return res.redirect(`${redirectBase}/?auth_error=google_failed`);
    }
    const account = await userService.getUserById(userId);
    if (!account || account.isActive === false || userService.tokenVersionOf(account) !== state.tv) throw new Error('Session ended');
    client.setCredentials(tokens);
    const { google: googleapis } = await import('googleapis');
    const profile = await googleapis.oauth2({ version: 'v2', auth: client }).userinfo.get();
    await linkVerifiedIdentity(
      { userId, profile: profile.data, authTime: state.authTime, expectedGoogleId: state.previousGoogleId },
      { linkVerifiedGoogleIdentity: dbLinkVerifiedGoogleIdentity }
    );
    await auth.saveTokens(tokens, userId, { replace: account.googleId !== profile.data.id });
    res.redirect(`${redirectBase}${googleReturnPath({ fromSettings: state.fromSettings })}`);
  } catch (err) {
    logger.error('routes/auth:187', '[auth/google/callback] OAuth exchange failed');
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
    const client = await auth.getAuthClient(uid);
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

router.post('/api/auth/signup', authLimiter, signupLimiter, async (req, res) => {
  let created = false;
  try {
    const { username, password, email } = req.body;
    const user = await userService.createUser(username, password, email);
    created = true;
    const token = userService.signToken(user);
    await userService.setRefreshCookie(res, user);
    res.json({ token, user: { id: user.id, username: user.username, email: user.email, role: user.role ?? null } });
  } catch (err) {
    if (created) {
      userService.clearRefreshCookie(res);
      logger.error('routes/auth:signup-session', err);
      return res
        .status(503)
        .json({ code: 'ACCOUNT_CREATED_SIGN_IN_REQUIRED', error: 'Your account was created. Sign in with your username and password to continue.' });
    }
    if (err instanceof userService.SignupError) return res.status(400).json({ error: err.message });
    logger.error('routes/auth:signup', err);
    res.status(503).json({ error: 'Account creation is temporarily unavailable. Please try again.' });
  }
});

router.post('/api/auth/login', authLimiter, loginAccountLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;
    const user = await userService.loginUser(username, password);
    const token = userService.signToken(user);
    await userService.setRefreshCookie(res, user);
    res.json({ token, user: { id: user.id, username: user.username, email: user.email, role: user.role ?? null, isAdmin: user.isAdmin === true } });
  } catch (err) {
    // Only a real credential failure is a 401 (and counts against the account's
    // limit). A server-side failure, such as a database outage, is a 503 with a
    // fixed message, so it neither locks anyone out nor leaks internals.
    const status = userService.loginFailureStatus(err);
    if (status !== 401) logger.error('routes/auth:248', '[auth/login] sign-in failed on the server:', err);
    res.status(status).json({ error: status === 401 ? err.message : 'Sign-in is temporarily unavailable. Please try again in a moment.' });
  }
});

// Silent refresh — frontend calls this when the access token expires.
// The httpOnly refresh cookie is sent automatically by the browser.
router.post('/api/auth/refresh', authLimiter, async (req, res) => {
  const rt = req.cookies?.refresh_token;
  try {
    const session = await refreshSessions.find(rt);
    if (!session) {
      userService.clearRefreshCookie(res);
      return res.status(401).json({ error: 'Session ended — please sign in again' });
    }
    const account = await userService.getUserById(session.userId);
    if (!account || account.isActive === false || userService.tokenVersionOf(account) !== session.version) {
      userService.clearRefreshCookie(res);
      return res.status(401).json({ error: 'Session ended — please sign in again' });
    }
    const rotated = await refreshSessions.rotate(rt);
    if (rotated.status === 'concurrent') return res.status(409).json({ error: 'Session refresh in progress — retry shortly' });
    if (rotated.status !== 'ok') {
      if (rotated.status === 'reused') await userService.endSessions(account.id);
      userService.clearRefreshCookie(res);
      return res.status(401).json({ error: 'Session ended — please sign in again' });
    }
    const user = {
      id: account.id,
      username: account.username,
      tokenVersion: userService.tokenVersionOf(account),
      authTime: Math.floor((new Date(session.expiresAt).getTime() - 30 * 24 * 60 * 60 * 1000) / 1000),
    };
    await userService.setRefreshCookie(res, user, rotated);
    res.json({ token: userService.signToken(user) });
  } catch {
    res.status(503).json({ error: 'Session refresh temporarily unavailable' });
  }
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
      logger.error('routes/auth:295', '[auth/logout] could not end sessions:', err);
    }
  }
  res.json({ ok: true, revoked });
});

router.get('/api/users/me', requireAuth, async (req, res) => {
  try {
    const { dbIsAdmin } = await import('../services/db.js');
    const isAdmin = await dbIsAdmin(req.user.userId);
    const user = req.account;
    res.json({ id: user.id, username: user.username, email: user.email, isAdmin, role: user.role ?? null });
  } catch {
    res.status(503).json({ error: 'Account temporarily unavailable' });
  }
});

export default router;
