import { z } from 'zod';
import { resolveDate } from './actions.js';
import { isValidAddress } from './emailMessage.js';

const line = (max = 1000) => z.string().min(1).max(max).refine(v => !/[\r\n\0]/.test(v) && Boolean(v.trim()));
const body = z.string().min(1).max(65_000).refine(v => Boolean(v.trim()) && !v.includes('\0'));
const taskId = line(1024);
const issueId = z.union([z.number().int().positive().max(Number.MAX_SAFE_INTEGER), z.string().regex(/^[1-9]\d{0,14}$/)]).transform(String);
const repo = z.string().max(200).regex(/^[\w.-]+(?:\/[\w.-]+)?$/).refine(v => v.split('/').every(p => p !== '.' && p !== '..')).optional();
const labels = z.union([line(2000), z.array(line(100)).max(50)]).optional();
const date = line(200).refine(value => { try { return Boolean(resolveDate(value, 'UTC')); } catch { return false; } });
const duration = z.number().int().min(1).max(1440).optional();
const target = { title: line().optional(), taskId: taskId.optional() };
const hasTarget = p => Boolean(p.title || p.taskId);
const issueTarget = { taskId: issueId, repo };
const strict = fields => z.object(fields).strict();

export const APPROVAL_SCHEMAS = {
  add_task: strict({ title: line() }),
  update_task: strict({ taskId, title: line().optional(), status: line(80).optional(), source: z.enum(['todoist','notion']).optional() })
    .refine(p => Boolean(p.title || p.status)),
  delete_task: strict({ taskId, source: z.enum(['todoist','notion']).optional() }),
  create_note: strict({ title: line(), body: body.optional() }),
  create_event: strict({ title: line(), date: date.optional(), duration, recurring: z.boolean().optional(),
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7).refine(days => new Set(days).size === days.length).optional(), time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional() })
    .refine(p => p.recurring === true ? Boolean(p.days?.length && p.time) : Boolean(p.date)),
  update_event: strict({ ...target, body: line().optional(), date: date.optional(), duration })
    .refine(p => hasTarget(p) && Boolean(p.body || p.date || p.duration)),
  delete_event: strict(target).refine(hasTarget),
  block_focus_time: strict({ title: line().optional() }),
  send_email: strict({ to: z.string().refine(isValidAddress), body,
    title: z.string().max(998).refine(v => !/[\r\n\0]/.test(v)).optional() }),
  create_issue: strict({ title: line(256), repo, body: body.optional(), labels }),
  delete_issue: strict(issueTarget),
  close_issue: strict(issueTarget),
  reopen_issue: strict(issueTarget),
  update_issue: strict({ ...issueTarget, title: line(256).optional(), body: body.optional(), labels, status: z.enum(['open','closed']).optional() })
    .refine(p => Boolean(p.title || p.body || p.labels || p.status)),
  comment_issue: strict({ ...issueTarget, body }),
  close_pr: strict(issueTarget),
  save_memory: strict({ memKey: line(100), memValue: body }),
};

export class ApprovalValidationError extends Error {
  constructor() { super('Invalid parameters for this action. Review the fields before approving.'); this.name = 'ApprovalValidationError'; }
}
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
export function validateApprovalParams(intent, stored, request = {}) {
  const schema = Object.hasOwn(APPROVAL_SCHEMAS, intent) ? APPROVAL_SCHEMAS[intent] : null;
  if (!schema || !object(stored) || !object(request) || Object.keys(request).some(k => k !== 'edited')
    || (Object.hasOwn(request, 'edited') && !object(request.edited))) throw new ApprovalValidationError();
  if (Object.keys(request.edited ?? {}).some(key => !Object.hasOwn(schema.shape, key))) throw new ApprovalValidationError();
  // Classic classifier schemas contain null placeholders and recurring:false
  // for unrelated actions. Ignore only those inert defaults, never active fields.
  const merged = { ...stored, ...request.edited };
  for (const [key, value] of Object.entries(merged)) {
    if (value == null || (key === 'recurring' && value === false && intent !== 'create_event')) delete merged[key];
  }
  const result = schema.safeParse(merged);
  if (!result.success) throw new ApprovalValidationError();
  return result.data;
}
