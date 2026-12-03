import { Router } from 'express';
import { requireAuth as defaultRequireAuth } from '../middleware/auth.js';
import { limitSendApprovals } from '../middleware/rateLimiter.js';
import { getUserCreds as defaultGetUserCreds } from '../lib/creds.js';
import { executeAction as defaultExecuteAction } from '../lib/actions.js';
import { validateApprovalParams, ApprovalValidationError } from '../lib/approvalParams.js';
import { logger } from '../lib/secureLogger.js';
import { dbListPendingActions, dbGetPendingAction, dbTransitionPendingAction } from '../services/db.js';
import defaultMemory from '../services/memory.js';

// Dependencies are server-owned closures, never taken from HTTP input. Tests use
// the actual router and store with synthetic integrations and authenticated users.
export function createActionsRouter({
  requireAuth = defaultRequireAuth, listActions = dbListPendingActions,
  getAction = dbGetPendingAction, transition = dbTransitionPendingAction,
  getUserCreds = defaultGetUserCreds, executeAction = defaultExecuteAction, memory = defaultMemory,
} = {}) {
  const router = Router();
  router.get('/api/actions/pending', requireAuth, async (req, res) => {
    try { res.json(await listActions(req.user.userId, 'pending')); }
    catch (error) { logger.error('actions.list.failed', error); res.status(503).json({ error: 'Pending actions temporarily unavailable' }); }
  });
  async function notActionable(uid, id, res) {
    const existing = await getAction(uid, id);
    if (!existing) return res.status(404).json({ error: 'Pending action not found' });
    return res.status(409).json({ error: 'Action has already been resolved or is processing' });
  }
  router.post('/api/actions/:id/approve', requireAuth, limitSendApprovals(getAction), async (req, res) => {
    const uid = req.user.userId;
    const { id } = req.params;
    try {
      const pending = await getAction(uid, id);
      if (!pending || pending.status !== 'pending') return await notActionable(uid, id, res);
      // Invalid edits leave the row pending, so the user can correct them.
      const finalParams = validateApprovalParams(pending.actionType, pending.params, req.body ?? {});
      // Claim before any credentials lookup or side effect: concurrent approvals
      // have one winner. Pending rows have no mutation endpoint.
      const claimed = await transition(uid, id, 'pending', 'processing');
      if (!claimed) return await notActionable(uid, id, res);
      let result, failed;
      try {
        const creds = await getUserCreds(uid);
        result = await executeAction(claimed.actionType, finalParams, claimed.sourceMessage ?? '', creds, uid);
        failed = Boolean(result?.error);
      } catch (error) {
        logger.error('actions.execute.failed', error);
        result = { error: 'Action could not be completed. Check the integration and try a new request.' };
        failed = true;
      }
      await transition(uid, id, 'processing', failed ? 'error' : 'approved', result);
      // Audit errors must not make a completed external action look retryable.
      try {
        await memory.recordApprovedDraft(uid, JSON.stringify(claimed.params), JSON.stringify(finalParams), claimed.actionType);
        await memory.logActivity(uid, claimed.actionType, finalParams, failed ? 'error' : 'success', failed ? result.error : null);
      } catch (error) { logger.warn('actions.audit.failed', error); }
      res.json(result);
    } catch (error) {
      if (error instanceof ApprovalValidationError) return res.status(400).json({ error: error.message });
      logger.error('actions.approve.failed', error);
      res.status(503).json({ error: 'Action approval temporarily unavailable' });
    }
  });
  router.post('/api/actions/:id/reject', requireAuth, async (req, res) => {
    const uid = req.user.userId;
    try {
      const rejected = await transition(uid, req.params.id, 'pending', 'rejected');
      if (!rejected) return await notActionable(uid, req.params.id, res);
      await memory.logActivity(uid, rejected.actionType, rejected.params, 'rejected');
      res.json({ rejected: true });
    } catch (error) { logger.error('actions.reject.failed', error); res.status(503).json({ error: 'Action rejection temporarily unavailable' }); }
  });
  return router;
}
export default createActionsRouter();
