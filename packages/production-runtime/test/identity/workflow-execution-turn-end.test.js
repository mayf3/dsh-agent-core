// Real execution WAL, real durable Router receipts. Only the work and Svc
// observations are local inputs. No scheduler or external target is started.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { TurnReconciliationStore } from '../../../agent-router/src/reconciliation/store.js'
import { fixture, engine, intent, detail, AGENT, INSTANCE, VISIT, T0 } from '../../../workflow-execution/test/observation-cas/fixture.js'

const deferred = () => Promise.withResolvers()
const moved = () => ({ ok: true, body: { visibility: 'historical_participant',
  detail: { instance: { workflow_instance_id: INSTANCE } } } })
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await setTimeout(5)
  }
  assert.fail('missing completion readback')
}
function setup(t, read = moved, { accelerated = false, errors = 0 } = {}) {
  const fx = fixture()
  const receipt = new TurnReconciliationStore({ persistenceFile: join(fx.dir, 'turns.json') })
  assert.equal(receipt.startupBlockedReason, null)
  const measured = { pages: 0, source: 0, hints: [], blocked: false, queries: 0, now: T0 + 100 }
  const now = () => accelerated ? Date.now() : measured.now
  if (accelerated) fx.reader.clock = now
  const runner = engine(fx, {
    clock: now,
    ...(accelerated ? { config: { readbackRetryDelayMs: 35, readbackMaxDelayMs: 200 } } : {}),
    fetchDuePage: async () => { measured.pages++; return { ok: true, items: [] } },
    readInstanceDetail: async () => { measured.source++; return read() },
    getTurnReconciliation: h => {
      if (measured.blocked) throw Error('fixture unavailable')
      return receipt.getTurnReconciliation(h)
    },
    resolveCallerCorrelation: q => {
      if (measured.blocked) throw Error('fixture unavailable')
      measured.queries++
      return receipt.resolveCallerCorrelation(q)
    },
    onTurnReconciled: callback => receipt.onTurnReconciled(e => { measured.hints.push(e); callback(e) }),
  })
  const worker = runner.engine
  const start = () => worker.start({ periodic: false, catchup: false })
  const finish = handle => assert.ok(receipt.settleDirect(handle, { outcome: 'completed',
    outcomeEvidence: 'exact_turn_end_success', terminationEvidence: 'exact_terminal_then_idle' }).won)
  const status = async (id = VISIT) => (await fx.reader.snapshotFresh()).find(r => r.nodeVisitId === id)
  const bytes = () => readFileSync(fx.writer.eventsFile, 'utf8')
  async function delivered({ early = false, agent = AGENT, visit = VISIT, lost = false } = {}) {
    let handle
    const { attempt } = await fx.writer.beginAttemptIfAbsent({ ...intent(), nodeVisitId: visit },
      async (a, { recordDeliveryStarted }) => {
        recordDeliveryStarted()
        handle = receipt.mintTurnExecution({ agentId: agent, processGeneration: 1, sessionId: 'main',
          callerCorrelation: { requestId: a.attemptId } })
        receipt.markAdmitted(handle, { eventWatermarkSeq: 4, promptRequestId: 'fixture-prompt',
          deadlineAtWallMs: Date.now() + 60000 })
        receipt.markPromptWriteAttempted(handle)
        receipt.markPromptReceipt(handle, { messageId: 'fixture-message' })
        if (early) { finish(handle); await setImmediate() }
        return { kind: 'run_delivered', agentId: AGENT, requestId: a.attemptId, sessionId: 'main',
          reconciliationHandle: handle, messageId: 'fixture-message', ...(lost ? {} : { workflowStateVersionAtDispatch: 7 }) }
      })
    return { handle, attempt }
  }
  t.after(async () => {
    await worker.stop()
    fx.cleanup()
    assert.equal(receipt.listeners.size, 0)
    assert.equal(measured.pages, 0, 'a completion must never fetch a due page')
    assert.deepEqual(runner.calls.delivers, [])
    assert.equal(runner.calls.errors.length, errors, runner.calls.errors.join(','))
  })
  return { fx, worker, receipt, measured, bytes, status, start, delivered, finish }
}

