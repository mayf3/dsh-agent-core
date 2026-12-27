import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExecutionLedger } from '../../../src/ledger.js'
import { createWorkflowExecutionEngine } from '../../../src/engine.js'
import { normalizeDueIntent } from '../../../src/judgment.js'
import { completeCurrentActivationDetail } from '../../../test-support/current-activation-detail.js'

function rig(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cycle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const at = new Date().toISOString()
  const intent = { dispatchIntentId: randomUUID(), workflowInstanceId: randomUUID(), nodeVisitId: randomUUID(),
    ownerPrincipalId: randomUUID(), createdAt: at, updatedAt: at, nextEligibleAt: at }
  const timeline = []
  const s = { time: Date.now(), state: 'pending', allow: true, active: true, release: true, timeline }
  const clock = () => s.time
  const ledger = new ExecutionLedger({ dir, clock, maxAttemptsPerVisit: 1 })
  const exposure = () => ledger.snapshotFresh()
  s.ledger = ledger
  s.observe = {
    async reconcile() { timeline.push('debt'); await exposure() },
    mayContinue() { return s.release },
    inspect: intent => s.inspect === undefined || s.inspect(intent),
    async canPlan({ context, plan }) {
      timeline.push('validate')
      assert.equal(context.intent.dispatchIntentId, intent.dispatchIntentId)
      assert.equal(context.generation, 1)
      assert.equal(plan.agentId, 'agt_trial')
      if (s.raise) throw new Error('missing observation')
      context.intent.ownerPrincipalId = randomUUID()
      return s.allow
    },
  }
  s.custody = {
    async reconcile() { timeline.push('custody'); await exposure() },
    async begin({ attempt, reason }) {
      s.issuer = { attempt, reason, current: (await exposure())[0] }
      timeline.push('issuer')
      return { action: 'reserved' }
    },
  }
  s.create = (ports={}) => createWorkflowExecutionEngine({
    ledger, clock, config: { staleNoProgressThresholdMs: 100, retryDelayMs: 20 },
    fetchDuePage: async () => {
      timeline.push('due')
      return { ok: true, items: [intent] }
    },
    resolvePrincipalToAgent: async () => ({ ok: true, agentId: 'agt_trial' }),
    getTurnReconciliation: () => ({ state: s.state }),
    readInstanceDetail: async () => {
      timeline.push('detail')
      const detail = { instance: { workflow_state_version: 1 }, current_node_visit_id: intent.nodeVisitId }
      return { ok: s.active, body: completeCurrentActivationDetail({ visibility: 'full', detail }, intent) }
    },
    deliverRun: async () => {
      timeline.push('send')
      return { ok: true, sessionId: 'main', reconciliationHandle: 'turn:trial' }
    },
    escalateAttemptLimit() { timeline.push('fallback'); return { ok: false } },
    executionObserver: s.observe, attemptCustody: s.custody, ...ports,
  })
  s.intent = intent
  return s
}

test('the WAE ledger remains empty after a veto, missing observation or observer exception', async t => {
  const s = rig(t)
  const e = s.create()
  for (const [allow, raise] of [[false, false], [undefined, false], [true, true]]) {
    Object.assign(s, { allow, raise })
    await e.pollOnce()
    assert.deepEqual(await s.ledger.snapshotFresh(), [])
  }
  assert.equal(s.timeline.filter(x => x === 'validate').length, 3)
  assert(!s.timeline.includes('send'))
})

test('canonical failure never consults the later veto and independent approval cannot replace it', async t => {
  const s = rig(t)
  s.active = false
  await s.create().pollOnce()
  assert(!s.timeline.includes('validate'))
  assert.deepEqual(await s.ledger.snapshotFresh(), [])
})

test('a fresh plan follows recovery, canonical collection and locked validation in that order', async t => {
  const s = rig(t)
  await s.create().pollOnce()
  assert.deepEqual(s.timeline.slice(0, 3), ['debt', 'custody', 'due'])
  const at = s.timeline.indexOf('validate')
  assert(at > 0 && s.timeline.slice(0, at).filter(x => x === 'detail').length >= 2)
  assert(s.timeline.indexOf('send') > at)
  const [a] = await s.ledger.snapshotFresh()
  assert.equal(a.ownerPrincipalId, s.intent.ownerPrincipalId)
  assert.equal(a.phase, 'run_delivered')
})

test('no uncertain turn receives a second dispatch or a substitute issuer', async t => {
  const s = rig(t), e = s.create()
  await e.pollOnce()
  s.release = false
  s.state = 'settled'
  for (let i = 0; i < 4; ++i) {
    s.time += 1000
    await e.pollOnce()
  }
  assert.deepEqual(s.timeline.filter(x => ['send','issuer','fallback'].includes(x)), ['send'])
  assert.equal((await s.ledger.snapshotFresh())[0].generation, 1)
})

test('a live stale settlement hands its committed identity to the only issuer', async t => {
  const s = rig(t), e = s.create()
  await e.pollOnce()
  s.time += 2000
  await e.pollOnce()
  assert(s.issuer)
  assert.deepEqual(s.issuer.attempt, s.issuer.current)
  assert.equal(s.issuer.attempt.state, 'SETTLED')
  assert.equal(s.issuer.attempt.judgment, 'stale_no_progress')
  assert.equal(s.issuer.reason, 'ATTEMPTS_EXHAUSTED')
  assert(!s.timeline.includes('fallback'))
})

test('incomplete observation or custody is a mount error', t => {
  const s = rig(t)
  assert.throws(() => s.create({ executionObserver: { reconcile() {} } }), /incomplete recovery/)
  assert.throws(() => s.create({ attemptCustody: {} }), /incomplete recovery/)
})

test('retained work never probes a policy or target, including after a cold mount', async t => {
  const s = rig(t)
  let expensive = 0
  let due = 0
  s.inspect = intent => {
    assert.deepEqual(intent, normalizeDueIntent(s.intent).intent)
    due += 1
    return false
  }
  for (let boot = 0; boot < 2; boot += 1) {
    const e = s.create({ prepareAdmission() { expensive += 1; return { ready: true } } })
    for (let i = 0; i < 4; ++i) {
      const r = await e.pollOnce()
      assert.equal(r.admissions[0].reason, 'retained_operation')
    }
  }
  assert.equal(due, 8)
  assert.equal(expensive, 0)
  assert(!s.timeline.includes('send') && !s.timeline.includes('detail'))
})

test('one deferred head never consumes the next independent delivery', async t => {
  const s = rig(t)
  const held = { ...s.intent, nodeVisitId: randomUUID(), dispatchIntentId: randomUUID() }
  s.inspect = row => row.nodeVisitId !== held.nodeVisitId
  const e = s.create({ fetchDuePage: async () => ({ ok: true, items: [held,s.intent] }) })
  const r = await e.pollOnce()
  assert.deepEqual(r.admissions.map(a => a.action), ['deferred_dependency','admitted'])
  assert.equal((await s.ledger.snapshotFresh())[0].nodeVisitId, s.intent.nodeVisitId)
})
