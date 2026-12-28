// Exercise product projections with raw service shapes. Expected values
// come from Receipts.lean. The higher-level tests drive each real entry.
import assert from 'node:assert/strict'
import { bindCaseConfirmation } from '../../../src/recovery/case-confirmation.js'
import { createReadbackOperations } from '../../../src/recovery/readback.js'
import { AGENT, INSTANCE, INTENT, OWNER, VISIT, T0, detail } from '../fixture.js'
import { ownerAgent, poller, receipt } from './mounted-fixture.mjs'

export async function samples(seed) {
  let read
  const ops = createReadbackOperations({ clock: () => T0, config: {}, log: {}, readInstanceDetail: async input => {
    assert.deepEqual(input, { agentId: AGENT, workflowInstanceId: INSTANCE })
    return read
  } })
  const result = []
  for (const v of [0, 1, 7, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
    for (let mask = 0; mask < 256; mask++) {
      read = detail(v)
      const d = read.body.detail
      if (mask & 1) read.ok = false
      if (mask & 2) read.body.visibility = 'historical_participant'
      if (mask & 4) d.instance.is_terminal = true
      if (mask & 8) d.instance.workflow_instance_id = INTENT
      if (mask & 16) d.current_node_visit_id = INTENT
      if (mask & 32) d.current_visit.node_visit_id = INTENT
      if (mask & 64) d.current_visit.workflow_instance_id = INTENT
      if (mask & 128) d.current_visit.assignee_principal_id = INTENT
      const row = await ops.deliveryReceipt(seed, AGENT, seed.delivered)
      assert.equal(row.requestId, seed.attemptId)
      result.push(row.workflowStateVersionAtDispatch ?? 0)
    }
  }
  return result
}

export async function routes(seed) {
  let result = ''
  const payload = { workflowInstanceId: INSTANCE, nodeVisitId: VISIT, attemptCount: 3,
    lastAttemptId: seed.attemptId, dispatchIntentId: INTENT, reason: 'ATTEMPTS_EXHAUSTED' }
  for (let mask = 0; mask < 1024; mask++) {
    const detail = { assistanceCaseId: receipt.assistanceCaseId, workflowStateVersion: receipt.workflowStateVersion,
      workflowInstanceId: INSTANCE, nodeVisitId: VISIT, requestCommandId: INTENT, currentNodeVisitId: VISIT,
      escalatedByPrincipalId: null, escalation: null, resolvedByPrincipalId: null,
      resolution: null, escalatedAt: null, resolvedAt: null, voidedAt: null,
      status: 'OWNER_PENDING', requestedByPrincipalId: OWNER, decisionCohort: 'LEGACY',
      request: { supportingPayload: { ...payload, source: 'execution_policy' } } }
    if (mask & 4) detail.status = 'RESOLVED'
    if (mask & 8) detail.assistanceCaseId = INTENT
    if (mask & 16) detail.workflowStateVersion++
    if (mask & 32) detail.currentNodeVisitId = INTENT
    if (mask & 64) delete detail.requestCommandId
    if (mask & 128) detail.request.supportingPayload.dispatchIntentId = OWNER
    if (mask & 256) detail.request.supportingPayload.lastAttemptId = seed.previousAttemptId
    if (mask & 512) detail.request.supportingPayload.attemptCount++
    const { resume } = bindCaseConfirmation({ payload, receipt, poller,
      read: async () => ({ ok: true, result: detail }),
      resolve: async principalId => ({ ok: true, result: { principalId, agentId: poller } }),
      notify: check => check(mask & 2 ? '' : ownerAgent),
    })
    result += await resume(() => (mask & 1) === 0) ? '1' : '0'
  }
  return result
}
