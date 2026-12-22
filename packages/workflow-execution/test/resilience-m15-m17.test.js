import test from 'node:test'
import assert from 'node:assert/strict'
import { toResponsibilityRegistration } from '../src/responsibility-kernel.js'

test('Module 15: toResponsibilityRegistration accepts trusted_not_executed_terminal without throwing', () => {
  const reg = toResponsibilityRegistration(
    { workflowInstanceId: 'wf-1', nodeVisitId: 'nv-1', dispatchIntentId: 'di-1', attemptId: 'att-1', generation: 2, reason: 'budget_exhausted' },
    { action: 'trusted_not_executed_terminal', evidence: 'trusted_not_executed' },
  )
  assert.equal(reg.workflow_instance_id, 'wf-1')
  assert.equal(reg.original_op_key, 'op:nv-1:di-1')
})

test('Module 15: toResponsibilityRegistration still rejects unknown actions', () => {
  assert.throws(
    () => toResponsibilityRegistration({ workflowInstanceId: 'wf-1' }, { action: 'invalid_action', evidence: 'effect_unknown' }),
    /registration only for durable reconciliation/,
  )
})
