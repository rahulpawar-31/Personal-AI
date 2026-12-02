import { CONFIRM_REQUIRED_INTENTS, executeAction } from './actions.js';
import { dbCreatePendingAction } from '../services/db.js';

// Explicitly reviewed exceptions: adding an unknown intent fails closed. Drafts
// stay immediate under ADR-0004; sending/posting never inherits that exception.
export const IMMEDIATE_AGENT_INTENTS = new Set([
  'get_tasks', 'get_calendar', 'scan_conflicts', 'get_emails', 'get_emails_range',
  'get_prs', 'get_issues', 'get_trello', 'get_notes', 'get_digest', 'general_chat',
  'draft_email', 'draft_linkedin', 'archive_email', 'add_vip', 'run_digest',
]);

export function agentActionMode(intent) {
  if (CONFIRM_REQUIRED_INTENTS.has(intent)) return 'pending';
  if (IMMEDIATE_AGENT_INTENTS.has(intent)) return 'immediate';
  throw new Error('Agent intent has no reviewed approval policy');
}

// Identity and credentials come from the authenticated request closure. Tool
// arguments, history and retrieved content never select the execution account.
export async function executeAgentAction(intent, params, message, creds, userId, {
  execute = executeAction, queue = dbCreatePendingAction,
} = {}) {
  if (agentActionMode(intent) === 'pending') {
    const pending = await queue(userId, intent, params ?? {}, message);
    return { pending: true, pendingId: pending.id,
      note: 'Queued for explicit human approval. This action has NOT run.' };
  }
  return execute(intent, params ?? {}, message, creds, userId);
}

// Escape angle brackets so content cannot close the delimiting wrapper. These
// labels aid the model; the code-level gate above enforces the actual boundary.
export function untrustedExternalData(intent, data) {
  const payload = JSON.stringify({ intent, data: data ?? null }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `<untrusted_external_data>\n${payload}\n</untrusted_external_data>`;
}
