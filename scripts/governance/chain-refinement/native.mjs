// Synthetic data only. Get the durable projections from the unmodified JS reducer.
import assert from 'node:assert/strict'
import { applyLedgerEvent } from '../../../packages/workflow-execution/src/ledger-events.js'
import { attemptIdFor } from '../../../packages/workflow-execution/src/attempt-identity.js'
import { readbackIdentity } from '../../../packages/workflow-execution/src/recovery/readback-ledger.js'

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const key = { nodeVisitId: id(1), workflowInstanceId: id(2) }
const identity = { ...key, dispatchIntentId: id(3), ownerPrincipalId: id(4) }
const old = attemptIdFor(key.nodeVisitId)
const fresh = attemptIdFor(key.nodeVisitId, 2)
const wec = {
  ...identity, assistanceCaseId: id(5), resolverPrincipalId: id(6),
  requesterPrincipalId: identity.ownerPrincipalId, activationState: 'ACTIVE', ingress: 'assignee',
  reason: null, lastAttemptId: null, requestEventSequence: 2,
  resolutionEventSequence: 4, workflowStateVersion: 4
}
const link = { ...key, assistanceCaseId: wec.assistanceCaseId, resolverPrincipalId: wec.resolverPrincipalId,
  resolutionEventId: id(7), verificationReceiptId: id(8), workflowStateVersion: 4, resolutionEventSequence: 4 }
const first = { ...identity, kind: 'attempt_planned', attemptId: old, atMs: 1,
  preDeliveryWorkflowStateVersion: 1, deliveryProtocol: 'write_ahead_v1' }
const plan = { ...first, attemptId: fresh, generation: 2, previousAttemptId: old, atMs: 70000,
  preDeliveryWorkflowStateVersion: 4, assistanceResume: wec, retryReason: 'owner_assistance_resolved' }
const review = { ...key, kind: 'reconciled', verdict: 'NEEDS_REVIEW', atMs: 5,
  judgment: 'run_ended_no_submission', reason: 'node_visit_still_current' }
const dispatch = p => [p, { ...key, kind: 'delivery_started', atMs: p.atMs + 1 },
  { ...key, kind: 'run_delivered', requestId: p.attemptId, sessionId: 'main', agentId: 'agt_test',
    messageId: 'test-' + p.attemptId, atMs: p.atMs + 2, reconciliationHandle: 'turn:' + p.attemptId,
    workflowStateVersionAtDispatch: p.preDeliveryWorkflowStateVersion }]
const settled = a => ({ handle: 'turn:' + a, state: 'settled' })
function replay(rows) {
  const projections = new Map()
  for (const e of rows) applyLedgerEvent(projections, e)
  return projections
}

function example(late) {
  const wal = [], history = [], probes = []
  let projections = new Map()
  function cut(purpose, events, reads = []) {
    const begin = wal.length, from = probes.length
    for (const e of events) {
      applyLedgerEvent(projections, e)
      wal.push(e)
    }
    probes.push(...reads)
    const rebuilt = replay(wal)
    assert.deepEqual(rebuilt, projections)
    if (purpose === 'restart') projections = rebuilt
    history.push({ begin, end: wal.length, from, through: probes.length, purpose,
      snapshots: structuredClone(Object.fromEntries(projections)) })
  }
  cut('initial', dispatch(first))
  cut('predecessors', [review], [settled(old)])
  const original = structuredClone(projections.get(key.nodeVisitId))
  if (late) {
    cut('observe', [{ ...readbackIdentity(original), kind: 'readback_checked', atMs: 61000, observedAtMs: 60999,
      nextCheckAtMs: 91000, failures: 0, result: 'scheduled', category: 'version',
      reason: 'version_changed_recheck_required' }])
  }
  cut('resume', dispatch(plan), [settled(old)])
  cut('restart', [], [{ handle: 'turn:' + fresh, state: 'pending' }])
  cut('submitted', [{ ...key, kind: 'reconciled', verdict: 'SETTLED', judgment: 'business_commitment_observed',
    reason: 'node_visit_no_longer_current', atMs: 71000 }], [settled(fresh)])
  const lane = { instance: key.workflowInstanceId, wec, link, coreLedger: dispatch(plan),
    events: [{}, { event_type: 'ASSISTANCE_REQUESTED', event_sequence: 2 }, {},
      { event_type: 'ASSISTANCE_RESOLVED', event_id: link.resolutionEventId, event_sequence: 4 }],
    export: { plan, original, commit: { attemptId: fresh, workflowStateVersion: 4,
      eligibilityEpoch: 1, resolvedByPrincipalId: wec.resolverPrincipalId, resolveEventId: link.resolutionEventId } },
    resume: { ...link, intentId: identity.dispatchIntentId, attemptId: old,
      resumeTokenId: fresh, resolveEventId: link.resolutionEventId, eligibilityEpoch: 1 } }
  return { lane, sweeps: { wal: wal.map(x => JSON.stringify(x) + '\n').join(''), history, probes } }
}

// Distinct cases A, B, then another request for A with strictly newer sequences.
// A forgotten consumption history would admit A again despite the changed baseline.
const extend = (generation, caseId, version) => ({ ...plan, generation, attemptId: attemptIdFor(key.nodeVisitId, generation),
  previousAttemptId: attemptIdFor(key.nodeVisitId, generation - 1), preDeliveryWorkflowStateVersion: version,
  assistanceResume: { ...wec, assistanceCaseId: caseId, requestEventSequence: version - 2,
    resolutionEventSequence: version, workflowStateVersion: version }, atMs: generation * 100000 })
const b = extend(3, id(9), 7)
const journal = [...dispatch(first), review, ...dispatch(plan), { ...review, atMs: 80000 },
  ...dispatch(b), { ...review, atMs: 310000 }]
assert.deepEqual(replay(journal).get(key.nodeVisitId).consumedAssistanceCaseIds, [id(5), id(9)])
assert.throws(() => replay([...journal, extend(4, id(5), 10)]), /already consumed/)
assert.equal(replay([...journal, extend(4, id(10), 10)]).get(key.nodeVisitId).generation, 4)
process.stdout.write(JSON.stringify([example(false), example(true)]))
