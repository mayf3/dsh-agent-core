// Real engine, append/fsync ledger and Router reconciliation store. Only
// synthetic target, Workflow detail and Owner evidence, with no service I/O.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { eventCorrelationMethods } from '../../../../agent-router/src/process/event-correlation.js'
import { spawnMethods } from '../../../../agent-router/src/process/spawn.js'
import { TurnReconciliationStore } from '../../../../agent-router/src/reconciliation/store.js'
import { ExecutionLedger } from '../../../src/ledger.js'
import { readbackIdentity } from '../../../src/recovery/readback-ledger.js'
import { AGENT, T0, barrier, delivered, detail, engine, fixture, intent, ownerEvidence } from '../fixture.js'

async function setup(t, { baseline = true, ordinary = false } = {}) {
  const fx = fixture()
  t.after(fx.cleanup)
  const persistenceFile = join(fx.dir, 'late-router.json')
  const router = new TurnReconciliationStore({ runtimeEpoch: 'late', persistenceFile })
  let handle
  const { attempt } = await fx.writer.beginAttemptIfAbsent(intent(), (a, { recordDeliveryStarted }) => {
    recordDeliveryStarted()
    handle = router.mintTurnExecution({ agentId: AGENT, processGeneration: 1, sessionId: 'main',
      callerCorrelation: { requestId: a.attemptId } })
    router.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'synthetic', deadlineAtWallMs: T0 + 5000 })
    router.markPromptWriteAttempted(handle)
    return { kind: 'run_delivered', agentId: AGENT, requestId: a.attemptId, sessionId: 'main',
      reconciliationHandle: handle, ...(baseline ? { workflowStateVersionAtDispatch: 10 } : {}) }
  }, undefined, async () => ({ preDeliveryWorkflowStateVersion: 7 }))
  const state = { now: T0 + 2000, version: 10, due: false, reads: 0, proofs: 0, offers: 0 }
  const clock = () => state.now
  const open = () => new ExecutionLedger({ dir: fx.dir, clock })
  const current = async () => (await open().snapshotFresh())[0]
  const bytes = () => readFileSync(fx.writer.eventsFile, 'utf8')
  const events = kind => bytes().trim().split('\n').map(JSON.parse).filter(e => e.kind === kind)
  const settle = () => router.settleDirect(handle, { outcome: 'completed',
    outcomeEvidence: 'exact_turn_end_success', terminationEvidence: 'exact_terminal_then_idle' })
  const turn = () => router.getTurnReconciliation(handle)
  function boot(overrides = {}, reader = open()) {
    return engine({ ...fx, reader }, {
      clock, config: { staleNoProgressThresholdMs: 1000, retryDelayMs: 50,
        readbackRetryDelayMs: 10, readbackMaxDelayMs: 20, maxReadbackChecksPerPoll: 1 },
      getTurnReconciliation: id => {
        state.reads += 1
        return router.getTurnReconciliation(id)
      },
      fetchDuePage: async () => {
        state.offers += 1
        return { ok: true, items: state.due ? [intent()] : [] }
      },
      readInstanceDetail: async () => detail(state.version),
      readOwnerAssistanceResumeEvidence: async () => {
        state.proofs += 1
        return { ok: true, evidence: ownerEvidence() }
      },
      ...overrides,
    })
  }
  async function poll(overrides, reader) {
    const h = boot(overrides, reader)
    try {
      const result = await h.engine.pollOnce()
      assert.equal(result.ok, true)
      assert.deepEqual(h.calls.errors, [])
      return { result, sends: h.calls.delivers.length }
    } finally { await h.engine.stop() }
  }
  if (ordinary) return { state, poll, boot, current, events, settle, turn, router, handle }
  assert.equal((await poll()).sends, 0)
  const initial = await current()
  assert.equal(initial.readback.category, baseline ? 'version' : 'baseline')
  assert.equal(initial.readback.nextCheckAtMs, state.now + 10)
  return { state, open, poll, boot, current, bytes, events, settle, turn, attempt, router, handle, persistenceFile }
}

