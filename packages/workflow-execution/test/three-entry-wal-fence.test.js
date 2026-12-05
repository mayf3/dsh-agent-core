/**
 * P0-2 Three-Entry WAL Fence Conformance Suite
 *
 * Covers ALL THREE send entry points in @agent-core/workflow-execution:
 *   1. Entry 1 (normalAdmit):     src/engine.js — admitDueIntent
 *   2. Entry 2 (ownerResume):     src/owner-assistance-resume-engine.js — continuePlannedOwnerResume
 *   3. Entry 3 (blockedRecovery): src/recovery/operation.js — recoverAttempt (manual & automatic)
 *
 * Mirror of formal/workflow-execution/ThreeEntryWalFence.lean (CTR-WAE-012/013,
 * CTR-WEC1-008, WPBC-L3A T1 bounded pre-exec rewind).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendFileSync as realAppendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ExecutionLedger, attemptIdFor } from '../src/ledger.js'
import { createWorkflowExecutionEngine } from '../src/engine.js'
import { classifyDeliveryFailure } from '../src/delivery-reentry.js'
import { expectedIdentity } from '../test-support/observation-identity.js'
import { completeCurrentActivationDetail } from '../test-support/current-activation-detail.js'

const VISIT = '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11'
const INTENT = '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33'
const INSTANCE = '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55'
const OWNER = '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66'
const AGENT = 'agt_target-agent'
const AUTHORITY = 'GOV-TEST-THREE-ENTRY-WAL-001'

function dueIntent() {
  return {
    dispatchIntentId: INTENT,
    nodeVisitId: VISIT,
    workflowInstanceId: INSTANCE,
    ownerPrincipalId: OWNER,
    nextEligibleAt: '2026-09-09T01:00:00Z',
    createdAt: '2026-09-09T00:00:00Z',
    updatedAt: '2026-09-09T00:30:00Z',
  }
}

function ownerEvidence(version = 12) {
  return {
    dispatchIntentId: INTENT,
    workflowInstanceId: INSTANCE,
    nodeVisitId: VISIT,
    ownerPrincipalId: OWNER,
    activationState: 'ACTIVE',
    workflowStateVersion: version,
    assistanceCaseId: '6d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77',
    requestEventSequence: 10,
    resolutionEventSequence: 11,
    requesterPrincipalId: OWNER,
    resolverPrincipalId: '7d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e88',
    ingress: 'assignee',
    reason: null,
    lastAttemptId: null,
  }
}

function readLedgerEvents(dir) {
  const file = join(dir, 'attempts.jsonl')
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
}

function makeFixture({
  resolveOk = true,
  deliverRun,
  failFenceAppend = false,
  workflowStateVersion = 1,
  correlation = () => ({ state: 'never_existed' }),
  turnState = () => 'pending',
  now = () => 1_000,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wfe-3entry-wal-'))
  const state = { resolveOk, failFenceAppend, workflowStateVersion }
  const io = {
    appendFileSync: (file, data) => {
      if (state.failFenceAppend && String(data).includes('"kind":"delivery_started"')) {
        const err = new Error('injected_fence_append_eio')
        err.code = 'EIO'
        throw err
      }
      return realAppendFileSync(file, data)
    },
  }
  const ledger = new ExecutionLedger({ dir, clock: now, io })
  const calls = { delivers: [], fenceSnapshots: [] }
  const defaultDeliver = async (req) => {
    const events = readLedgerEvents(dir).filter(e => e.nodeVisitId === VISIT)
    calls.delivers.push(req)
    calls.fenceSnapshots.push({
      requestId: req.requestId,
      kinds: events.map(e => e.kind),
      deliveryStartedCount: events.filter(e => e.kind === 'delivery_started').length,
      runDeliveredCount: events.filter(e => e.kind === 'run_delivered').length,
    })
    return { ok: true, sessionId: 'main', reconciliationHandle: `turn:${calls.delivers.length}`, messageId: `msg-${calls.delivers.length}` }
  }
  const engine = createWorkflowExecutionEngine({
    ledger,
    clock: now,
    log: { log() {}, warn() {}, error() {} },
    fetchDuePage: async () => ({ ok: true, items: [dueIntent()] }),
    resolvePrincipalToAgent: async () => (state.resolveOk ? { ok: true, agentId: AGENT } : { ok: false, code: 'principal_not_mapped' }),
    deliverRun: deliverRun ?? defaultDeliver,
    getTurnReconciliation: () => ({ state: turnState() }),
    resolveCallerCorrelation: correlation,
    readInstanceDetail: async (req) => ({
      ok: true,
      body: completeCurrentActivationDetail({
        visibility: 'full',
        detail: {
          instance: { workflow_state_version: state.workflowStateVersion },
          current_node_visit_id: VISIT,
        },
      }, { workflowInstanceId: req.workflowInstanceId, ownerPrincipalId: OWNER }),
    }),
    buildInstruction: (input) => `instruction:${input.attemptId}`,
  })
  return {
    dir,
    ledger,
    engine,
    state,
    calls,
    events: () => readLedgerEvents(dir).filter(e => e.nodeVisitId === VISIT),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

async function seedPlannedOwnerResume(fx) {
  const first = await fx.ledger.beginAttemptIfAbsent(dueIntent(), async (attempt, { recordDeliveryStarted }) => {
    recordDeliveryStarted()
    return { kind: 'run_delivered', agentId: AGENT, requestId: attempt.attemptId, sessionId: 'main', reconciliationHandle: 'turn:g1' }
  }, undefined, async () => ({ preDeliveryWorkflowStateVersion: 1 }))
  assert.equal(first.created, true)
  await fx.ledger.recordReconciled({
    ...expectedIdentity(fx.ledger.get(VISIT)),
    nodeVisitId: VISIT,
    expectedPhase: 'run_delivered',
    verdict: 'NEEDS_REVIEW',
    judgment: 'run_ended_no_submission',
    reason: 'run ended without submission',
  })
  fx.state.workflowStateVersion = 12
  const planned = await fx.ledger.beginAttemptIfAbsent(dueIntent(), undefined, undefined,
    async () => ({ preDeliveryWorkflowStateVersion: 12, assistanceResume: ownerEvidence(12) }),
    async () => true)
  assert.equal(planned.created, true)
  assert.equal(planned.attempt.attemptId, attemptIdFor(VISIT, 2))
  assert.equal(planned.attempt.phase, 'planned')
  assert.equal(planned.attempt.deliveryStartedAtMs, undefined)
  return planned.attempt
}

// ── Entry 1: engine.js (admitDueIntent) ────────────────────────────────────

test('Entry 1 (normalAdmit): WAL fence is durable on disk before deliverRun; concurrent admit dispatches once', async () => {
  const fx = makeFixture()
  try {
    const [r1, r2] = await Promise.all([
      fx.engine.admitDueIntent(dueIntent()),
      fx.engine.admitDueIntent(dueIntent()),
    ])
    const actions = [r1.action, r2.action].sort()
    assert.deepEqual(actions, ['admitted', 'already_attempted'])
    assert.equal(fx.calls.delivers.length, 1)
    assert.equal(fx.calls.fenceSnapshots[0].requestId, attemptIdFor(VISIT, 1))
    assert.equal(fx.calls.fenceSnapshots[0].deliveryStartedCount, 1, 'delivery_started must be durable before Router call')
    assert.equal(fx.calls.fenceSnapshots[0].runDeliveredCount, 0, 'run_delivered must not precede Router call')
    assert.deepEqual(fx.calls.fenceSnapshots[0].kinds, ['attempt_planned', 'delivery_started'])
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 1)
  } finally {
    fx.cleanup()
  }
})

test('Entry 1 (normalAdmit): append failure on delivery_started yields 0 Router calls', async () => {
  const fx = makeFixture({ failFenceAppend: true })
  try {
    const res = await fx.engine.admitDueIntent(dueIntent())
    assert.equal(res.action, 'needs_review')
    assert.equal(fx.calls.delivers.length, 0)
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 0)
  } finally {
    fx.cleanup()
  }
})

test('Entry 1 (normalAdmit): post-fence deliverRun throw (lost ACK) never blind-retries on re-admit/reconcile/recover', async () => {
  let calls = 0
  const fx = makeFixture({
    deliverRun: async () => {
      calls += 1
      throw new Error('simulated_lost_ack_crash')
    },
  })
  try {
    const first = await fx.engine.admitDueIntent(dueIntent())
    assert.equal(first.action, 'needs_review')
    assert.equal(calls, 1)
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 1)
    assert.equal(fx.ledger.get(VISIT).phase, 'delivery_failed')

    const second = await fx.engine.admitDueIntent(dueIntent())
    assert.equal(second.action, 'already_attempted')
    const recovered = await fx.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: AUTHORITY })
    assert.equal(recovered.outcome, 'NO_OP_TERMINAL')
    await fx.engine.reconcileOnce()
    assert.equal(calls, 1, 'post-fence failure must never blind-redispatch')
  } finally {
    fx.cleanup()
  }
})

test('Entry 1 (normalAdmit): WPBC-L3A bounded pre-exec rewind uses 1 fence, same key, <=2 rewinds; post-cutover never rewinds', async () => {
  const seenReqIds = []
  let attemptCount = 0
  const fx = makeFixture({
    deliverRun: async (req) => {
      seenReqIds.push(req.requestId)
      attemptCount += 1
      if (attemptCount <= 2) return { ok: false, code: 'AGENT_PROCESS_TURN_FENCED' }
      return { ok: true, sessionId: 'main', reconciliationHandle: 'turn:rewound', messageId: 'msg-ok' }
    },
  })
  try {
    const res = await fx.engine.admitDueIntent(dueIntent())
    assert.equal(res.action, 'admitted')
    assert.equal(attemptCount, 3)
    assert.deepEqual(seenReqIds, [attemptIdFor(VISIT, 1), attemptIdFor(VISIT, 1), attemptIdFor(VISIT, 1)])
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 1, 'bounded rewind must reuse the single delivery_started fence')
  } finally {
    fx.cleanup()
  }

  // Post-cutover rejection must perform ZERO rewinds.
  let postCutoverCalls = 0
  const fx2 = makeFixture({
    deliverRun: async () => {
      postCutoverCalls += 1
      return { ok: false, code: 'http_5xx' }
    },
  })
  try {
    const res2 = await fx2.engine.admitDueIntent(dueIntent())
    assert.equal(res2.action, 'needs_review')
    assert.equal(postCutoverCalls, 1, 'post-cutover rejection must never rewind')
    assert.equal(fx2.events().filter(e => e.kind === 'delivery_started').length, 1)
  } finally {
    fx2.cleanup()
  }
})

// ── Entry 2: owner-assistance-resume-engine.js (continuePlannedOwnerResume) ─

test('Entry 2 (ownerResume): WAL fence is durable on disk before deliverRun; concurrent reconcile dispatches once', async () => {
  const fx = makeFixture()
  try {
    const planned = await seedPlannedOwnerResume(fx)
    const beforeFenceCount = fx.events().filter(e => e.kind === 'delivery_started').length
    assert.equal(beforeFenceCount, 1, 'only generation-1 delivery_started exists prior to resume')

    await Promise.all([fx.engine.reconcileOnce(), fx.engine.reconcileOnce()])
    assert.equal(fx.calls.delivers.length, 1, 'concurrent owner-resume must dispatch at most once')
    assert.equal(fx.calls.fenceSnapshots[0].requestId, planned.attemptId)
    assert.equal(fx.calls.fenceSnapshots[0].deliveryStartedCount, 2, 'generation-2 delivery_started must be durable before Router call')
    assert.equal(fx.calls.fenceSnapshots[0].runDeliveredCount, 1, 'generation-2 run_delivered must not precede Router call')
    assert.equal(fx.ledger.get(VISIT).phase, 'run_delivered')
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 2)
  } finally {
    fx.cleanup()
  }
})

test('Entry 2 (ownerResume): append failure on delivery_started yields 0 Router calls and keeps planned attempt', async () => {
  const fx = makeFixture()
  try {
    await seedPlannedOwnerResume(fx)
    fx.state.failFenceAppend = true
    await fx.engine.reconcileOnce()
    assert.equal(fx.calls.delivers.length, 0, 'Router must not be called when owner-resume fence append fails')
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 1, 'no generation-2 delivery_started written')
  } finally {
    fx.cleanup()
  }
})

test('Entry 2 (ownerResume): post-fence deliverRun throw or rejection never blind-retries (even on pre-exec code)', async () => {
  let calls = 0
  const fx = makeFixture({
    deliverRun: async () => {
      calls += 1
      throw new Error('owner_resume_lost_ack')
    },
  })
  try {
    await seedPlannedOwnerResume(fx)
    await fx.engine.reconcileOnce()
    assert.equal(calls, 1)
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 2)
    assert.equal(fx.ledger.get(VISIT).state, 'NEEDS_REVIEW')
    assert.equal(fx.ledger.get(VISIT).phase, 'delivery_failed')

    await fx.engine.reconcileOnce()
    assert.equal(calls, 1, 'owner-resume post-fence throw must never re-dispatch')
  } finally {
    fx.cleanup()
  }

  let preExecCalls = 0
  const fx2 = makeFixture({
    deliverRun: async () => {
      preExecCalls += 1
      return { ok: false, code: 'AGENT_PROCESS_TURN_FENCED' }
    },
  })
  try {
    await seedPlannedOwnerResume(fx2)
    await fx2.engine.reconcileOnce()
    assert.equal(preExecCalls, 1, 'ownerResume must never rewind even on pre-exec code')
    assert.equal(fx2.ledger.get(VISIT).phase, 'delivery_failed')
  } finally {
    fx2.cleanup()
  }
})

// ── Entry 3: recovery/operation.js (recoverAttempt) ────────────────────────

test('Entry 3 (blockedRecovery): WAL fence is durable on disk before deliverRun; concurrent recover dispatches once', async () => {
  const fx = makeFixture({ resolveOk: false })
  try {
    const blocked = await fx.engine.admitDueIntent(dueIntent())
    assert.equal(blocked.action, 'blocked')
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 0)

    fx.state.resolveOk = true
    const [r1, r2] = await Promise.all([
      fx.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: AUTHORITY }),
      fx.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: AUTHORITY }),
    ])
    const outcomes = [r1.outcome, r2.outcome].sort()
    assert.deepEqual(outcomes, ['RECOVERED_RUN_ADMITTED', 'RECOVERY_INAPPLICABLE'])
    assert.equal(fx.calls.delivers.length, 1, 'concurrent recovery must dispatch at most once')
    assert.equal(fx.calls.fenceSnapshots[0].requestId, attemptIdFor(VISIT, 1))
    assert.equal(fx.calls.fenceSnapshots[0].deliveryStartedCount, 1, 'delivery_started must be durable before Router call')
    assert.equal(fx.calls.fenceSnapshots[0].runDeliveredCount, 0, 'run_delivered must not precede Router call')
    assert.ok(fx.calls.fenceSnapshots[0].kinds.includes('recovery_authorized'))
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 1)
  } finally {
    fx.cleanup()
  }
})

test('Entry 3 (blockedRecovery): append failure on delivery_started yields 0 Router calls', async () => {
  const fx = makeFixture({ resolveOk: false })
  try {
    await fx.engine.admitDueIntent(dueIntent())
    fx.state.resolveOk = true
    fx.state.failFenceAppend = true

    const res = await fx.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: AUTHORITY })
    assert.equal(res.outcome, 'RECOVERY_INAPPLICABLE')
    assert.equal(fx.calls.delivers.length, 0, 'Router must not be called when recovery fence append fails')
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 0)
  } finally {
    fx.cleanup()
  }
})

test('Entry 3 (blockedRecovery): post-fence deliverRun throw leaves durable fence; no entry may re-dispatch', async () => {
  let calls = 0
  const fx = makeFixture({
    resolveOk: false,
    deliverRun: async () => {
      calls += 1
      throw new Error('recovery_lost_ack')
    },
  })
  try {
    await fx.engine.admitDueIntent(dueIntent())
    fx.state.resolveOk = true

    const first = await fx.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: AUTHORITY })
    assert.equal(first.outcome, 'RECOVERY_INAPPLICABLE')
    assert.equal(calls, 1)
    assert.equal(fx.events().filter(e => e.kind === 'delivery_started').length, 1)
    assert.equal(fx.ledger.get(VISIT).phase, 'delivery_started')

    // Second recovery must see delivery_domain:delivery_started and refuse with 0 calls.
    const second = await fx.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: AUTHORITY })
    assert.equal(second.outcome, 'RECOVERY_INAPPLICABLE')
    assert.equal(second.evidenceClass, 'delivery_domain:delivery_started')
    // Re-admission must refuse.
    const admit = await fx.engine.admitDueIntent(dueIntent())
    assert.equal(admit.action, 'already_attempted')
    // Reconcile must settle as delivery_unverified NEEDS_REVIEW with 0 additional calls.
    const rec = await fx.engine.reconcileOnce()
    assert.deepEqual(rec.needsReview, [VISIT])
    assert.equal(fx.ledger.get(VISIT).state, 'NEEDS_REVIEW')
    assert.equal(fx.ledger.get(VISIT).judgment, 'delivery_unverified')
    assert.equal(calls, 1, 'post-fence crash in recovery must never re-dispatch')
  } finally {
    fx.cleanup()
  }
})

test('Entry 3 (blockedRecovery): pre-exec rejection code never rewinds in recovery path', async () => {
  let calls = 0
  const fx = makeFixture({
    resolveOk: false,
    deliverRun: async () => {
      calls += 1
      return { ok: false, code: 'AGENT_PROCESS_TURN_FENCED' }
    },
  })
  try {
    await fx.engine.admitDueIntent(dueIntent())
    fx.state.resolveOk = true
    const res = await fx.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: AUTHORITY })
    assert.equal(res.outcome, 'DELIVERY_REJECTED:AGENT_PROCESS_TURN_FENCED')
    assert.equal(calls, 1, 'blockedRecovery must never rewind even on pre-exec code')
    assert.equal(fx.ledger.get(VISIT).phase, 'delivery_failed')
  } finally {
    fx.cleanup()
  }
})

test('Differential check: classifyDeliveryFailure matches Lean closed allowlist', () => {
  const expected = {
    AGENT_PROCESS_TURN_FENCED: 'trusted_not_executed',
    AGENT_PROCESS_RECOVERY_STARTUP_BLOCKED: 'trusted_not_executed',
    credential_unavailable: 'trusted_not_executed',
    http_5xx: 'effect_unknown',
    timeout: 'effect_unknown',
    transport_failure: 'effect_unknown',
    AGENT_DISABLED: 'effect_unknown',
    engine_error: 'effect_unknown',
  }
  for (const [code, cls] of Object.entries(expected)) {
    const actual = classifyDeliveryFailure({ phase: 'delivery_failed', reason: `delivery_rejected:${code}` })
    assert.equal(actual, cls, `classification mismatch for ${code}`)
  }
})
