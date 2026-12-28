// Direct product calls and native ledger replay. Only remote peers are synthetic.
import { ownerCase } from '../../../test-support/owner-case.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ExecutionLedger } from '../../../src/ledger.js'
import { issuedDelivery } from './issued-delivery.mjs'
import {
  AGENT, INSTANCE, OWNER, VISIT, INTENT, T0, advance, assertUnchanged,
  delivered, detail, engine, fixture, intent, runEnded, snapshot,
} from '../fixture.js'

function scenario(t, options) {
  const fx = fixture(options)
  t.after(fx.cleanup)
  return fx
}

function moved() {
  const read = detail(8)
  const d = read.body.detail
  d.current_node_visit_id = INTENT
  d.current_visit.node_visit_id = INTENT
  d.current_visit.assignee_principal_id = INSTANCE
  return read
}

for (const [label, mutate] of [
  ['foreign instance', d => { d.instance.workflow_instance_id = OWNER }],
  ['absent instance', d => { delete d.instance.workflow_instance_id }],
  ['contradictory nested instance', d => { d.current_visit.workflow_instance_id = OWNER }],
  ['contradictory nested visit', d => { d.current_visit.node_visit_id = VISIT }],
]) {
  test('settlement ignores ' + label + ' and schedules original readback', async t => {
    const fx = scenario(t)
    const a = await delivered(fx.writer)
    const foreign = moved()
    mutate(foreign.body.detail)
    const runner = engine(fx, { readInstanceDetail: async () => foreign })
    const pass = await runner.engine.pollOnce()
    assert.deepEqual(pass.reconciled.settled, [])
    assert.deepEqual(runner.calls.errors, [])
    assert.deepEqual(runner.calls.delivers, [])
    const [b] = await new ExecutionLedger({ dir: fx.dir }).snapshotFresh()
    assert.equal(b.attemptId, a.attemptId)
    assert.equal(b.judgment, 'settle_check_unavailable')
    assert.equal(b.readback.status, 'pending')
    assert.equal(b.readback.category, 'settlement')
    assert.equal(b.readback.businessOutcome, 'UNKNOWN')
    const restarted = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + 31_000 })
    const second = engine({ ...fx, age: 31_000, reader: restarted }, { readInstanceDetail: async () => moved() })
    await second.engine.pollOnce()
    const [c] = await restarted.snapshotFresh()
    assert.equal(c.readback.status, 'closed')
    assert.equal(c.readback.completedByThisRun, false)
    assert.equal(c.readback.businessOutcome, 'UNKNOWN')
    assert.deepEqual(second.calls.delivers, [])
  })
}

test('historical visibility cannot settle another workflow', async t => {
  const fx = scenario(t)
  await delivered(fx.writer)
  const runner = engine(fx, {
    readInstanceDetail: async () => ({ ok: true, body: { visibility: 'historical_participant',
      detail: { instance: { workflow_instance_id: INTENT } } } }),
  })
  assert.deepEqual((await runner.engine.reconcileOnce()).settled, [])
  assert.equal((await fx.reader.snapshotFresh())[0].readback.category, 'settlement')
})

test('foreign detail cannot supply the dispatch baseline', async t => {
  const fx = scenario(t)
  let reads = 0
  const runner = engine(fx, { fetchDuePage: async () => ({ ok: true, items: [intent()] }),
    readInstanceDetail: async () => {
    const sample = detail()
    if (++reads > 2) sample.body.detail.instance.workflow_instance_id = INTENT
    return sample
  } })
  assert.equal((await runner.engine.admitDueIntent(intent())).action, 'admitted')
  assert.equal(runner.calls.delivers.length, 1)
  assert.equal(reads, 3)
  assert.equal((await fx.reader.snapshotFresh())[0].workflowStateVersionAtDispatch, undefined)
})

test('foreign baseline cannot authorize stale supersession or reentry', async t => {
  const fx = scenario(t, { age: 2000 })
  const a = await delivered(fx.writer)
  await runEnded(fx.writer, a)
  const before = await snapshot(fx.writer)
  const runner = engine(fx, { readInstanceDetail: async () => {
    const sample = detail()
    sample.body.detail.instance.workflow_instance_id = INTENT
    return sample
  } })
  assert.deepEqual((await runner.engine.reconcileOnce()).staleReentry, [])
  assert.deepEqual(runner.calls.delivers, [])
  assert.deepEqual(runner.calls.errors, [])
  // The unverifiable read owes another observation of the original attempt.
  // Only this obligation can be appended. No foreign baseline or verdict.
  const after = await snapshot(fx.reader)
  assert.ok(after.bytes.startsWith(before.bytes))
  const appended = after.bytes.slice(before.bytes.length).trim().split('\n')
  assert.equal(appended.length, 1)
  const event = JSON.parse(appended[0])
  assert.equal(event.kind, 'readback_checked')
  assert.equal(event.expectedAttemptId, a.attemptId)
  assert.equal(event.expectedGeneration, a.generation ?? 1)
  assert.equal(event.requestId, a.delivered.requestId)
  assert.equal(event.agentId, AGENT)
  assert.equal(event.result, 'scheduled')
  assert.equal(event.workflowInstanceId, INSTANCE)
  assert.equal(event.nodeVisitId, VISIT)
  assert.equal(event.category, 'version')
  assert.equal(event.reason, 'version_read_unavailable')
  assert.equal(event.observationBaseline, undefined)
  const { readback, ...retained } = after.attempts[0]
  assert.deepEqual([retained], before.attempts)
  assert.equal(after.attempts.length, 1)
  assert.equal(readback.status, 'pending')
  assert.equal(readback.businessOutcome, 'UNKNOWN')
  assert.equal(readback.observationBaseline, undefined)
  assert.deepEqual((await runner.engine.reconcileOnce()).staleReentry, [])
  await assertUnchanged(fx.reader, after)
  assert.deepEqual(runner.calls.delivers, [])
})

