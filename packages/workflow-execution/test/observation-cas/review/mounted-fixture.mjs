// Shared real WAL and Router setup for the mounted exhaustion tests.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { TurnReconciliationStore } from '../../../../agent-router/src/reconciliation/store.js'
import { AGENT, INSTANCE, INTENT, T0, VISIT, advance, delivered, engine, fixture, intent, staleInput } from '../fixture.js'

const poller = 'agt_test-poller'
const ownerAgent = 'agt_domain-owner'
const receipt = {
  escalated: true, workflowStateVersion: 8, eventSequence: 8,
  assistanceCaseId: '6d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77',
  ownerPrincipalId: '7d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e88',
}
const command = createHash('sha256').update(JSON.stringify([
  'workflow.execution.exhausted.v1', 'synthetic', INSTANCE, VISIT, INTENT, 3,
])).digest('hex')

async function original(t, source) {
  const fx = fixture()
  t.after(fx.cleanup)
  const turns = new TurnReconciliationStore({
    runtimeEpoch: 'mount', persistenceFile: join(fx.dir, 'turns.json'),
  })
  const prior = await advance(fx.writer, await delivered(fx.writer))
  assert.ok((await fx.writer.recordStaleSuperseded(staleInput(prior))).committed)
  const { attempt } = await fx.writer.beginAttemptIfAbsent(intent(), (a, { recordDeliveryStarted }) => {
    recordDeliveryStarted()
    const handle = turns.mintTurnExecution({
      agentId: AGENT, processGeneration: 1, sessionId: 'main', callerCorrelation: { requestId: a.attemptId },
    })
    turns.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'synthetic', deadlineAtWallMs: T0 + 5000 })
    turns.markPromptWriteAttempted(handle)
    turns.settleDirect(handle, { outcome: 'completed',
      outcomeEvidence: 'exact_turn_end_success', terminationEvidence: 'exact_terminal_then_idle' })
    return { kind: 'run_delivered', agentId: AGENT, requestId: a.attemptId, sessionId: 'main',
      reconciliationHandle: handle, workflowStateVersionAtDispatch: 7 }
  }, () => true, async () => ({ preDeliveryWorkflowStateVersion: 7 }))
  assert.equal(attempt.generation, 3)
  const getTurnReconciliation = handle => turns.getTurnReconciliation(handle)
  const resolveCallerCorrelation = query => turns.resolveCallerCorrelation(query)
  if (source === 'stale') {
    // The cap was reached in an earlier pass. Only the later due path
    // sees the pre-existing superseded record.
    assert.ok((await fx.writer.recordStaleSuperseded(staleInput(attempt))).committed)
  }
  if (source === 'review') {
    // An earlier settlement read failed. Leave a real, due readback in
    // the WAL. Only the subsequent mounted consumer may initiate a notice.
    const lost = engine(fx, { getTurnReconciliation, resolveCallerCorrelation,
      readInstanceDetail: async () => ({ ok: false, code: 'unavailable' }) })
    await lost.engine.reconcileOnce()
    assert.equal(fx.reader.get(VISIT).readback.lastResult, 'scheduled')
    assert.deepEqual(lost.calls, { delivers: [], errors: [] })
  }
  return { fx, attempt, turns, getTurnReconciliation, resolveCallerCorrelation }
}

export { poller, ownerAgent, receipt, command, original }
