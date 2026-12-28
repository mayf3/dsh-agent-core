import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { TurnReconciliationStore } from '../../../../agent-router/src/reconciliation/store.js'
import { ExecutionLedger } from '../../../src/ledger.js'
import { AGENT, T0, engine, fixture, intent, runEnded, staleInput } from '../fixture.js'

const config = { retryDelayMs: 60_000, staleNoProgressThresholdMs: 3_600_000 }
const due = async () => ({ ok: true, items: [intent()] })

// A pre-upgrade ledger can contain a terminal no-submission verdict
// despite a durable Router record proving only termination. Use normal
// appends for this historic prefix. The reader is always the real engine.
async function scenario(t, { prefix, outcome, limit = 3 }) {
  const fx = fixture()
  t.after(fx.cleanup)
  let now = T0
  const clock = () => now
  const open = () => new ExecutionLedger({ dir: fx.dir, clock, maxAttemptsPerVisit: limit })
  const ledger = open()
  const persistenceFile = join(fx.dir, 'turns.json')
  const router = new TurnReconciliationStore({ runtimeEpoch: 'origin', persistenceFile })
  let handle
  const sent = await ledger.beginAttemptIfAbsent(intent(), (a, { recordDeliveryStarted }) => {
    recordDeliveryStarted()
    handle = router.mintTurnExecution({ agentId: AGENT, processGeneration: 1, sessionId: 'main',
      callerCorrelation: { requestId: a.attemptId } })
    router.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'synthetic', deadlineAtWallMs: T0 + 1 })
    router.markPromptWriteAttempted(handle)
    return { kind: 'run_delivered', agentId: AGENT, requestId: a.attemptId, sessionId: 'main',
      reconciliationHandle: handle, workflowStateVersionAtDispatch: 7 }
  }, undefined, () => ({ preDeliveryWorkflowStateVersion: 7 }))
  assert.equal(sent.created, true)
  const active = prefix === 'direct-stale'
  if (active) {
    now += config.staleNoProgressThresholdMs
    const pending = engine(fx, { ledger, clock, config, fetchDuePage: due,
      getTurnReconciliation: id => router.getTurnReconciliation(id) })
    await pending.engine.pollOnce()
    await pending.engine.stop()
    assert.deepEqual(pending.calls, { delivers: [], errors: [] })
    const [stale] = await ledger.snapshotFresh()
    assert.equal(stale.judgment, 'stale_no_progress')
    assert.equal(Object.hasOwn(stale, 'reconciledAtMs'), false)
  }
  if (outcome === 'completed') {
    router.settleDirect(handle, { outcome: 'completed', outcomeEvidence: 'exact_turn_end_success',
      terminationEvidence: 'exact_terminal_then_idle' })
  } else {
    router.markOutcomeUnknown(handle, { source: 'synthetic_timeout', deadlineAtWallMs: T0 })
    router.settleLate(handle, { lateOutcome: 'terminated_without_outcome',
      terminationEvidence: 'child_real_exit', exitObserved: true })
  }
  if (!active) {
    const review = await runEnded(ledger, sent.attempt)
    now += config.retryDelayMs + 100
    assert.ok(now - T0 < config.staleNoProgressThresholdMs)
    if (prefix === 'review-then-stale') {
      assert.equal((await ledger.recordStaleSuperseded(staleInput(review))).committed, true)
    }
  }
  const bytes = () => readFileSync(ledger.eventsFile, 'utf8')
  const before = bytes()
  const fresh = new TurnReconciliationStore({ runtimeEpoch: 'restarted', persistenceFile })
  assert.equal(fresh.getTurnReconciliation(handle).snapshot.settlementResult, outcome)
  const escalations = []
  const next = engine(fx, { ledger: open(), clock, config, fetchDuePage: due,
    getTurnReconciliation: id => fresh.getTurnReconciliation(id),
    resolveCallerCorrelation: key => fresh.resolveCallerCorrelation(key),
    escalateAttemptLimit: async p => { escalations.push(p.lastAttemptId); return { ok: true } } })
  await next.engine.pollOnce()
  await next.engine.stop()
  assert.deepEqual(next.calls.errors, [])
  const [current] = await open().snapshotFresh()
  return { current, escalations, sends: next.calls.delivers.length, before, after: bytes() }
}

for (const prefix of ['review', 'review-then-stale']) {
  for (const limit of [1, 3]) {
    test('exit-only Router evidence cannot spend historical ' + prefix + ' at limit ' + limit, async t => {
      const r = await scenario(t, { prefix, limit, outcome: 'terminated_without_outcome' })
      assert.equal(r.sends, 0)
      assert.deepEqual(r.escalations, [])
      assert.equal(r.current.generation, 1)
      assert.equal(r.after, r.before)
    })
  }
  test('a proven outcome retains ordinary fast eligibility after ' + prefix, async t => {
    const r = await scenario(t, { prefix, outcome: 'completed' })
    assert.equal(r.current.generation, 2)
    assert.equal(r.sends, 1)
    assert.equal(r.current.retryReason, 'stale_no_progress')
  })
}

test('an independent ACTIVE stale settlement still follows SRE quiescence after exit', async t => {
  const r = await scenario(t, { prefix: 'direct-stale', outcome: 'terminated_without_outcome' })
  assert.equal(r.current.generation, 2)
  assert.equal(r.sends, 1)
  assert.equal(r.current.retryReason, 'stale_no_progress')
})
