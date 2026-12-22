import { stableJson } from './chatRequest.js';
import { agentActionMode } from './agentAction.js';

const READ_ONLY = new Set(['get_tasks', 'get_calendar', 'scan_conflicts', 'get_emails', 'get_emails_range',
  'get_prs', 'get_issues', 'get_trello', 'get_notes', 'get_digest', 'general_chat']);

// Scope is one logical request, not a user/session. Coalesce identical intent
// inputs even when a model invents another tool-call ID. Later human requests
// get a fresh scope and can intentionally perform the same work again.
export function createIntentExecution() {
  const operations = new Map();
  const outcomes = () => [...operations.values()].map(op => ({ intent: op.intent, status: op.status }));
  return {
    get hasEffects() { return [...operations.values()].some(op => op.effect); },
    outcomes,
    async run(intent, params, execute, signal) {
      signal?.throwIfAborted();
      agentActionMode(intent); // unknown intents fail closed before execution
      const input = { ...(params ?? {}) };
      delete input.note; // no-argument LangChain schema's inert field
      const key = stableJson({ intent, params: input });
      const previous = operations.get(key);
      if (previous) return previous.promise;
      const operation = { intent, effect: !READ_ONLY.has(intent), status: 'processing' };
      // Install the record before any asynchronous work so concurrent calls share it.
      operations.set(key, operation);
      operation.promise = Promise.resolve().then(() => { signal?.throwIfAborted(); return execute(); }).then(result => {
        operation.result = result;
        operation.status = result?.pending ? 'pending' : result?.error ? 'unknown' : 'completed';
        return result;
      }, error => { operation.status = 'unknown'; throw error; });
      return operation.promise;
    },
    interruptedReply() {
      const effects = [...operations.values()].filter(op => op.effect);
      const lines = effects.map(op => op.status === 'pending'
        ? `${op.intent}: Pending Action #${op.result.pendingId} is waiting for your approval; it has not run.`
        : op.status === 'completed'
          ? `${op.intent}: completed.`
          : `${op.intent}: outcome uncertain or still processing; check Pending Actions and the connected service.`);
      return {
        reply: `The AI reply was interrupted after work began. I did not repeat the work. ${lines.join(' ')}`,
        toolsUsed: effects.map(op => op.intent),
        outcomes: outcomes(),
      };
    },
  };
}
