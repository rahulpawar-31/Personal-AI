import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessFluency, DIMENSIONS } from '../lib/fluency.js';

test('returns four dimensions and never executes tools', () => {
  const out = assessFluency({ task: 'Summarize an article', type: 'summarize' });
  assert.deepEqual(Object.keys(out.dimensions), DIMENSIONS);
  assert.equal(out.risk, 'low');
  assert.equal(out.execution, 'not_started');
  assert.equal(out.dimensions.diligence.toolExecutionAllowed, false);
  assert.equal(out.dimensions.diligence.approvalRequired, false);
});
test('existing confirm-required intent always needs approval', () => {
  const out = assessFluency({ task: 'Send an email', intent: 'send_email', type: 'draft' });
  assert.equal(out.risk, 'high');
  assert.equal(out.dimensions.diligence.approvalRequired, true);
  assert.equal(out.dimensions.delegation.recommendation, 'ai_propose_human_approve');
});
test('explicit external writes need approval even with unknown intent', () => {
  const out = assessFluency({ task: 'Modify record', externalWrite: true });
  assert.equal(out.dimensions.diligence.approvalRequired, true);
});
test('sensitive data requires additional checking', () => {
  const out = assessFluency({ task: 'Review information', hasSensitiveData: true });
  assert.equal(out.risk, 'high');
  assert.ok(out.dimensions.discernment.checks.some(x => x.includes('Remove credentials')));
});
test('rejects missing or oversized task', () => {
  assert.throws(() => assessFluency({ task: '   ' }), RangeError);
  assert.throws(() => assessFluency({ task: 'a'.repeat(2001) }), RangeError);
});
test('limits constraints and excludes invalid values', () => {
  const out = assessFluency({ task: 'Plan', constraints: Array(15).fill(' check ').concat([null]) });
  assert.equal(out.dimensions.description.constraints.length, 8);
  assert.equal(out.dimensions.description.constraints[0], 'check');
});