function resolution(a) {
  const handle = a.delivered.reconciliationHandle
  return { state: 'settled', handle, snapshot: {
    state: 'settled', handle, turnExecutionId: handle,
    agentId: AGENT, sessionId: 'main', messageId: 'm-original',
    callerCorrelation: { requestId: a.attemptId },
  } }
}

for (const source of ['primary', 'fallback']) {
  for (const [label, change] of [
    ['request', s => { s.callerCorrelation.requestId = 'foreign' }],
    ['agent', s => { s.agentId = 'agt_other' }],
    ['session', s => { s.sessionId = 'another-session' }],
    ['turn', s => { s.turnExecutionId = 'another-turn' }],
    ['scheduler', s => { s.callerCorrelation.occurrenceId = 'another-job' }],
  ]) {
    test(source + ' cannot borrow ' + label + ' evidence', async t => {
      const fx = scenario(t)
      const { receipt } = await issuedDelivery(fx.writer)
      const r = receipt()
      change(r.snapshot)
      const runner = engine(fx, {
        getTurnReconciliation: () => source === 'primary' ? r : { state: 'restart_lost' },
        resolveCallerCorrelation: () => r,
      })
      await runner.engine.pollOnce()
      const [current] = await fx.reader.snapshotFresh()
      assert.equal(current.judgment, 'run_outcome_unknown')
      assert.deepEqual(runner.calls.delivers, [])
      assert.deepEqual(runner.calls.errors, [])
    })
  }
}

test('exact original fallback still permits run-ended diagnosis', async t => {
  const fx = scenario(t)
  const { receipt } = await issuedDelivery(fx.writer)
  const runner = engine(fx, {
    getTurnReconciliation: () => ({ state: 'restart_lost' }),
    resolveCallerCorrelation: receipt,
  })
  await runner.engine.pollOnce()
  assert.equal((await fx.reader.snapshotFresh())[0].judgment, 'run_ended_no_submission')
})

for (const stored of [true, false]) {
  test('incomplete legacy evidence cannot mint a retry, stored handle=' + stored, async t => {
    const fx = scenario(t)
    await fx.writer.beginAttemptIfAbsent(intent(), (a, { recordDeliveryStarted }) => {
      recordDeliveryStarted()
      return { kind: 'run_delivered', requestId: a.attemptId, agentId: AGENT, sessionId: 'main',
        ...(stored ? { reconciliationHandle: 'original' } : {}), workflowStateVersionAtDispatch: 7 }
    }, undefined, () => ({ preDeliveryWorkflowStateVersion: 7 }))
    let clock = T0 + 100
    const runner = engine(fx, {
      clock: () => clock, fetchDuePage: async () => ({ ok: true, items: [intent()] }),
      getTurnReconciliation: () => ({ state: 'settled', snapshot: {} }),
      resolveCallerCorrelation: () => ({ state: 'settled' }),
    })
    await runner.engine.pollOnce()
    clock += 60_000
    await runner.engine.pollOnce()
    await runner.engine.stop()
    const [current] = await fx.reader.snapshotFresh()
    assert.equal(current.judgment, 'run_outcome_unknown')
    assert.equal(current.generation, 1)
    assert.deepEqual(runner.calls.delivers, [])
    assert.deepEqual(runner.calls.errors, [])
  })
}

test('late exact receipt is a read-only observation of the original lost turn', async t => {
  const fx = scenario(t)
  const a = await delivered(fx.writer)
  await engine(fx, { getTurnReconciliation: () => ({ state: 'restart_lost' }) }).engine.pollOnce()
  const before = await snapshot(fx.reader)
  assert.equal(before.attempts[0].judgment, 'run_outcome_unknown')
  const restarted = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + 3_600_001 })
  const late = resolution(a)
  const runner = engine({ ...fx, age: 3_600_001, reader: restarted }, {
    resolveCallerCorrelation: () => late,
    fetchDuePage: async () => ({ ok: true, items: [intent()] }),
  })
  const pass = await runner.engine.pollOnce()
  const [read] = pass.reconciled.deliveryReconciliation
  assert.equal(read.attemptId, a.attemptId)
  assert.equal(read.classification, 'ACCEPTED')
  assert.equal(read.businessOutcome, 'UNKNOWN')
  assert.equal(read.resumeAuthorized, false)
  late.snapshot.sessionId = 'foreign'
  const [conflict] = await runner.engine.reconcileDeliveries()
  assert.equal(conflict.classification, 'UNKNOWN')
  assert.equal(conflict.receipt, undefined)
  await assertUnchanged(restarted, before)
  assert.deepEqual(runner.calls.delivers, [])
})