for (const early of [true, false]) {
  test('last visit closes without another kick, settled '+(early?'inside admission':'after delivery'), async t => {
    const h = setup(t)
    h.start()
    h.start()
    const { handle } = await h.delivered({ early })
    if (!early) h.finish(handle)
    await until(async () => (await h.status()).state === 'SETTLED')
    assert.equal((await h.status()).judgment, 'business_commitment_observed')
    assert.equal(h.measured.hints.length, 1)
    assert.equal(h.measured.source, 1)
    const first = h.bytes()
    for (const fn of h.receipt.listeners) fn(h.measured.hints[0])
    await h.worker.stop()
    assert.equal(h.bytes(), first)
    assert.equal(h.measured.source, 1)
  })
}

test('completed turn without a submission is identified and never admitted by the callback', async t => {
  const h = setup(t, () => detail(7))
  h.start()
  h.finish((await h.delivered()).handle)
  await until(async () => (await h.status()).state === 'NEEDS_REVIEW')
  assert.equal((await h.status()).judgment, 'run_ended_no_submission')
})

test('source read failure remains reviewable and carries no business credit', async t => {
  const h = setup(t, () => ({ ok: false, code: 'unavailable' }))
  h.start()
  h.finish((await h.delivered()).handle)
  await until(async () => (await h.status()).state === 'NEEDS_REVIEW')
  assert.equal((await h.status()).judgment, 'settle_check_unavailable')
})

test('wrong principal on the durable receipt cannot claim a different delivery', async t => {
  const h = setup(t)
  h.start()
  h.finish((await h.delivered({ agent: 'agt_another-agent' })).handle)
  await h.worker.stop()
  assert.equal(h.measured.hints.length, 1)
  assert.equal(h.measured.source, 0)
  assert.equal((await h.status()).state, 'ACTIVE')
})

test('a hint alone cannot prove a terminal turn', async t => {
  const h = setup(t)
  h.start()
  const { handle } = await h.delivered()
  const { snapshot } = h.receipt.getTurnReconciliation(handle)
  for (const fn of h.receipt.listeners) fn({ ...snapshot, state: 'settled' })
  await h.worker.stop()
  assert.equal(h.measured.hints.length, 1)
  assert.equal(h.measured.source, 0)
  assert.equal((await h.status()).state, 'ACTIVE')
})

test('stop joins the in-flight source probe, and a competing terminal WAL fact wins', async t => {
  const wait = deferred()
  const h = setup(t, () => wait.promise)
  h.start()
  const { handle, attempt } = await h.delivered()
  h.finish(handle)
  await until(() => h.measured.source > 0)
  const won = await h.fx.writer.recordReconciled({ nodeVisitId: VISIT, expectedAttemptId: attempt.attemptId,
    expectedGeneration: 1, expectedPhase: 'run_delivered', verdict: 'NEEDS_REVIEW',
    judgment: 'run_outcome_unknown', reason: 'another writer' })
  assert.equal(won.committed, true)
  const saved = h.bytes()
  let done = false
  const stopped = h.worker.stop().then(() => { done = true })
  await setImmediate()
  assert.equal(done, false)
  assert.equal(h.receipt.listeners.size, 0)
  wait.resolve(moved())
  await stopped
  assert.equal(h.bytes(), saved)
})

test('a second visit ending mid-read is drained even when shutdown follows immediately', async t => {
  const wait = deferred()
  const h = setup(t, () => wait.promise)
  const visit = VISIT.slice(0, -1)+'2'
  h.start()
  const a = await h.delivered()
  const b = await h.delivered({ visit })
  h.finish(a.handle)
  await until(() => h.measured.source > 0)
  h.finish(b.handle)
  const closing = h.worker.stop()
  wait.resolve(moved())
  await closing
  assert.equal((await h.status()).state, 'SETTLED')
  assert.equal((await h.status(visit)).state, 'SETTLED')
  assert.equal(h.measured.source, 2)
})

test('startup scan observes a turn that ended while stopped', async t => {
  const h = setup(t)
  h.start()
  const { handle } = await h.delivered()
  await h.worker.stop()
  h.finish(handle)
  assert.equal(h.measured.hints.length, 0)
  h.worker.start({ periodic: false })
  await until(async () => (await h.status()).state === 'SETTLED')
  assert.equal(h.measured.source, 1)
})

