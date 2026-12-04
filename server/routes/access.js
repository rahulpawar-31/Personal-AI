import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import accessService, { AccessInputError, InvalidInvite } from '../services/access.js';
import { requireAdmin as defaultRequireAdmin } from '../middleware/auth.js';
import { authLimiter, credLimiter } from '../middleware/rateLimiter.js';
import * as users from '../services/users.js';
import { logger } from '../lib/secureLogger.js';

export const createAccessRequestLimiter = () =>
  rateLimit({ windowMs: 3600000, max: 5, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many access requests. Try again later.' } });
const requestLimiter = createAccessRequestLimiter();
export function createAccessRouter({
  service = accessService,
  requireAdmin = defaultRequireAdmin,
  limiter = requestLimiter,
  finish = async (res, user) => {
    await users.setRefreshCookie(res, user);
    return users.signToken(user);
  },
} = {}) {
  const router = Router();
  function fail(res, error) {
    if (error instanceof InvalidInvite) return res.status(410).json({ error: error.message });
    if (error instanceof AccessInputError) return res.status(400).json({ error: error.message });
    if (error?.code === '23505') return res.status(409).json({ error: 'This username or email already has an account. Choose another username or sign in.' });
    logger.error('access.request.failed', error);
    return res.status(503).json({ error: 'Access is temporarily unavailable. Please try again.' });
  }
  router.get('/api/auth/config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ publicSignup: users.isSignupAllowed('', process.env.OWNER_USERNAME) });
  });
  router.post('/api/auth/access-requests', limiter, async (req, res) => {
    try {
      await service.request(req.body);
      res.status(202).json({ ok: true });
    } catch (error) {
      fail(res, error);
    }
  });
  router.post('/api/auth/invites/inspect', authLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await service.inspect(req.body?.token));
    } catch (error) {
      fail(res, error);
    }
  });
  router.post('/api/auth/invites/redeem', authLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    let created;
    try {
      created = await service.redeem(req.body);
    } catch (error) {
      return fail(res, error);
    }
    try {
      const token = await finish(res, created.user);
      res.json({
        token,
        user: { id: created.user.id, username: created.user.username, email: created.user.email, role: created.user.role ?? null },
        goal: created.goal,
      });
    } catch (error) {
      users.clearRefreshCookie(res);
      logger.error('access.session.failed', error);
      res
        .status(503)
        .json({ code: 'ACCOUNT_CREATED_SIGN_IN_REQUIRED', error: 'Your account was created. Sign in with your username and password to continue.' });
    }
  });
  router.get('/api/admin/access', requireAdmin, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await service.list());
    } catch (error) {
      fail(res, error);
    }
  });
  router.post('/api/admin/invites', requireAdmin, credLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.status(201).json(await service.invite(req.body, req.user.userId));
    } catch (error) {
      fail(res, error);
    }
  });
  const validId = (id) => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
  router.post('/api/admin/invites/:id/revoke', requireAdmin, credLimiter, async (req, res) => {
    if (!validId(req.params.id)) return res.status(400).json({ error: 'Invalid invitation' });
    try {
      await service.revoke(req.params.id);
      res.json({ ok: true });
    } catch (error) {
      fail(res, error);
    }
  });
  router.post('/api/admin/access-requests/:id/dismiss', requireAdmin, credLimiter, async (req, res) => {
    if (!validId(req.params.id)) return res.status(400).json({ error: 'Invalid request' });
    try {
      await service.dismiss(req.params.id);
      res.json({ ok: true });
    } catch (error) {
      fail(res, error);
    }
  });
  return router;
}
export default createAccessRouter();
