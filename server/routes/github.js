import { Router } from 'express';
import github from '../services/github.js';
import llm from '../services/llm.js';
import { requireAuth as defaultRequireAuth } from '../middleware/auth.js';
import { getUserCreds } from '../lib/creds.js';

// A read that fails must answer with an error: an empty list would tell the user
// there is nothing waiting.
const strict = { throwOnError: true };

// The defaults are the real services; tests pass their own.
export function createGitHubRouter({ requireAuth = defaultRequireAuth, getUserCreds: loadCreds = getUserCreds } = {}) {
  const router = Router();

  // Without a token or a repository the service answers [] without asking GitHub,
  // so only the list of repositories itself may be read then.
  const read =
    (what, load, { needsGitHub = true } = {}) =>
    async (req, res) => {
      try {
        const creds = await loadCreds(req.user.userId, strict);
        if (needsGitHub && !github.isConfigured(creds)) throw new Error('GitHub not configured');
        res.json(await load(req.query.repo, creds));
      } catch {
        res.status(503).json({ error: `GitHub ${what} could not be checked. Try again or check its connection in Settings.` });
      }
    };

  router.get(
    '/api/github/repos',
    requireAuth,
    read('repositories', (_repo, creds) => github.getRepos(creds), { needsGitHub: false })
  );

  router.get(
    '/api/prs',
    requireAuth,
    read('pull requests', (repo, creds) => github.getOpenPRs(repo, creds, strict))
  );

  router.get(
    '/api/github/issues',
    requireAuth,
    read('issues', (repo, creds) => github.getIssues(repo, 'open', creds, strict))
  );

  router.post('/api/github/issues', requireAuth, async (req, res) => {
    try {
      const { title, body = '', labels = [], repo } = req.body;
      if (!title?.trim()) return res.status(400).json({ error: 'title is required' });
      const creds = await getUserCreds(req.user.userId);
      res.json(await github.createIssue(title.trim(), repo, body, labels, creds));
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  router.get(
    '/api/github/merged',
    requireAuth,
    read('merged pull requests', (repo, creds) => github.getMergedPRs(undefined, repo, creds, strict))
  );

  router.get(
    '/api/github/changelog',
    requireAuth,
    read('merged pull requests', async (repo, creds) => ({ changelog: await github.generateChangelog(undefined, repo, creds, strict) }))
  );

  router.post('/api/github/draft-body', requireAuth, async (req, res) => {
    try {
      const { title, context = '' } = req.body;
      if (!title?.trim()) return res.status(400).json({ error: 'title required' });
      const creds = await getUserCreds(req.user.userId);
      const apiKeys = { GEMINI_API_KEY: creds.GEMINI_API_KEY, GROQ_API_KEY: creds.GROQ_API_KEY };
      const contextLine = context.trim() ? `Additional context: ${context.trim()} ` : '';
      const body = await llm.generate(
        `Draft a GitHub issue body in markdown for the issue titled: "${title.trim()}". ` +
          `${contextLine}` +
          `Structure it with sections: ## Summary, ## Goals, ## Suggested approach, ## Tests (if applicable). ` +
          `Use bullet points. Be specific. Output only the markdown body, no preamble.`,
        '',
        'content',
        apiKeys
      );
      res.json({ body });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  router.get('/api/github/contributions', requireAuth, async (req, res) => {
    try {
      const creds = await getUserCreds(req.user.userId);
      res.json((await github.getContributions(req.query.repo, creds)) ?? {});
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  router.get(
    '/api/github/branches',
    requireAuth,
    read('branches', (repo, creds) => github.getBranches(repo, creds, strict))
  );

  return router;
}

export default createGitHubRouter();
