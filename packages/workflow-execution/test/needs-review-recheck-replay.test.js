// WPB-P1 legacy-ledger replay compat 回归：B3 时代 needs_review_recheck_started /
// needs_review_recheck_result 事件在候选投影下的确定性重放（含守卫拒绝）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyLedgerEvent } from '../src/ledger-events.js'

const VISIT = '159bb27d-4265-49db-8efa-917ccef8dd0b'
const intent = (n) => ({
  dispatchIntentId: `11111111-1111-4111-8111-11111111111${n}`,
  nodeVisitId: VISIT,
  workflowInstanceId: '33333333-3333-4333-8333-333333333333',
  ownerPrincipalId: '44444444-4444-4444-8444-444444444444',
  nextEligibleAt: '2026-11-04T00:00:00Z', createdAt: '2026-11-04T00:00:00Z', updatedAt: '2026-11-04T00:00:00Z',
})

function planned(attempts, generation = 1) {
  applyLedgerEvent(attempts, {
    kind: 'attempt_planned', nodeVisitId: VISIT, generation,
    dispatchIntentId: intent(1).dispatchIntentId, workflowInstanceId: intent(1).workflowInstanceId,
    ownerPrincipalId: intent(1).ownerPrincipalId, atMs: 1_000,
  })
}

test('legacy needs_review_recheck started/result replay cleanly projects the reconciliation payload', () => {
  const attempts = new Map()
  planned(attempts)
  applyLedgerEvent(attempts, { kind: 'delivery_started', nodeVisitId: VISIT, atMs: 1_100 })
  applyLedgerEvent(attempts, { kind: 'delivery_failed', nodeVisitId: VISIT, atMs: 1_200, reason: 'delivery_rejected:legacy' })
  const started = {
    kind: 'needs_review_recheck_started', nodeVisitId: VISIT,
    reconciliationAttemptId: 'wfreconcile-3f2a5ef3', count: 1,
    workflowStateVersion: 2, nextEligibleAtMs: 1_300, atMs: 1_400,
  }
  applyLedgerEvent(attempts, started)
  const cur = attempts.get(VISIT)
  assert.equal(cur.state, 'NEEDS_REVIEW')
  assert.equal(cur.reconciliation.reconciliationAttemptId, 'wfreconcile-3f2a5ef3')
  assert.equal(cur.reconciliation.count, 1)
  assert.equal(cur.reconciliation.workflowStateVersion, 2)
  assert.equal(cur.reconciliation.startedAtMs, 1_400)
  applyLedgerEvent(attempts, { kind: 'needs_review_recheck_result', nodeVisitId: VISIT, reconciliationAttemptId: 'wfreconcile-3f2a5ef3', outcome: 'no_transition', reason: 'completed turn restart_lost still has current visit', observedWorkflowStateVersion: 4, atMs: 1_500 })
  assert.equal(cur.reconciliation.outcome, 'no_transition')
  assert.equal(cur.reconciliation.observedWorkflowStateVersion, 4)
  assert.equal(cur.reconciliation.completedAtMs, 1_500)
})

test('recheck started refuses non-NEEDS_REVIEW state (corrupt ledger fails loud)', () => {
  const attempts = new Map()
  planned(attempts)
  assert.throws(() => applyLedgerEvent(attempts, {
    kind: 'needs_review_recheck_started', nodeVisitId: VISIT,
    reconciliationAttemptId: 'wfreconcile-x', count: 1,
    workflowStateVersion: 2, nextEligibleAtMs: 1_300, atMs: 1_400,
  }), (error) => /refusing needs_review_recheck_started/.test(error?.message))
})

test('recheck result refuses a stale reconciliation identity', () => {
  const attempts = new Map()
  planned(attempts)
  applyLedgerEvent(attempts, { kind: 'delivery_started', nodeVisitId: VISIT, atMs: 1_100 })
  applyLedgerEvent(attempts, { kind: 'delivery_failed', nodeVisitId: VISIT, atMs: 1_200, reason: 'delivery_rejected:legacy' })
  applyLedgerEvent(attempts, { kind: 'needs_review_recheck_started', nodeVisitId: VISIT, reconciliationAttemptId: 'wfreconcile-a', count: 1, workflowStateVersion: 2, nextEligibleAtMs: 1_300, atMs: 1_400 })
  assert.throws(() => applyLedgerEvent(attempts, { kind: 'needs_review_recheck_result', nodeVisitId: VISIT, reconciliationAttemptId: 'wfreconcile-other', outcome: 'no_transition', atMs: 1_500 }), (error) => /refusing needs_review_recheck_result/.test(error?.message))
})

