// Real Router-issued baseline for settlement, fallback and fence mutations.
// No process or live target is involved.
import assert from 'node:assert/strict'
import { TurnReconciliationStore } from '../../../../agent-router/src/reconciliation/store.js'
import { AGENT, T0, intent } from '../fixture.js'

export async function issuedDelivery(ledger, { sample = 7, plan = 7 } = {}) {
  const router = new TurnReconciliationStore({ runtimeEpoch: 'original' })
  let handle
  const { attempt } = await ledger.beginAttemptIfAbsent(intent(), (a, { recordDeliveryStarted }) => {
    recordDeliveryStarted()
    handle = router.mintTurnExecution({ agentId: AGENT, processGeneration: 1, sessionId: 'main',
      callerCorrelation: { requestId: a.attemptId } })
    router.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'synthetic', deadlineAtWallMs: T0 + 5000 })
    router.markPromptWriteAttempted(handle)
    router.markPromptReceipt(handle, { messageId: 'm-original' })
    return { kind: 'run_delivered', agentId: AGENT, requestId: a.attemptId, sessionId: 'main',
      reconciliationHandle: handle, messageId: 'm-original', workflowStateVersionAtDispatch: sample }
  }, () => true, async () => ({ preDeliveryWorkflowStateVersion: plan }))
  assert.equal(router.settleDirect(handle, { outcome: 'completed', outcomeEvidence: 'exact_turn_end_success',
    terminationEvidence: 'exact_terminal_then_idle' }).won, true)
  return { attempt, receipt: () => structuredClone(router.getTurnReconciliation(handle)) }
}