function exitOnly(h) {
  h.router.markOutcomeUnknown(h.handle, { source: 'synthetic_timeout', deadlineAtWallMs: T0 })
  h.router.settleLate(h.handle, { lateOutcome: 'terminated_without_outcome',
    terminationEvidence: 'child_real_exit', exitObserved: true })
  assert.equal(h.turn().snapshot.settlementResult, 'terminated_without_outcome')
}

for (const signal of [false, true]) {
  test('ordinary ' + (signal ? 'callback' : 'poll') + ': exit alone can never spend a retry', async t => {
    const h = await setup(t, { ordinary: true })
    if (signal) {
      const runner = h.boot({ onTurnReconciled: fn => h.router.onTurnReconciled(fn) })
      runner.engine.start({ periodic: false, catchup: false })
      exitOnly(h)
      await runner.engine.stop()
      assert.deepEqual(runner.calls.errors, [])
      assert.deepEqual(runner.calls.delivers, [])
    } else {
      exitOnly(h)
      assert.equal((await h.poll()).sends, 0)
    }
    assert.equal((await h.current()).judgment, 'run_outcome_unknown')
    h.state.now += 60_000
    h.state.due = true
    assert.equal((await h.poll()).sends, 0)
    assert.equal(h.events('attempt_planned').length, 1)
  })
}

test('ordinary poll: authoritative visit change outweighs an inconclusive exit', async t => {
  const h = await setup(t, { ordinary: true })
  exitOnly(h)
  const read = detail()
  read.body.visibility = 'historical_participant'
  delete read.body.detail.current_node_visit_id
  delete read.body.detail.current_visit
  assert.equal((await h.poll({ readInstanceDetail: async () => read })).sends, 0)
  assert.equal((await h.current()).judgment, 'business_commitment_observed')
})

test('ordinary poll cannot use a receipt that changed while reading the visit', async t => {
  const h = await setup(t, { ordinary: true })
  h.settle()
  let count = 0
  const checked = await h.poll({ getTurnReconciliation() {
    const fact = structuredClone(h.turn())
    if (++count > 1) Object.assign(fact.snapshot, { outcome: 'failed', settlementResult: 'failed',
      outcomeEvidence: 'exact_turn_end_failure' })
    return fact
  } })
  assert.equal(checked.sends, 0)
  assert.equal((await h.current()).judgment, 'run_outcome_unknown')
})

test('late Router completion on version debt reaches only the independent Owner gate after WAL reopen', async t => {
  const h = await setup(t)
  const s = h.state
  const before = h.bytes()
  const firstReads = s.reads
  h.settle()
  const protectedBytes = readFileSync(h.persistenceFile)
  s.version = 12
  s.now += 9
  assert.equal((await h.poll()).sends, 0)
  assert.equal(s.reads, firstReads)
  assert.equal(h.bytes(), before)
  s.now += 1
  assert.equal((await h.poll()).sends, 0)
  const review = await h.current()
  assert.equal(review.judgment, 'run_ended_no_submission')
  assert.equal(review.state, 'NEEDS_REVIEW')
  assert.equal(review.attemptId, h.attempt.attemptId)
  assert.equal(review.preDeliveryWorkflowStateVersion, 7)
  assert.equal(review.workflowStateVersionAtDispatch, 10)
  assert.equal(review.readback.observationBaseline.version, 12)
  assert.equal(review.readback.businessOutcome, 'UNKNOWN')
  assert.equal(review.readback.status, 'pending')
  assert.equal(h.events('reconciled').length, 1)
  assert.equal(s.proofs, 0)
  s.due = true
  assert.equal((await h.poll({ readOwnerAssistanceResumeEvidence: async () => ({
    ok: true, evidence: { ...ownerEvidence(), nodeVisitId: ownerEvidence().workflowInstanceId },
  }) })).sends, 0)
  assert.equal((await h.current()).generation, 1)
  assert.equal((await h.poll()).sends, 1)
  const resumed = await h.current()
  assert.equal(resumed.generation, 2)
  assert.equal(resumed.retryReason, 'owner_assistance_resolved')
  assert.equal(resumed.assistanceResume.assistanceCaseId, ownerEvidence().assistanceCaseId)
  assert.ok(s.proofs > 0)
  assert.equal(h.events('stale_superseded').length, 0)
  assert.equal(h.events('delivery_started').length, 2)
  assert.deepEqual(readFileSync(h.persistenceFile), protectedBytes)
})