test('after two failed Router lookups an existing delivery remains observable, never resent', async t => {
  const h = setup(t)
  const { attempt, handle } = await h.delivered()
  h.finish(handle)
  h.measured.blocked = true
  await h.worker.reconcileOnce()
  assert.equal((await h.status()).judgment, 'delivery_unverified')
  const bytes = h.bytes()
  h.measured.blocked = false
  await h.worker.reconcileOnce()
  assert.equal(h.measured.queries, 0, 'late checks must respect the delay')
  h.measured.now += 300_001
  await h.worker.reconcileOnce()
  assert.equal(h.measured.queries, 1)
  const [fact] = await h.worker.reconcileDeliveries()
  assert.equal(fact.requestId, attempt.attemptId)
  assert.equal(fact.classification, 'ACCEPTED')
  assert.equal(fact.businessOutcome, 'UNKNOWN')
  assert.equal(fact.resumeAuthorized, false)
  assert.equal(h.bytes(), bytes)
})

test('fast completion before dispatch sample: close only the original visit, with no invented baseline', async t => {
  const h = setup(t)
  h.start()
  const { attempt } = await h.delivered({ early: true, lost: true })
  await h.worker.stop()
  const r = await h.status()
  assert.equal(r.state, 'SETTLED')
  assert.equal(r.attemptId, attempt.attemptId)
  assert.equal(r.workflowStateVersionAtDispatch, undefined)
  assert.equal(r.readback.category, 'baseline')
  assert.equal(r.readback.completedByThisRun, false)
  assert.equal(r.readback.businessOutcome, 'UNKNOWN')
  assert.equal(h.measured.source, 1)
})

test('lost Router handle read falls back to the exact stored request', async t => {
  const h = setup(t)
  h.start()
  const { handle } = await h.delivered()
  h.receipt.getTurnReconciliation = () => { throw Error('transient') }
  h.finish(handle)
  await h.worker.stop()
  assert.equal((await h.status()).state, 'SETTLED')
  assert.equal(h.measured.queries, 1)
})

for (const method of ['snapshotFresh', 'recordReconciled']) {
  test('transient ledger failure preserves the observation: '+method, async t => {
    const h = setup(t, moved, { accelerated: true, errors: 1 })
    h.start()
    const { handle } = await h.delivered()
    const original = h.fx.reader[method].bind(h.fx.reader)
    let failed = false
    h.fx.reader[method] = async (...args) => {
      if (failed) return original(...args)
      failed = true
      throw Error('fixture WAL unavailable once')
    }
    h.finish(handle)
    await until(async () => {
      if (!failed) return false
      return (await h.status()).state === 'SETTLED'
    })
    assert.equal(h.measured.hints.length, 1)
    assert.equal(h.bytes().split('"kind":"reconciled"').length - 1, 1)
  })
}

for (const lost of [true, false]) {
  test('temporary source failure has its own due read without a new kick; absent baseline='+lost, async t => {
    let first = true
    const h = setup(t, () => {
      if (!first) return moved()
      first = false
      return { ok: false, code: 'unavailable' }
    }, { accelerated: true })
    h.start()
    const { handle } = await h.delivered({ lost })
    h.finish(handle)
    await until(async () => (await h.status()).readback?.status === 'pending')
    const old = await h.status()
    assert.ok(old.readback.nextCheckAtMs > old.readback.observedAtMs)
    assert.equal(old.readback.businessOutcome, 'UNKNOWN')
    const due = old.readback.nextCheckAtMs
    await until(async () => (await h.status()).state === 'SETTLED')
    const end = await h.status()
    assert.equal(end.readback.completedByThisRun, false)
    assert.ok(end.readback.observedAtMs >= due)
    assert.equal(h.measured.source, 2)
    assert.equal(end.workflowStateVersionAtDispatch, lost ? undefined : 7)
    const bytes = h.bytes()
    await setTimeout(110)
    assert.equal(h.bytes(), bytes)
    assert.equal(h.measured.source, 2)
  })
}

