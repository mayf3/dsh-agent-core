import { ownerCase } from '../../../test-support/owner-case.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { ExecutionLedger } from '../../../src/ledger.js'
import {
  AGENT, T0, advance, delivered, detail, engine, fixture, identity, intent, snapshot, staleInput,
} from '../fixture.js'

// Real locked admission and replay. The only effect ports are inert counters.
async function rig(t, { prior = 'stale', limit = 3 } = {}) {
  const fx = fixture({ maxAttemptsPerVisit: limit, age: 2_000 })
  t.after(fx.cleanup)
  let a = await delivered(fx.writer)
  for (let i = 1; i < 3; ++i) a = await advance(fx.writer, a)
  if (prior === 'stale') await fx.writer.recordStaleSuperseded(staleInput(a))
  if (prior === 'unknown') await fx.writer.recordReconciled({
    nodeVisitId: a.nodeVisitId, ...identity(a), expectedPhase: a.phase,
    verdict: 'NEEDS_REVIEW', judgment: 'run_outcome_unknown', reason: 'no receipt',
  })
  const svcCase = ownerCase(7)
  const requests = []
  const s = { fx, a, requests, accept: true, checks: 0 }
  s.mount = (options = {}) => {
    const ledger = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + fx.age, maxAttemptsPerVisit: limit })
    const h = engine(fx, {
      ledger, fetchDuePage: async () => ({ ok: true, items: [intent()] }),
      checkModel: () => { s.checks++; return { ready: false, reason: 'model_dependency_unverified' } },
      getTurnReconciliation: () => ({ state: 'pending' }),
      readInstanceDetail: async () => detail(svcCase.version),
      escalateAttemptLimit: async (p, authorize) => {
        requests.push(p)
        return s.accept ? svcCase.open(authorize) : { ok: false, code: 'service_unavailable' }
      },
      ...options,
    })
    t.after(async () => {
      await h.engine.stop()
      assert.deepEqual(h.calls, { delivers: [], errors: [] })
    })
    return { ledger, poll: () => h.engine.pollOnce() }
  }
  return s
}

test('replay a stale cap after the settlement WAL but before escalation, even while the model is held', async t => {
  const s = await rig(t)
  const before = await snapshot(s.fx.writer)
  await s.mount().poll()
  assert.deepEqual(s.requests.map(x => x.lastAttemptId), [s.a.attemptId])
  const replay = s.mount()
  await replay.poll()
  await replay.poll()
  assert.equal(s.requests.length, 1)
  const after = await snapshot(s.fx.writer)
  assert.ok(after.bytes.startsWith(before.bytes))
  const suffix = after.bytes.slice(before.bytes.length).trim().split('\n').map(JSON.parse)
  assert.deepEqual(suffix.map(e => e.kind), ['escalation_requested'])
  assert.equal(suffix[0].attemptCount, 3)
  assert.equal(suffix[0].lastAttemptId, s.a.attemptId)
})

test('failed live stale handoff cannot repeat within its sweep, but remains due on a cold mount', async t => {
  const s = await rig(t, { prior: 'active' })
  s.accept = false
  await s.mount().poll()
  assert.equal(s.requests.length, 1)
  assert.equal((await s.fx.reader.snapshotFresh())[0].judgment, 'stale_no_progress')
  s.accept = true
  await s.mount().poll()
  assert.equal(s.requests.length, 2)
  assert.deepEqual(s.requests[0], s.requests[1])
  await s.mount().poll()
  assert.equal(s.requests.length, 2)
})

test('two due timestamps for one settled visit cannot spend a failed handoff twice per sweep', async t => {
  const s = await rig(t)
  s.accept = false
  const before = await snapshot(s.fx.writer)
  const h = s.mount({ fetchDuePage: async () => ({ ok: true, items: [
    intent(), { ...intent(), nextEligibleAt: '2026-09-09T01:00:01Z' },
  ] }) })
  for (const count of [1, 2]) {
    const result = await h.poll()
    assert.equal(result.ok, true)
    assert.equal(result.admissionBudget.rotated, 1)
    assert.equal(s.requests.length, count)
    assert.equal(s.requests.at(-1).lastAttemptId, s.a.attemptId)
    assert.deepEqual(await snapshot(s.fx.writer), before)
  }
})

test('a managed cap of three still applies under a higher local limit', async t => {
  const s = await rig(t, { limit: 4 })
  const h = s.mount()
  h.ledger.resolveManagedAttempt = async () => ({ managed: true, agentId: AGENT })
  await h.poll()
  assert.deepEqual(s.requests.map(x => x.lastAttemptId), [s.a.attemptId])
  assert.equal((await h.ledger.snapshotFresh())[0].escalation.attemptCount, 3)
})

test('a changed policy at replay cannot turn a check-only probe into a plan even if the model recovers', async t => {
  const s = await rig(t, { limit: 4 })
  const before = await snapshot(s.fx.writer)
  const h = s.mount({ checkModel: () => ({ ready: ++s.checks > 1 }), getTurnReconciliation: () => ({ state: 'settled' }) })
  let reads = 0
  h.ledger.resolveManagedAttempt = async () => { reads++; return { managed: false, agentId: AGENT } }
  await h.poll()
  assert.equal(reads, 1)
  assert.equal(s.checks, 1)
  assert.deepEqual(s.requests, [])
  assert.deepEqual(await snapshot(s.fx.writer), before)
})

test('a competing generation between the local hint and locked replay cannot inherit the probe', async t => {
  const s = await rig(t)
  const h = s.mount()
  const begin = h.ledger.beginAttemptIfAbsent.bind(h.ledger)
  let raced
  h.ledger.beginAttemptIfAbsent = async (...args) => {
    const peer = new ExecutionLedger({ dir: s.fx.dir, maxAttemptsPerVisit: 4, clock: () => T0 + 1 })
    const next = await delivered(peer)
    assert.equal(next.generation, 4)
    await peer.recordStaleSuperseded(staleInput(next))
    raced = await snapshot(peer)
    return begin(...args)
  }
  await h.poll()
  assert.ok(raced)
  assert.deepEqual(s.requests, [])
  assert.deepEqual(await snapshot(s.fx.writer), raced)
})

for (const fault of ['unknown', 'unverified_policy', 'other_dispatch', 'prior_veto', 'custody']) {
  test('no escalation or execution on ' + fault, async t => {
    const s = await rig(t, { prior: fault === 'unknown' ? fault : 'stale' })
    const before = await snapshot(s.fx.writer)
    const h = s.mount({
      ...(fault === 'other_dispatch' && { fetchDuePage: async () => ({
        ok: true, items: [{ ...intent(), dispatchIntentId: '00000000-0000-4000-8000-000000000004' }],
      }) }),
      ...(fault === 'prior_veto' && { prepareAdmission: () => ({ ready: false }) }),
      ...(fault === 'custody' && { executionObserver: {
        inspect: () => true, canPlan: () => true, reconcile() {}, mayContinue: () => false,
      } }),
    })
    if (fault === 'unverified_policy') h.ledger.resolveManagedAttempt = async () => undefined
    await h.poll()
    assert.deepEqual(s.requests, [])
    assert.deepEqual(await snapshot(s.fx.writer), before)
  })
}
