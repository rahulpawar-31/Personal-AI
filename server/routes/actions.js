import { Router } from 'express';
import { requireAuth as defaultRequireAuth } from '../middleware/auth.js';
import { limitSendApprovals } from '../middleware/rateLimiter.js';
import { getUserCreds as defaultGetUserCreds } from '../lib/creds.js';
import { executeAction as defaultExecuteAction } from '../lib/actions.js';
import { validateApprovalParams, ApprovalValidationError } from '../lib/approvalParams.js';
import { logger } from '../lib/secureLogger.js';
import { stoppedResult } from '../lib/notStarted.js';
import { dbListPendingActions, dbGetPendingAction, dbTransitionPendingAction, dbRecoverPendingActions } from '../services/db.js';
import { ABANDONED_EXECUTION_MS, ACTION_EXECUTION_TIMEOUT_MS, UNKNOWN_ACTION_RESULT, executionTimeout } from '../lib/executionRecovery.js';
import defaultMemory from '../services/memory.js';

// Dependencies are server-owned closures, never taken from HTTP input. Tests use
// the actual router and store with synthetic integrations and authenticated users.
export function createActionsRouter({
  requireAuth = defaultRequireAuth,
  listActions = dbListPendingActions,
  getAction = dbGetPendingAction,
  transition = dbTransitionPendingAction,
  getUserCreds = defaultGetUserCreds,
  executeAction = defaultExecuteAction,
  memory = defaultMemory,
  recover = dbRecoverPendingActions,
  now = Date.now,
  executionTimeoutMs = ACTION_EXECUTION_TIMEOUT_MS,
} = {}) {
  const router = Router();
  const recoverFor = (uid) => recover(uid, new Date(now() - ABANDONED_EXECUTION_MS).toISOString());
  router.get('/api/actions/pending', requireAuth, async (req, res) => {
    try {
      await recoverFor(req.user.userId);
      res.json(await listActions(req.user.userId, ['pending', 'processing', 'unknown']));
    } catch (error) {
      logger.error('actions.list.failed', error);
      res.status(503).json({ error: 'Pending actions temporarily unavailable' });
    }
  });
  router.get('/api/actions/:id', requireAuth, async (req, res) => {
    try {
      await recoverFor(req.user.userId);
      const action = await getAction(req.user.userId, req.params.id);
      if (!action) return res.status(404).json({ error: 'Pending action not found' });
      res.json(action);
    } catch (error) {
      logger.error('actions.status.failed', error);
      res.status(503).json({ error: 'Action status temporarily unavailable' });
    }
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
      const claimed = await transition(uid, id, 'pending', 'processing', null, finalParams);
      if (!claimed) return await notActionable(uid, id, res);
      let creds;
      try {
        creds = await getUserCreds(uid);
      } catch (error) {
        logger.error('actions.credentials.failed', error);
        const result = { error: 'The action did not start. Check the integration before making a new request.' };
        await transition(uid, id, 'processing', 'error', result);
        return res.json(result);
      }
      // A slow credentials lookup may have outlived recovery. Never start an
      // external write after this attempt has lost its processing state.
      if ((await getAction(uid, id))?.status !== 'processing') return await notActionable(uid, id, res);
      const execution = Promise.resolve().then(() => executeAction(claimed.actionType, finalParams, claimed.sourceMessage ?? '', creds, uid));
      let result;
      try {
        result = await executionTimeout(execution, executionTimeoutMs);
      } catch (error) {
        if (error.notStarted) result = stoppedResult(error.message);
        else {
          logger.error('actions.execute.unknown', error);
          await transition(uid, id, 'processing', 'unknown', UNKNOWN_ACTION_RESULT);
          if (error.code === 'EXECUTION_TIMEOUT') {
            // The provider may finish after the HTTP timeout. A definite late
            // receipt can resolve unknown; it never starts another write.
            execution
              .then(async (receipt) => {
                if (receipt?.error) return;
                const finalized = await transition(uid, id, 'unknown', 'approved', receipt);
                if (!finalized) {
                  // Keep later provider evidence even if the user already recorded
                  // an outcome while the original request was still in flight.
                  const checked = await getAction(uid, id);
                  if (checked?.result?.reconciled)
                    await transition(uid, id, checked.status, 'approved', {
                      ...checked.result,
                      lateReceipt: receipt,
                      actualCompleted: true,
                    });
                }
              })
              .catch((error) => logger.warn('actions.late_receipt.failed', error));
          }
          return res.status(202).json({ ...UNKNOWN_ACTION_RESULT, actionId: claimed.id });
        }
      }
      const failed = Boolean(result?.error);
      // Nothing was changed, so the outcome is known: keep the reason.
      const stoppedEarly = failed && result.notStarted === true;
      const unknown = failed && !stoppedEarly;
      const finalResult = unknown ? { ...UNKNOWN_ACTION_RESULT } : result;
      const status = unknown ? 'unknown' : stoppedEarly ? 'error' : 'approved';
      try {
        const finalized = await transition(uid, id, 'processing', status, finalResult);
        if (!finalized) throw new Error('Action finalization lost its processing state');
      } catch (error) {
        logger.error('actions.finalize.failed', error);
        // The external response is still useful evidence if persistence failed.
        // A second best-effort write preserves it as unknown for reconciliation.
        try {
          await transition(uid, id, 'processing', 'unknown', { ...UNKNOWN_ACTION_RESULT, receipt: result });
        } catch (persistError) {
          logger.error('actions.finalize.recovery_failed', persistError);
        }
        return res.status(202).json({ ...UNKNOWN_ACTION_RESULT, actionId: claimed.id, receipt: result });
      }
      // Audit errors must not make a completed external action look retryable.
      try {
        await memory.recordApprovedDraft(uid, JSON.stringify(claimed.params), JSON.stringify(finalParams), claimed.actionType);
        await memory.logActivity(uid, claimed.actionType, finalParams, failed ? 'error' : 'success', failed ? result.error : null);
      } catch (error) {
        logger.warn('actions.audit.failed', error);
      }
      res.status(unknown ? 202 : 200).json(finalResult);
    } catch (error) {
      if (error instanceof ApprovalValidationError) return res.status(400).json({ error: error.message });
      logger.error('actions.approve.failed', error);
      res.status(503).json({ error: 'Action approval temporarily unavailable' });
    }
  });
  // Reconciliation records what the user checked at the provider. It never
  // retries an intent or moves an unknown action back into the approval queue.
  router.post('/api/actions/:id/reconcile', requireAuth, async (req, res) => {
    const body = req.body ?? {};
    if (!['completed', 'not_completed'].includes(body.outcome) || Object.keys(body).some((key) => key !== 'outcome')) {
      return res.status(400).json({ error: 'Choose completed or not_completed after checking the connected service.' });
    }
    try {
      await recoverFor(req.user.userId);
      const result = { reconciled: true, reportedByUser: true, completed: body.outcome === 'completed' };
      const row = await transition(req.user.userId, req.params.id, 'unknown', result.completed ? 'approved' : 'error', result);
      if (!row) return await notActionable(req.user.userId, req.params.id, res);
      res.json(result);
    } catch (error) {
      logger.error('actions.reconcile.failed', error);
      res.status(503).json({ error: 'Could not record the checked outcome' });
    }
  });
  router.post('/api/actions/:id/reject', requireAuth, async (req, res) => {
    const uid = req.user.userId;
    try {
      const rejected = await transition(uid, req.params.id, 'pending', 'rejected');
      if (!rejected) return await notActionable(uid, req.params.id, res);
      await memory.logActivity(uid, rejected.actionType, rejected.params, 'rejected');
      res.json({ rejected: true });
    } catch (error) {
      logger.error('actions.reject.failed', error);
      res.status(503).json({ error: 'Action rejection temporarily unavailable' });
    }
  });
  return router;
}
export default createActionsRouter();
