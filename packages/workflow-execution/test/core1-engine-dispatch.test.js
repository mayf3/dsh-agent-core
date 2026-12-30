/**
 * CORE-1 engine-level control: the pre-delivery WAL fence through the real
 * dispatch path (CTR-WAE-012/013; WEC5 ACC-WEC4-005 crash boundaries).
 *
 * These tests drive `engine.admitDueIntent` — never the ledger helpers the
 * engine would call itself — so the fence order is observed where production
 * enters it:
 *   1. a normal dispatch reaches Router exactly once, and at Router call time
 *      the persisted ledger already carries delivery_started for the same
 *      attempt and no run_delivered yet;
 *   2. a failing durable append for delivery_started keeps the attempt and its
 *      obligation, and Router is never called (zero dispatch).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendFileSync as realAppendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ExecutionLedger } from '../src/ledger.js'
import { createWorkflowExecutionEngine } from '../src/engine.js'

const VISIT = '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11'
const INTENT = '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33'
const INSTANCE = '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55'
const OWNER = '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66'
const AGENT = 'agt_target-agent'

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

function ledgerEvents(dir) {
  const file = join(dir, 'attempts.jsonl')
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function engineFor(ledger, deliverRun, assignmentProfile, canStartAssignment) {
  return createWorkflowExecutionEngine({
    ledger,
    clock: () => 1_000,
    fetchDuePage: async () => ({ ok: true, items: [dueIntent()] }),
    resolvePrincipalToAgent: async () => ({ ok: true, agentId: AGENT }),
    deliverRun, assignmentProfile, canStartAssignment,
    getTurnReconciliation: () => ({ state: 'settled' }),
    readInstanceDetail: async () => ({ ok: true, body: { visibility: 'full', detail: {
      instance: { workflow_instance_id: INSTANCE, workflow_state_version: 1, is_terminal: false },
      current_node_visit_id: VISIT,
      current_visit: { node_visit_id: VISIT, workflow_instance_id: INSTANCE, assignee_principal_id: OWNER },
    } } }),
    log: {},
  })
}

test('CORE-1 engine: WAL fence is durable before Router and the delivery is recorded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wfe-core1-engine-'))
  try {
    const ledger = new ExecutionLedger({ dir, clock: () => 1_000 })
    let calls = 0
    let fenceAtCall = null
    const engine = engineFor(ledger, async ({ requestId }) => {
      calls += 1
      // Read the persisted bytes at invocation time: this is the observation
      // that the write-ahead fence already happened for this attempt.
      const events = ledgerEvents(dir).filter(event => event.nodeVisitId === VISIT)
      fenceAtCall = {
        requestId,
        sawDeliveryStarted: events.some(event => event.kind === 'delivery_started'),
        sawRunDelivered: events.some(event => event.kind === 'run_delivered'),
        kinds: events.map(event => event.kind),
      }
      return { ok: true, sessionId: 'main', reconciliationHandle: 'turn:h1', messageId: 'msg-1' }
    })
    const result = await engine.admitDueIntent(dueIntent())
    assert.equal(calls, 1, 'Router must be invoked exactly once on the normal path')
    assert.equal(result.action, 'admitted')
    assert.equal(fenceAtCall.requestId, result.attemptId)
    assert.deepEqual(fenceAtCall.kinds, ['attempt_planned', 'delivery_started'])
    assert.equal(fenceAtCall.sawDeliveryStarted, true)
    assert.equal(fenceAtCall.sawRunDelivered, false)
    const current = ledger.get(VISIT)
    assert.equal(current.phase, 'run_delivered')
    assert.equal(current.attemptId, result.attemptId)
    assert.equal(current.delivered.messageId, 'msg-1')
    const kinds = ledgerEvents(dir).filter(event => event.nodeVisitId === VISIT).map(event => event.kind)
    assert.deepEqual(kinds, ['attempt_planned', 'delivery_started', 'run_delivered'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CORE-1 engine: a failed durable append keeps the obligation and dispatches zero times', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wfe-core1-engine-fail-'))
  try {
    const ledger = new ExecutionLedger({
      dir,
      clock: () => 1_000,
      io: {
        appendFileSync: (file, data) => {
          if (String(data).includes('"kind":"delivery_started"')) {
            const error = new Error('injected_append_failure')
            error.code = 'EIO'
            throw error
          }
          return realAppendFileSync(file, data)
        },
      },
    })
    let calls = 0
    const engine = engineFor(ledger, async () => {
      calls += 1
      return { ok: true, sessionId: 'main', reconciliationHandle: 'turn:h1', messageId: 'msg-1' }
    })
    const result = await engine.admitDueIntent(dueIntent())
    assert.equal(calls, 0, 'Router must not be called when the fence append fails')
    assert.equal(result.action, 'needs_review')
    assert.match(result.reason, /EIO|injected_append_failure/)
    const events = ledgerEvents(dir).filter(event => event.nodeVisitId === VISIT)
    const kinds = events.map(event => event.kind)
    assert.ok(kinds.includes('attempt_planned'), 'the minted attempt must remain')
    assert.ok(!kinds.includes('delivery_started'), 'no fence may be persisted')
    assert.ok(!kinds.includes('run_delivered'), 'no delivery may be recorded')
    const current = ledger.get(VISIT)
    // The engine records the refusal as an explicit delivery_failed fact. The
    // fence was never persisted (deliveryStartedAtMs stays undefined) and the
    // attempt/obligation remain visible as NEEDS_REVIEW instead of being lost.
    assert.equal(current.state, 'NEEDS_REVIEW')
    assert.equal(current.phase, 'delivery_failed')
    assert.equal(current.deliveryStartedAtMs, undefined)
    assert.equal(current.delivered, undefined)
    assert.ok(kinds.includes('delivery_failed'))
    assert.ok(!kinds.includes('delivery_started'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CORE-1 engine: a failed directory sync before the fence dispatches zero times', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wfe-core1-engine-sync-'))
  try {
    let failSync = false
    const ledger = new ExecutionLedger({
      dir,
      clock: () => 1_000,
      io: {
        syncDirectorySync: () => {
          if (!failSync) return
          const error = new Error('injected_sync_failure')
          error.code = 'EIO'
          throw error
        },
      },
    })
    failSync = true
    let calls = 0
    const engine = engineFor(ledger, async () => {
      calls += 1
      return { ok: true, sessionId: 'main', reconciliationHandle: 'turn:h1', messageId: 'msg-1' }
    })
    // Admission-time publication sync failure propagates to the caller (the
    // engine does not swallow a failed durable write). Router is still zero;
    // the minted attempt bytes remain for replay and no fence/delivery exists.
    await assert.rejects(engine.admitDueIntent(dueIntent()), /injected_sync_failure/)
    assert.equal(calls, 0, 'Router must not be called when the fence publication sync fails')
    const kinds = ledgerEvents(dir).filter(event => event.nodeVisitId === VISIT).map(event => event.kind)
    assert.ok(kinds.includes('attempt_planned'), 'the minted attempt bytes must remain for replay')
    assert.ok(!kinds.includes('delivery_started'), 'no fence may be recorded as durable')
    assert.ok(!kinds.includes('run_delivered'), 'no delivery may be recorded')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('binding is checked under admission and reaches only the matching send, persisting on replay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wfe-bound-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledger = new ExecutionLedger({ dir, clock: () => 1000 })
  const stamp = 'b'.repeat(64)
  let current = false, idle = false, count = 0, observed
  const profile = {
    select: ({ agentId, stateVersion }) => agentId === AGENT && stateVersion === 1 ? stamp : undefined,
    current: a => current && a.stamp === stamp && a.generation === 1,
  }
  const engine = engineFor(ledger, async (req, binding) => {
    count++
    observed = { req, binding, plan: ledgerEvents(dir)[0] }
    return { ok: true, sessionId: 'main', reconciliationHandle: 'turn:t', messageId: 'm' }
  }, profile, id => id === AGENT && idle)
  assert.equal((await engine.admitDueIntent(dueIntent())).action, 'pre_plan_unavailable')
  assert.equal(count, 0)
  current = true
  assert.equal((await engine.admitDueIntent(dueIntent())).action, 'pre_plan_unavailable')
  assert.equal(ledger.get(VISIT), undefined)
  idle = true
  assert.equal((await engine.admitDueIntent(dueIntent())).action, 'admitted')
  assert.equal(count, 1)
  assert.equal(observed.req.assignmentProfile, undefined)
  assert.equal(observed.plan.assignmentProfile, stamp)
  assert.equal(observed.binding.stamp, stamp)
  assert.equal(observed.binding.intent.dispatchIntentId, INTENT)
  assert.equal(observed.binding.stateVersion, 1)
  const reopened = new ExecutionLedger({ dir, clock: () => 1001 })
  await reopened.load()
  assert.equal(reopened.get(VISIT).assignmentProfile, stamp)
})