test('12-round recheck chain (legacy production shape) replays without drift', () => {
  const attempts = new Map()
  planned(attempts)
  applyLedgerEvent(attempts, { kind: 'delivery_started', nodeVisitId: VISIT, atMs: 1_100 })
  applyLedgerEvent(attempts, { kind: 'delivery_failed', nodeVisitId: VISIT, atMs: 1_200, reason: 'delivery_rejected:legacy' })
  for (let round = 1; round <= 12; round += 1) {
    const rid = `wfreconcile-r${round}`
    applyLedgerEvent(attempts, { kind: 'needs_review_recheck_started', nodeVisitId: VISIT, reconciliationAttemptId: rid, count: round, workflowStateVersion: 2, nextEligibleAtMs: 1_300 + round, atMs: 1_400 + round })
    applyLedgerEvent(attempts, { kind: 'needs_review_recheck_result', nodeVisitId: VISIT, reconciliationAttemptId: rid, outcome: 'no_transition', reason: 'unchanged', observedWorkflowStateVersion: 2, atMs: 1_500 + round })
    assert.equal(attempts.get(VISIT).reconciliation.count, round)
  }
  assert.equal(attempts.get(VISIT).state, 'NEEDS_REVIEW')
})

// WPB-P1 r7 P2 补强（GOAL-WPBC-POST-CUTOVER-CLEANUP）：守卫负向/边界单测。

function needsReview(attempts) {
  planned(attempts)
  applyLedgerEvent(attempts, { kind: 'delivery_started', nodeVisitId: VISIT, atMs: 1_100 })
  applyLedgerEvent(attempts, { kind: 'delivery_failed', nodeVisitId: VISIT, atMs: 1_200, reason: 'delivery_rejected:legacy' })
}

test('recheck started rejects a non-wfreconcile- identity prefix', () => {
  const attempts = new Map()
  needsReview(attempts)
  for (const bad of ['wfreconciles-1', 'WFRECONCILE-2', 'reconcile-3', '']) {
    assert.throws(() => applyLedgerEvent(attempts, {
      kind: 'needs_review_recheck_started', nodeVisitId: VISIT,
      reconciliationAttemptId: bad, count: 1,
      workflowStateVersion: 2, nextEligibleAtMs: 1_300, atMs: 1_400,
    }), (error) => /invalid reconciliation attempt identity/.test(error?.message))
  }
})

test('recheck started rejects count 0 / negative / non-integer', () => {
  const attempts = new Map()
  needsReview(attempts)
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => applyLedgerEvent(attempts, {
      kind: 'needs_review_recheck_started', nodeVisitId: VISIT,
      reconciliationAttemptId: 'wfreconcile-c', count: bad,
      workflowStateVersion: 2, nextEligibleAtMs: 1_300, atMs: 1_400,
    }), (error) => /invalid reconciliation attempt count/.test(error?.message))
  }
})

test('recheck result without a prior started (no reconciliation) refuses', () => {
  const attempts = new Map()
  needsReview(attempts)
  assert.throws(() => applyLedgerEvent(attempts, {
    kind: 'needs_review_recheck_result', nodeVisitId: VISIT,
    reconciliationAttemptId: 'wfreconcile-never', outcome: 'no_transition', atMs: 1_500,
  }), (error) => /refusing needs_review_recheck_result/.test(error?.message))
})

test('result without observedWorkflowStateVersion omits the key (exact shape)', () => {
  const attempts = new Map()
  needsReview(attempts)
  applyLedgerEvent(attempts, { kind: 'needs_review_recheck_started', nodeVisitId: VISIT, reconciliationAttemptId: 'wfreconcile-o', count: 1, workflowStateVersion: 2, nextEligibleAtMs: 1_300, atMs: 1_400 })
  applyLedgerEvent(attempts, { kind: 'needs_review_recheck_result', nodeVisitId: VISIT, reconciliationAttemptId: 'wfreconcile-o', outcome: 'no_transition', reason: 'unchanged', observedWorkflowStateVersion: undefined, atMs: 1_500 })
  const rec = attempts.get(VISIT).reconciliation
  assert.equal(rec.outcome, 'no_transition')
  assert.equal(rec.completedAtMs, 1_500)
  assert.equal('observedWorkflowStateVersion' in rec, false)
  assert.deepEqual([...Object.keys(rec)].sort(), ['completedAtMs', 'count', 'nextEligibleAtMs', 'outcome', 'reason', 'reconciliationAttemptId', 'startedAtMs', 'workflowStateVersion'])
})
