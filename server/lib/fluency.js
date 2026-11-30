// AI Fluency 4D foundation: deterministic, read-only guidance.
// The assessment never executes a tool or declares an AI output correct.
import { CONFIRM_REQUIRED_INTENTS } from './actions.js';

export const DIMENSIONS = Object.freeze(['delegation', 'description', 'discernment', 'diligence']);
const NON_MUTATING = new Set(['read', 'summarize', 'research', 'draft', 'review']);
const USER_CHECKS = [
  'Check factual claims against trusted sources',
  'Compare the result against the original requirements',
  'Inspect unexpected details and missing information',
];

export function assessFluency(input) {
  const task = typeof input?.task === 'string' ? input.task.trim() : '';
  if (!task || task.length > 2000) throw new RangeError('task must contain 1–2000 characters');
  const intent = typeof input?.intent === 'string' ? input.intent.trim() : '';
  const type = typeof input?.type === 'string' ? input.type.trim().toLowerCase() : 'other';
  const goal = typeof input?.goal === 'string' ? input.goal.trim() : '';
  const constraints = Array.isArray(input?.constraints)
    ? input.constraints.filter(x => typeof x === 'string').map(x => x.trim()).filter(Boolean).slice(0, 8)
    : [];
  const hasSensitiveData = input?.hasSensitiveData === true;
  const isExternalWrite = input?.externalWrite === true;
  const requiresApproval = isExternalWrite || Boolean(intent && CONFIRM_REQUIRED_INTENTS.has(intent));
  const risk = hasSensitiveData || requiresApproval ? 'high' : NON_MUTATING.has(type) ? 'low' : 'medium';

  const checks = [...USER_CHECKS];
  if (hasSensitiveData) checks.push('Remove credentials, private messages and unnecessary personal information before sharing with an AI provider');
  if (requiresApproval) checks.push('Review exact targets and payload before approving the action in the existing DevOS confirmation flow');

  return {
    framework: '4D',
    execution: 'not_started',
    risk,
    dimensions: {
      delegation: {
        recommendation: requiresApproval ? 'ai_propose_human_approve' : risk === 'low' ? 'ai_assist_human_verify' : 'human_guided_ai',
        reason: requiresApproval
          ? 'This task may modify external state; a human must approve the exact action.'
          : 'AI can assist with preparation, but the user remains responsible for its output.',
      },
      description: {
        task,
        goal: goal || 'Define the intended outcome before starting.',
        constraints,
        successCriteria: [
          'The result fulfills the stated task and goal',
          'The result respects all listed constraints',
          'Evidence and uncertainty are visible for human inspection',
        ],
      },
      discernment: { checks },
      diligence: {
        approvalRequired: requiresApproval,
        sensitiveData: hasSensitiveData,
        toolExecutionAllowed: false,
        note: 'This advisory assessment does not execute tools or grant approval to any subsequent request.',
      },
    },
  };
}
