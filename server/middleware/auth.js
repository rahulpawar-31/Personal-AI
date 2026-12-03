import * as userService from '../services/users.js';
import { dbIsAdmin } from '../services/db.js';

export function createAuthGuards({ findUser = userService.getUserById, isAdmin = dbIsAdmin } = {}) {
  async function authenticate(req, res) {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) { res.status(401).json({ error: 'Not authenticated' }); return false; }
    let payload;
    try { payload = userService.verifyAccessToken(header.slice(7)); }
    catch { res.status(401).json({ error: 'Invalid or expired token' }); return false; }
    let account;
    try { account = await findUser(payload.userId); }
    catch { res.status(503).json({ error: 'Authentication temporarily unavailable' }); return false; }
    if (!account || account.isActive === false || account.is_active === false || !Number.isSafeInteger(payload.tv) || payload.tv !== userService.tokenVersionOf(account)) {
      res.status(401).json({ error: 'Session ended — please sign in again' }); return false;
    }
    req.user = { userId: account.id, username: account.username, authTime: payload.authTime };
    req.account = account;
    return true;
  }
  return {
    async requireAuth(req, res, next) {
      if (await authenticate(req, res)) return next();
    },
    async requireAdmin(req, res, next) {
      if (!await authenticate(req, res)) return;
      let admin;
      try { admin = await isAdmin(req.user.userId); }
      catch { return res.status(503).json({ error: 'Authorization temporarily unavailable' }); }
      if (!admin) return res.status(403).json({ error: 'Admin access required' });
      return next();
    },
  };
}

export const { requireAuth, requireAdmin } = createAuthGuards();