test('stop disarms delayed reads; restart rediscovers durable debt, with no extra delivery', async t => {
  let available = false
  const h = setup(t, () => available ? moved() : { ok: false, code: 'unavailable' }, { accelerated: true })
  h.start()
  h.finish((await h.delivered()).handle)
  await until(async () => (await h.status()).readback?.status === 'pending')
  await h.worker.stop()
  const bytes = h.bytes()
  available = true
  await setTimeout(90)
  assert.equal(h.bytes(), bytes)
  h.worker.start({ periodic: false })
  await until(async () => (await h.status()).state === 'SETTLED')
  assert.equal(h.measured.source, 2)
})

test('a missing initial sample and still-current late reads never confer permission to redeliver', async t => {
  const h = setup(t, () => detail(8), { accelerated: true })
  h.start()
  h.finish((await h.delivered({ lost: true })).handle)
  await until(async () => (await h.status()).readback?.revision >= 2)
  await h.worker.stop()
  const a = await h.status()
  assert.equal(a.workflowStateVersionAtDispatch, undefined)
  assert.equal(a.readback.observationBaseline.version, 8)
  assert.equal(a.readback.status, 'pending')
  assert.equal(a.readback.businessOutcome, 'UNKNOWN')
  assert.notEqual(a.state, 'SETTLED')
  assert.ok(a.readback.nextCheckAtMs > a.readback.observedAtMs)
})

for (const scenario of ['current','full view of successor','terminal','historical','sample failed']) {
  test('dispatch baseline must still belong to the live original visit: '+scenario, async t => {
    const fx = fixture()
    let invoked = false
    const runner = engine(fx, {
      fetchDuePage: async () => ({ ok: true, items: [intent()] }),
      deliverRun: async request => {
        assert.ok(!invoked)
        invoked = true
        return { ok: true, sessionId: 'main', reconciliationHandle: 'turn:'+request.requestId }
      },
      readInstanceDetail: async () => {
        if (!invoked) return detail(7)
        if (scenario === 'historical') return moved()
        if (scenario === 'sample failed') return { ok: false, code: 'unavailable' }
        const result = detail(scenario === 'current' ? 7 : 8)
        const d = result.body.detail
        if (scenario === 'terminal') d.instance.is_terminal = true
        if (scenario === 'full view of successor') {
          d.current_node_visit_id = d.current_visit.node_visit_id = VISIT.slice(0, -1)+'2'
        }
        return result
      },
    })
    t.after(async () => { await runner.engine.stop(); fx.cleanup() })
    await runner.engine.pollOnce()
    const [a] = await fx.reader.snapshotFresh()
    assert.equal(a?.phase, 'run_delivered')
    assert.equal(a?.preDeliveryWorkflowStateVersion, 7)
    assert.equal(a.workflowStateVersionAtDispatch, scenario === 'current' ? 7 : undefined)
    assert.deepEqual(runner.calls.errors, [])
  })
}

test('no pending work leaves no discovery or readback sweep armed', async t => {
  const h = setup(t, moved, { accelerated: true })
  let loads = 0, idle = false
  const inspect = h.fx.reader.inspectFresh.bind(h.fx.reader)
  h.fx.reader.inspectFresh = async (...args) => {
    loads++
    const value = await inspect(...args)
    // Synchronize on the first actual empty deadline computation. Counting
    // from a fixed delay after start races the startup replay on slower disks.
    if (value === Infinity) idle = true
    return value
  }
  h.worker.start({ periodic: false })
  await until(() => idle)
  const checkpoint = loads
  await setTimeout(180)
  assert.equal(loads, checkpoint)
  assert.equal(h.measured.source, 0)
})

for (const method of ['snapshotFresh', 'recordReconciled']) {
  test('completion while down survives a failed first startup '+method+' without discovery', async t => {
    const h = setup(t, moved, { accelerated: true, errors: 1 })
    const { handle } = await h.delivered()
    h.finish(handle)
    assert.equal(h.measured.hints.length, 0)
    const original = h.fx.reader[method].bind(h.fx.reader)
    let dropped = 0
    h.fx.reader[method] = async (...args) => {
      if (dropped) return original(...args)
      dropped++
      throw Error('one startup failure')
    }
    h.worker.start({ periodic: false })
    await until(async () => !!dropped && (await h.status()).state === 'SETTLED')
    assert.equal(h.measured.hints.length, 0)
    assert.equal(dropped, 1)
    assert.equal(h.bytes().split('"kind":"reconciled"').length-1, 1)
  })
}