// Invoke the production state transitions on an isolated Router store.
// The process, parser observations and registry are synthetic. No child runs.
for (const [outcome, exit] of [
  ['completed', false], ['failed', false], ['late_completed', false], ['late_failed', false],
  ['late_completed', true], ['late_failed', true], ['terminated_without_outcome', true],
]) {
  test('Router producer ' + outcome + (exit ? ' at child exit' : ' at idle'), async t => {
    const h = await setup(t)
    const late = outcome.startsWith('late_') || outcome === 'terminated_without_outcome'
    if (late) h.router.markOutcomeUnknown(h.handle, { source: 'synthetic_timeout', deadlineAtWallMs: T0 })
    const record = {
      handle: h.handle, sessionId: 'main', unknownMarked: late, hasOutput: () => false, evidenceSnapshot: () => ({}),
      turnStartObservationSeq: 1, terminalObservationSeq: 2, idleObservationSeq: 3,
      terminalEvent: outcome === 'terminated_without_outcome' ? null : {},
      terminalReason: outcome.endsWith('failed') ? { kind: 'error', error: 'synthetic' } : { kind: 'completed' },
    }
    const proc = {
      store: h.router, agentId: AGENT, status: { main: 'idle' }, executions: new Map([[h.handle, record]]),
      releaseFence: id => h.router.markFenceCleared(id), finishExecution() {},
      transition() {}, rejectAllPending() {}, replayExecutionFromWatermark() {},
    }
    if (exit) spawnMethods.onChildExit.call(proc, 0, null)
    else eventCorrelationMethods.trySettleExecution.call(proc, record)
    const snapshot = h.turn().snapshot
    assert.equal(snapshot.settlementResult, outcome)
    assert.equal(snapshot.terminationEvidence, exit ? 'child_real_exit' : 'exact_terminal_then_idle')
    const before = readFileSync(h.persistenceFile)
    h.state.now += 10
    assert.equal((await h.poll()).sends, 0)
    const after = await h.current()
    assert.equal(after.state, outcome === 'terminated_without_outcome' ? 'ACTIVE' : 'NEEDS_REVIEW')
    assert.equal(after.readback.businessOutcome, 'UNKNOWN')
    assert.equal(after.readback.status, 'pending')
    assert.deepEqual(readFileSync(h.persistenceFile), before)
    assert.equal(h.events('delivery_started').length, 1)
  })
}

test('fresh end signal can spend only the first observation, with no due sweep or extra delivery', async t => {
  const h = await setup(t)
  const runner = h.boot({ onTurnReconciled: fn => h.router.onTurnReconciled(fn) })
  const offers = h.state.offers
  runner.engine.start({ periodic: false, catchup: false })
  h.settle()
  await runner.engine.stop()
  const current = await h.current()
  assert.equal(current.judgment, 'run_ended_no_submission')
  assert.equal(current.readback.businessOutcome, 'UNKNOWN')
  assert.equal(current.readback.status, 'pending')
  assert.equal(h.state.offers, offers)
  assert.deepEqual(runner.calls.delivers, [])
  assert.deepEqual(runner.calls.errors, [])
})

