import { logger } from '../lib/secureLogger.js';
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { assessFluency } from '../lib/fluency.js';

const router = Router();

// Read-only endpoint. Never accepts instructions to run tools.
router.post('/api/fluency/assess', requireAuth, (req, res) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'A task object is required' });
    }
    return res.json(assessFluency(body));
  } catch (error) {
    if (error instanceof RangeError) return res.status(400).json({ error: error.message });
    logger.error('routes/fluency:17', '[fluency] assessment failed:', error);
    return res.status(500).json({ error: 'Could not assess the task' });
  }
});

export default router;
