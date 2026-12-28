// CTR-EKRWAE-006: an unreadable late observation must defer its own
// obligation without starving another due visit or inventing a baseline.
import assert from 'node:assert/strict'
import test from 'node:test'
import { ExecutionLedger } from '../../../src/ledger.js'
import { AGENT, INSTANCE, INTENT, T0, detail, engine, fixture, intent } from '../fixture.js'

for (const failure of ['denied', 'unsafe']) {
  test('B4 preserves the next turn across restart / ' + failure, async t => {
    const fx = fixture()
    t.after(fx.cleanup)
    const a = intent()
    const b = { ...a, workflowInstanceId: '1' + INSTANCE.slice(1),
      dispatchIntentId: '3' + INTENT.slice(1), nodeVisitId: '9' + a.nodeVisitId.slice(1) }
    for (const [offset, key] of [a, b].entries()) {
      const w = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + offset })
      const row = await w.beginAttemptIfAbsent(key, (attempt, { recordDeliveryStarted }) => {
        recordDeliveryStarted()
        return { kind: 'run_delivered', requestId: attempt.attemptId,
          sessionId: 'main', agentId: AGENT, reconciliationHandle: 'turn:sample' + offset }
      }, undefined, () => ({ preDeliveryWorkflowStateVersion: 7 }))
      assert.equal(row.created, true)
    }
    const reads = [], errors = []
    for (const age of [100, 101, 300, 301, 302]) {
      const reader = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + age })
      const h = engine({ ...fx, age, reader }, {
        config: { maxReadbackChecksPerPoll: 1, readbackRetryDelayMs: 50, readbackMaxDelayMs: 200 },
        readInstanceDetail: async ({ workflowInstanceId }) => {
          reads.push(workflowInstanceId)
          if (workflowInstanceId === INSTANCE) return failure === 'denied'
            ? { ok: false, code: 'forbidden' } : detail(Number.MAX_SAFE_INTEGER + 1)
          const d = detail(8)
          d.body.detail.instance.workflow_instance_id = b.workflowInstanceId
          d.body.detail.current_visit.workflow_instance_id = b.workflowInstanceId
          d.body.detail.current_node_visit_id = d.body.detail.current_visit.node_visit_id = INTENT
          return d
        },
      })
      try {
        const result = await h.engine.pollOnce()
        errors.push(...result.reconciled.readbacks.filter(x => x.isolated))
      } finally { await h.engine.stop() }
      assert.deepEqual(h.calls, { delivers: [], errors: [] })
    }
    const rows = await fx.writer.snapshotFresh()
    const blocked = rows.find(x => x.nodeVisitId === a.nodeVisitId)
    const moved = rows.find(x => x.nodeVisitId === b.nodeVisitId)
    assert.deepEqual(reads, [INSTANCE, b.workflowInstanceId])
    assert.deepEqual(errors, [])
    assert.equal(blocked.workflowStateVersionAtDispatch, undefined)
    assert.equal(blocked.readback.observationBaseline, undefined)
    assert.equal(blocked.readback.lastResult, 'unavailable')
    assert.ok(blocked.readback.nextCheckAtMs > T0 + 302)
    assert.equal(moved.readback.status, 'closed')
    assert.equal(moved.readback.completedByThisRun, false)
  })
}