test('a signal cannot bypass a failed observation deadline', async t => {
  const h = await setup(t)
  h.state.now += 10
  await h.poll({ readInstanceDetail: async () => ({ ok: false, code: '503' }) })
  const before = h.bytes()
  const due = (await h.current()).readback.nextCheckAtMs
  const runner = h.boot({ onTurnReconciled: fn => h.router.onTurnReconciled(fn) })
  runner.engine.start({ periodic: false, catchup: false })
  h.settle()
  await runner.engine.stop()
  assert.equal(h.bytes(), before)
  assert.equal(due, h.state.now + 20)
  h.state.now = due
  assert.equal((await h.poll()).sends, 0)
  assert.equal((await h.current()).judgment, 'run_ended_no_submission')
})

test('missing dispatch baseline keeps B4 read-only even when the turn ended', async t => {
  const h = await setup(t, { baseline: false })
  h.settle()
  h.state.now += 10
  await h.poll()
  const after = await h.current()
  assert.equal(after.state, 'ACTIVE')
  assert.equal(after.workflowStateVersionAtDispatch, undefined)
  assert.equal(after.readback.category, 'baseline')
  assert.equal(after.readback.businessOutcome, 'UNKNOWN')
  assert.equal(h.events('reconciled').length, 0)
})

test('a later readback revision wins between the two committed ledger operations', async t => {
  const h = await setup(t)
  h.settle()
  h.state.now += 10
  const reader = h.open()
  const append = reader.recordReconciled.bind(reader)
  let refused
  reader.recordReconciled = async input => {
    const latest = await h.current()
    assert.equal(input.expectedReadbackRevision, latest.readback.revision)
    const newer = await h.open().recordReadback({ ...readbackIdentity(latest), category: 'version',
      result: 'unavailable', reason: 'target_identity_unavailable', failures: 1,
      observedAtMs: h.state.now, retryDelayMs: 20 })
    assert.equal(newer.committed, true)
    refused = await append(input)
    return refused
  }
  assert.equal((await h.poll({}, reader)).sends, 0)
  assert.equal(refused?.committed, false)
  assert.equal(refused.cause, 'attempt_changed')
  const pending = await h.current()
  assert.equal(pending.state, 'ACTIVE')
  assert.equal(pending.readback.lastResult, 'unavailable')
  assert.equal(h.events('reconciled').length, 0)
  h.state.now = pending.readback.nextCheckAtMs
  await h.poll()
  assert.equal((await h.current()).judgment, 'run_ended_no_submission')
})

test('interruption after readback fsync retains the next check across WAL reopen', async t => {
  const h = await setup(t)
  h.settle()
  h.state.now += 10
  const reader = h.open()
  reader.recordReconciled = async () => { throw new Error('interrupted after readback') }
  const run = h.boot({}, reader)
  const summary = await run.engine.reconcileOnce()
  await run.engine.stop()
  assert.equal(summary.readbacks[0].isolated, true)
  assert.match(summary.readbacks[0].error, /interrupted after readback/)
  const pending = await h.current()
  assert.equal(pending.state, 'ACTIVE')
  assert.equal(pending.readback.lastResult, 'still_current')
  assert.equal(pending.readback.nextCheckAtMs, h.state.now + 10)
  const before = h.bytes()
  await h.poll()
  assert.equal(h.bytes(), before)
  h.state.now = pending.readback.nextCheckAtMs
  await h.poll()
  assert.equal((await h.current()).judgment, 'run_ended_no_submission')
  assert.equal(h.events('delivery_started').length, 1)
  assert.equal(h.events('reconciled').length, 1)
  assert.ok(h.bytes().startsWith(before))
})

