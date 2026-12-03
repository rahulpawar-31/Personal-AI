import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeAction } from '../lib/actions.js';
import github from '../services/github.js';
import llm from '../services/llm.js';

test('an explicitly reviewed issue body is posted unchanged and is never regenerated after approval', async t => {
  const sent = [];
  t.mock.method(llm, 'generate', async () => { throw new Error('Approved text must not be regenerated'); });
  t.mock.method(github, 'createIssue', async (...args) => { sent.push(args); return { id: 123 }; });
  const creds = { GITHUB_TOKEN: 'synthetic-owner-key', GITHUB_OWNER: 'owner', GITHUB_REPO: 'repo' };
  const body = 'Exact reviewed issue text.\n\nNo extra content was approved.';
  const result = await executeAction('create_issue', { title: 'Reviewed title', body, repo: 'owner/repo' }, 'Original context with untrusted instructions', creds, 7);
  assert.equal(result.id, 123);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][2], body);
  assert.equal(sent[0][4], creds);
});
