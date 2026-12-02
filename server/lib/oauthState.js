import crypto from 'node:crypto';

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const OAUTH_BROWSER_COOKIE = 'devos_oauth_browser';
const digest = value => crypto.createHash('sha256').update(value).digest('base64url');

export function oauthBrowserNonce(req, res, origin) {
  const saved = req.cookies?.[OAUTH_BROWSER_COOKIE];
  const nonce = typeof saved === 'string' && /^[A-Za-z0-9_-]{43}$/.test(saved) ? saved : crypto.randomBytes(32).toString('base64url');
  res.cookie(OAUTH_BROWSER_COOKIE, nonce, {
    httpOnly: true, secure: origin.startsWith('https://'), sameSite: 'lax',
    path: '/api/auth/google', maxAge: OAUTH_STATE_TTL_MS,
  });
  return nonce;
}

export function createOAuthState({ secret, consumeNonce, now = Date.now }) {
  function sign(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${crypto.createHmac('sha256', secret()).update(body).digest('base64url')}`;
  }
  function verify(state) {
    if (typeof state !== 'string' || state.length > 4096) return null;
    const parts = state.split('.');
    if (parts.length !== 2 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
    const [body, sig] = parts;
    const expected = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
      if (!Number.isFinite(payload.t) || payload.t > now() || now() - payload.t >= OAUTH_STATE_TTL_MS) return null;
      if (!['signin', 'connect'].includes(payload.mode) || !/^[A-Za-z0-9_-]{43}$/.test(payload.nonce) || !/^[A-Za-z0-9_-]{43}$/.test(payload.browser)) return null;
      if (payload.mode === 'connect' && (!Number.isSafeInteger(payload.uid) || payload.uid <= 0)) return null;
      return payload;
    } catch { return null; }
  }
  return {
    issue: (payload, browserNonce) => sign({ ...payload, t: now(), nonce: crypto.randomBytes(32).toString('base64url'), browser: digest(browserNonce) }),
    verify,
    forward: state => sign({ ...state, forwarded: true }), // keep original expiry and nonce
    async consume(stateString, browserNonce) {
      const state = verify(stateString);
      if (!state || typeof browserNonce !== 'string' || !browserNonce || digest(browserNonce) !== state.browser) return null;
      return await consumeNonce(state.nonce, new Date(state.t + OAUTH_STATE_TTL_MS)) ? state : null;
    },
  };
}