test('two readers overlap, only the winning read revision can land an end verdict', async t => {
  const h = await setup(t)
  h.settle()
  h.state.now += 10
  const gate = barrier(detail(10))
  const slow = h.poll({ readInstanceDetail: gate.call })
  await gate.arrived
  try {
    assert.equal((await h.poll()).sends, 0)
  } finally { gate.release() }
  assert.equal((await slow).sends, 0)
  assert.equal((await h.current()).judgment, 'run_ended_no_submission')
  assert.equal(h.events('readback_checked').length, 2)
  assert.equal(h.events('reconciled').length, 1)
})

test('a turn ending inside the detail read requires a later read', async t => {
  const h = await setup(t)
  h.state.now += 10
  await h.poll({ readInstanceDetail: async () => {
    h.settle()
    return detail(10)
  } })
  const current = await h.current()
  assert.equal(current.state, 'ACTIVE')
  assert.equal(current.readback.lastResult, 'still_current')
  h.state.now = current.readback.nextCheckAtMs
  await h.poll()
  assert.equal((await h.current()).judgment, 'run_ended_no_submission')
})

for (const [name, override] of [
  ['another turn request', h => ({ getTurnReconciliation: () => {
    const result = h.turn()
    result.snapshot.callerCorrelation.requestId = 'wfeat-000000000000000000000000'
    return result
  } })],
  ['lost handle', () => ({ getTurnReconciliation: () => ({ state: 'restart_lost' }) })],
  ['source read rejected', () => ({ readInstanceDetail: async () => ({ ok: false, code: '403' }) })],
  ['reassigned principal', () => ({ resolvePrincipalToAgent: async () => ({ ok: true, agentId: 'agt_other' }) })],
  ['missing activation', () => ({ readInstanceDetail: async () => {
    const read = detail(12)
    delete read.body.detail.current_visit.node_visit_id
    return read
  } })],
  ['fence changed during read', h => {
    let reads = 0
    return { getTurnReconciliation: () => {
      const result = h.turn()
      if (++reads > 1) result.snapshot.fenceState = 'active'
      return result
    } }
  }],
]) {
  test('late version check keeps responsibility and never replays on ' + name, async t => {
    const h = await setup(t)
    h.settle()
    h.state.now += 10
    h.state.due = true
    const injected = override(h)
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await h.poll(injected)).sends, 0)
      const current = await h.current()
      assert.equal(current.state, 'ACTIVE')
      assert.equal(current.readback.businessOutcome, 'UNKNOWN')
      assert.equal(current.readback.status, 'pending')
      assert.ok(current.readback.nextCheckAtMs > h.state.now)
      assert.ok(current.readback.nextCheckAtMs <= h.state.now + 20)
      h.state.now = current.readback.nextCheckAtMs
    }
    assert.equal(h.state.proofs, 0)
    assert.equal(h.events('reconciled').length, 0)
    assert.equal(h.events('delivery_started').length, 1)
  })
}

test('fresh revision zero is an expectation, not an absent guard after another writer registers revision one', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const attempt = await delivered(fx.writer)
  const original = readbackIdentity(attempt)
  assert.equal(original.expectedReadbackRevision, 0)
  const next = await fx.reader.recordReadback({ ...original, category: 'version',
    result: 'scheduled', reason: 'version_changed_recheck_required', failures: 0,
    observedAtMs: T0, retryDelayMs: 10 })
  assert.equal(next.attempt.readback.revision, 1)
  const before = readFileSync(fx.writer.eventsFile)
  for (const revision of [0, -1, 0.5, '1']) {
    const old = await fx.writer.recordReconciled({ ...original, expectedReadbackRevision: revision,
      verdict: 'NEEDS_REVIEW', judgment: 'run_ended_no_submission', reason: 'stale readback' })
    assert.equal(old.committed, false)
    assert.equal(old.cause, 'attempt_changed')
  }
  assert.deepEqual(readFileSync(fx.writer.eventsFile), before)
  assert.equal((await fx.writer.snapshotFresh())[0].state, 'ACTIVE')
})