test('late-generation or duplicate delivery is rejected before append and restart', async t => {
  const fx = scenario(t)
  const a = await delivered(fx.writer)
  const b = await advance(fx.writer, a)
  const before = await snapshot(fx.writer)
  const stale = await fx.reader.recordRunDelivered({ ...a.delivered, nodeVisitId: VISIT })
  assert.equal(stale.committed, false)
  assert.equal(stale.cause, 'delivery_identity_conflict')
  assert.equal(stale.attempt.attemptId, b.attemptId)
  const exact = { ...b.delivered, nodeVisitId: VISIT, workflowStateVersionAtDispatch: 7 }
  const duplicate = await fx.reader.recordRunDelivered(exact)
  assert.equal(duplicate.committed, false)
  assert.equal(duplicate.cause, 'duplicate_delivery')
  assert.deepEqual(duplicate.attempt.delivered, b.delivered)
  const other = await fx.reader.recordRunDelivered({ ...exact, sessionId: 'foreign' })
  assert.equal(other.cause, 'delivery_identity_conflict')
  await assertUnchanged(new ExecutionLedger({ dir: fx.dir }), before)
})

test('request from the wrong generation cannot bind the first receipt', async t => {
  const fx = scenario(t)
  await fx.writer.beginAttemptIfAbsent(intent())
  await fx.writer.recordDeliveryStarted({ nodeVisitId: VISIT })
  const before = await snapshot(fx.writer)
  await assert.rejects(fx.reader.recordRunDelivered({
    nodeVisitId: VISIT, requestId: 'wfeat-000000000000000000000000', agentId: AGENT, sessionId: 'main',
  }), /delivery identity/)
  await assertUnchanged(fx.writer, before)
})

test('late original reads have a fair budget and never rewrite terminal history', async t => {
  const fx = scenario(t)
  let now = T0 + 100
  const seen = []
  for (let i = 1; i <= 5; i++) {
    const nodeVisitId = VISIT.slice(0, -1) + i
    const { attempt } = await fx.writer.beginAttemptIfAbsent({ ...intent(), nodeVisitId },
      async (a, { recordDeliveryStarted }) => {
        recordDeliveryStarted()
        return { kind: 'run_delivered', agentId: AGENT, requestId: a.attemptId, sessionId: 'main' }
      })
    await fx.writer.recordReconciled({ nodeVisitId, expectedAttemptId: attempt.attemptId, expectedGeneration: 1,
      expectedPhase: 'run_delivered', verdict: 'NEEDS_REVIEW', judgment: 'run_outcome_unknown',
      reason: 'fixture lost original turn' })
  }
  const before = await snapshot(fx.writer)
  const runner = engine(fx, {
    clock: () => now,
    config: { maxReadbackChecksPerPoll: 2, readbackRetryDelayMs: 10, readbackMaxDelayMs: 40 },
    resolveCallerCorrelation: ({ requestId }) => {
      seen.push(requestId)
      return { state: 'never_existed' }
    },
  })
  for (const expected of [2, 2, 1, 0]) {
    const pass = await runner.engine.pollOnce()
    assert.equal(pass.reconciled.deliveryReconciliation.length, expected)
  }
  assert.equal(new Set(seen).size, 5)
  now += 40
  assert.equal((await runner.engine.reconcileOnce()).deliveryReconciliation.length, 2)
  assert.deepEqual(seen.slice(-2), seen.slice(0, 2))
  await assertUnchanged(fx.reader, before)
  assert.deepEqual(runner.calls.delivers, [])
})

test('overlapping stale and run-ended scans spend one failed escalation per pass', async t => {
  const fx = scenario(t, { age: 2000, maxAttemptsPerVisit: 1 })
  const a = await delivered(fx.writer)
  await runEnded(fx.writer, a)
  const sent = []
  const svcCase = ownerCase(7)
  const runner = engine(fx, {
    readInstanceDetail: async () => detail(svcCase.version),
    escalateAttemptLimit: async (p, authorize) => {
      sent.push(p.lastAttemptId)
      return sent.length > 1 ? svcCase.open(authorize) : { ok: false, code: 'fixture_unavailable' }
    },
  })
  await runner.engine.reconcileOnce()
  assert.deepEqual(sent, [a.attemptId])
  assert.equal((await fx.reader.snapshotFresh())[0].escalation, undefined)
  await runner.engine.reconcileOnce()
  assert.deepEqual(sent, [a.attemptId, a.attemptId])
  assert.ok((await fx.reader.snapshotFresh())[0].escalation)
  await runner.engine.reconcileOnce()
  assert.equal(sent.length, 2)
})