for (const [label, change] of [
  ['empty snapshot', () => ({ state: 'settled', snapshot: {} })],
  ['no outcome at exit', r => {
    Object.assign(r.snapshot, { outcome: null, settlementResult: null, outcomeEvidence: null,
      terminationEvidence: 'child_real_exit', exitObservedAt: T0 })
  }],
  ['RPC failure without termination', r => {
    Object.assign(r.snapshot, { outcome: 'failed', settlementResult: 'failed',
      outcomeEvidence: 'rpc_error_response', terminationEvidence: null })
  }],
  ['missing termination', r => { r.snapshot.terminationEvidence = null }],
  ['unverified termination', r => { r.snapshot.terminationEvidence = 'exact_started_then_idle' }],
  ['opposite evidence', r => { r.snapshot.outcomeEvidence = 'exact_turn_end_failure' }],
  ['inconsistent result', r => { r.snapshot.settlementResult = 'failed' }],
  ['duplicate outcomes', r => { r.snapshot.lateOutcome = 'completed' }],
  ['wrong process', r => { r.snapshot.processGeneration += 1 }],
  ['wrong epoch', r => { r.snapshot.runtimeEpoch = 'changed' }],
  ['outcome changed between checks', (r, n) => {
    if (n > 1) Object.assign(r.snapshot, { outcome: 'failed', settlementResult: 'failed',
      outcomeEvidence: 'exact_turn_end_failure' })
  }],
  ['modern handle without snapshot', () => ({ state: 'settled' })],
  ['state-only downgrade', (r, n) => n > 1 ? { state: 'settled' } : r],
]) {
  test('reject Router evidence: ' + label, async t => {
    const h = await setup(t)
    h.settle()
    h.state.version = 12
    h.state.now += 10
    let calls = 0
    const getTurnReconciliation = () => {
      const fact = h.turn()
      return change(fact, ++calls) ?? fact
    }
    await h.poll({ getTurnReconciliation })
    const after = await h.current()
    assert.equal(after.state, 'ACTIVE')
    assert.equal(after.readback.businessOutcome, 'UNKNOWN')
    assert.equal(after.readback.status, 'pending')
    assert.equal(h.events('reconciled').length, 0)
    h.state.due = true
    assert.equal((await h.poll({ getTurnReconciliation })).sends, 0)
    assert.equal(h.state.proofs, 0)
  })
}

test('only legacy stored handles allow state alone, and the exported poll guard checks real identity', async t => {
  const { positiveSettlement, settlementKey } = await import('../../../src/recovery/late-settlement.js')
  const h = await setup(t)
  h.settle()
  const a = await h.current()
  const receipt = h.turn()
  assert.equal(positiveSettlement(a, receipt), true)
  const key = settlementKey(a, receipt)
  receipt.snapshot.audit.push({ kind: 'diagnostic' })
  assert.equal(settlementKey(a, receipt), key)
  receipt.snapshot.outcome = 'failed'
  receipt.snapshot.outcomeEvidence = 'exact_turn_end_failure'
  receipt.snapshot.settlementResult = 'failed'
  assert.equal(positiveSettlement(a, receipt), true)
  assert.notEqual(settlementKey(a, receipt), key)
  const legacy = { ...a, delivered: { ...a.delivered, reconciliationHandle: 'original' } }
  assert.equal(positiveSettlement(legacy, { state: 'settled' }), true)
  assert.equal(positiveSettlement(legacy, { state: 'settled', snapshot: {} }), false)
  assert.equal(positiveSettlement(legacy, { state: 'settled', handle: 'elsewhere' }), false)
  assert.equal(positiveSettlement(a, { state: 'settled' }), false)
  for (const handle of [undefined, '', 'turn:late:a0:g1:s1', 'turn:late:a1:gX:s1']) {
    const invalid = { ...a, delivered: { ...a.delivered, reconciliationHandle: handle } }
    assert.equal(positiveSettlement(invalid, { state: 'settled' }), false)
  }
})
