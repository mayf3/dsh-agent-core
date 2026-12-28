import test from 'node:test'
import assert from 'node:assert/strict'
import { AGENT, VISIT, T0, advance, delivered, detail, engine, fixture, intent, snapshot, staleInput } from '../fixture.js'
import { interrupted, admitted, receipt } from './interrupted-turn.mjs'
import { readbackIdentity } from '../../../src/recovery/readback-ledger.js'

const changed = '00000000-1111-2222-3333-444444444444'

async function noEffect(f, ledger) {
  const a = (await snapshot(ledger)).attempts[0]
  assert.equal(a.judgment, 'settle_check_unavailable')
  assert.equal(a.readback.businessOutcome, 'UNKNOWN')
  assert.equal(a.escalation, undefined)
  assert.equal(a.generation, f.attempt.generation)
  assert.deepEqual(f.deliveries, [])
}

test('a temporary denial or missed wake cannot exhaust a lower generation', async t => {
  const f = await interrupted(t, 2)
  const off = f.open({ readInstanceDetail: async () => ({ ok: false, code: 'forbidden' }) })
  await off.engine.pollOnce()
  assert.equal(off.ledger.get(VISIT).readback.lastResult, 'unavailable')
  f.tick(100)
  const on = f.open()
  for (let i = 0; i < 3; i++) {
    await on.engine.pollOnce()
    f.tick(100)
  }
  assert.equal(on.ledger.get(VISIT).readback.lastResult, 'still_current')
  assert.deepEqual(f.notices, [])
  await noEffect(f, on.ledger)
})

test('a durable confirmation survives a reader-first restart without spending another read slot', async t => {
  const f = await interrupted(t)
  const offline = f.open({ escalateAttemptLimit: undefined })
  await offline.engine.reconcileOnce()
  const a = offline.ledger.get(VISIT)
  assert.equal(a.readback.lastResult, 'still_current')
  assert.ok(a.readback.nextCheckAtMs > f.clock())
  const online = f.open()
  await online.engine.reconcileOnce()
  assert.equal(online.ledger.get(VISIT).readback.revision, a.readback.revision)
  assert.equal(f.notices.length, 1)
  assert.deepEqual(f.deliveries, [])
})

test('lost policy, veto, wrong principal, changed activation and a paused pass retain the original duty', async t => {
  const f = await interrupted(t)
  await f.open({ escalateAttemptLimit: undefined }).engine.reconcileOnce()
  const observer = {
    async reconcile() {}, async canPlan() { return true }, mayContinue: () => false, inspect: () => true,
  }
  for (const [overrides, policy] of [
    [{}, () => undefined],
    [{}, () => ({ managed: false, agentId: 'agt_other-agent' })],
    [{}, () => ({ managed: true, agentId: AGENT })],
    [{ resolvePrincipalToAgent: async () => ({ ok: true, agentId: 'agt_other-agent' }) }],
    [{ executionObserver: observer }],
    [{ admissionControl: { isPaused: () => true } }],
    [{ readInstanceDetail: async () => detail(8) }],
    [{ readInstanceDetail: async () => ({ ok: false, code: 'forbidden' }) }],
    ...['workflowInstanceId', 'nodeVisitId', 'dispatchIntentId', 'ownerPrincipalId'].map(key =>
      [{ fetchDuePage: async () => ({ ok: true, items: [{ ...intent(), [key]: changed }] }) }]),
    [{ fetchDuePage: async () => ({ ok: true, items: [] }) }],
  ]) {
    const { engine, ledger } = f.open(overrides, policy)
    await engine.reconcileOnce()
    assert.deepEqual(f.notices, [])
    await noEffect(f, ledger)
  }
  assert.deepEqual(f.errors, [])
  await f.open().engine.reconcileOnce()
  assert.equal(f.notices.length, 1)
})

async function supersede(ledger) {
  const a = (await snapshot(ledger)).attempts[0]
  const r = await ledger.recordReadback({ ...readbackIdentity(a), category: 'settlement',
    result: 'unavailable', reason: 'access_lost', observedAtMs: T0 + 20, failures: 1, retryDelayMs: 10 })
  assert.ok(r.committed)
}

test('stale observation before send or during confirmation cannot write the escalation', async t => {
  for (const cut of ['before', 'case', 'confirmation', 'append']) {
    const f = await interrupted(t)
    const other = f.open()
    await f.open({ escalateAttemptLimit: undefined }).engine.reconcileOnce()
    const alerts = []
    let version = 7, offered = 0
    const pass = f.open({
      readInstanceDetail: async () => {
        if (cut === 'before') await supersede(other.ledger)
        return detail(version)
      },
      escalateAttemptLimit: async (_, validate) => {
        offered++
        version = 8
        if (cut === 'case') await supersede(other.ledger)
        if (!await validate(receipt)) return { ok: false }
        alerts.push(receipt.assistanceCaseId)
        if (cut === 'confirmation') await supersede(other.ledger)
        return admitted
      },
    })
    let recorded
    if (cut === 'append') {
      // Race a second WAL writer only after the last external check.
      const append = pass.ledger.recordEscalationRequested.bind(pass.ledger)
      pass.ledger.recordEscalationRequested = async req => {
        await supersede(other.ledger)
        recorded = await append(req)
        return recorded
      }
    }
    const summary = await pass.engine.reconcileOnce()
    assert.equal(offered, cut === 'before' ? 0 : 1)
    assert.equal(alerts.length, ['confirmation', 'append'].includes(cut) ? 1 : 0)
    if (cut === 'append') {
      assert.equal(recorded?.committed, false)
      assert.equal(recorded?.cause, 'stale_observation')
      assert.equal(summary.review.confirmed, 0)
    }
    assert.deepEqual(f.errors, [])
    assert.equal(pass.ledger.get(VISIT)?.state, 'NEEDS_REVIEW')
    await noEffect(f, pass.ledger)
  }
})

test('only a current new case plus its exact owner wake may confirm a transfer', async t => {
  const f = await interrupted(t)
  await f.open({ escalateAttemptLimit: undefined }).engine.reconcileOnce()
  for (const [patch, latest, allowed, ack] of [
    [{ escalated: false }, 8, false, admitted],
    [{ eventSequence: null }, 8, false, admitted],
    [{ assistanceCaseId: 'absent' }, 8, false, admitted],
    [{ workflowStateVersion: 9 }, 9, false, admitted],
    [{}, 7, false, admitted],
    [{}, 9, false, admitted],
    [{}, 8, true, { ...admitted, ownerPrincipalId: changed }],
    [{}, 8, true, { ...admitted, requestId: 'wfassist-' + changed }],
    [{}, 8, true, { ok: true }],
    [{}, 8, true, { ok: false }],
  ]) {
    let wake, version = 7
    const pass = f.open({
      readInstanceDetail: async () => detail(version),
      escalateAttemptLimit: async (_, validate) => {
        version = latest
        wake = await validate({ ...receipt, ...patch })
        return ack
      },
    })
    await pass.engine.reconcileOnce()
    assert.equal(wake, allowed)
    await noEffect(f, pass.ledger)
  }
  assert.deepEqual(f.errors, [])
})

test('overlapping sweeps and then a service-side lost response do not manufacture a handoff', async t => {
  const f = await interrupted(t)
  const stale = f.open({ escalateAttemptLimit: undefined })
  await stale.engine.reconcileOnce()
  let calls = 0, version = 7
  const overrides = {
    readInstanceDetail: async () => detail(version),
    escalateAttemptLimit: async () => {
      calls++
      version = 8
      return { ok: false, code: 'reply_missing' }
    },
  }
  const first = f.open(overrides)
  await Promise.all([first.engine.reconcileOnce(), first.engine.reconcileOnce()])
  f.tick(100)
  const after = f.open(overrides)
  await after.engine.reconcileOnce()
  assert.equal(calls, 1)
  await noEffect(f, after.ledger)
})

test('an event-only restart can observe a debt but must wait for a kick to discover it', { timeout: 12000 }, async t => {
  const f = await interrupted(t)
  let read, started
  const seen = new Promise(resolve => { read = resolve })
  const ready = new Promise(resolve => { started = resolve })
  let pages = 0
  const { ledger, engine } = f.open({
    readInstanceDetail: async () => { read(); return detail(f.notices.length ? 8 : 7) },
    fetchDuePage: async () => { pages++; started(); return { ok: true, items: [intent()] } },
  })
  t.after(() => engine.stop())
  engine.start({ periodic: false })
  await seen
  await engine.stop()
  assert.equal(ledger.get(VISIT).readback.lastResult, 'still_current')
  assert.equal(pages, 0)
  assert.equal(f.notices.length, 0)
  engine.start({ periodic: false, catchup: false })
  assert.equal(engine.kick().kicked, true)
  await ready
  await engine.stop()
  assert.equal(f.notices.length, 1)
  assert.equal(ledger.get(VISIT).escalation.lastAttemptId, f.attempt.attemptId)
  assert.deepEqual(f.deliveries, [])
})

test('a delegated issuer does not inherit new review authority', async t => {
  const f = await interrupted(t)
  let delegated = 0
  const { engine, ledger } = f.open({
    attemptCustody: { async reconcile() {}, async begin() { delegated++ } },
  })
  await engine.reconcileOnce()
  assert.equal(delegated, 0)
  assert.equal(f.notices.length, 0)
  assert.equal(ledger.get(VISIT).readback.lastResult, 'still_current')
  await noEffect(f, ledger)
})

test('recovery policy is scoped to the verified reader before first delivery', async t => {
  const f = fixture()
  t.after(f.cleanup)
  const first = await f.writer.beginAttemptIfAbsent(intent(),
    () => ({ kind: 'resolution_blocked', code: 'agent_mapping_missing' }),
    undefined, () => ({ preDeliveryWorkflowStateVersion: 7 }))
  const readers = []
  f.reader.resolveManagedAttempt = async ({ expectedReader }) => {
    readers.push(expectedReader)
    return { managed: false, agentId: 'agt_other-agent' }
  }
  const h = engine(f, { fetchDuePage: async () => ({ ok: true, items: [intent()] }) })
  const result = await h.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: 'LOCAL_TEST_APPROVAL' })
  assert.deepEqual(readers, [AGENT])
  assert.deepEqual(h.calls.delivers, [])
  assert.deepEqual(result, { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass: 'attempt_policy_unverified',
    nodeVisitId: VISIT, attemptId: first.attempt.attemptId })
  const [saved] = await f.reader.snapshotFresh()
  assert.equal(saved.attemptId, first.attempt.attemptId)
  assert.equal(saved.deliveryStartedAtMs, undefined)
})

test('a prospective retry uses the current assignee and still obeys the authoritative cap', async t => {
  const next = 'agt_new-assignee'
  for (const [used, limit, managed, allowed] of [
    [1, 1, true, true], [1, 1, false, false], [3, 4, true, false], [3, 4, false, true],
  ]) {
    const f = fixture({ maxAttemptsPerVisit: limit })
    t.after(f.cleanup)
    let prior = await delivered(f.writer)
    for (let n = 1; n < used; ++n) prior = await advance(f.writer, prior)
    assert.ok((await f.writer.recordStaleSuperseded(staleInput(prior))).committed)
    const reads = []
    f.reader.resolveManagedAttempt = async ({ expectedReader }) => {
      reads.push(expectedReader)
      if (expectedReader !== undefined && expectedReader !== next) return undefined
      return { managed, agentId: next }
    }
    const h = engine(f, {
      resolvePrincipalToAgent: async () => ({ ok: true, agentId: next }),
      fetchDuePage: async () => ({ ok: true, items: [intent()] }),
    })
    await h.engine.pollOnce()
    await h.engine.stop()
    assert.ok(reads.length >= 1)
    assert.equal(reads[0], undefined)
    const [saved] = await f.reader.snapshotFresh()
    assert.equal(saved.generation, used + Number(allowed))
    assert.equal(saved.ownerPrincipalId, prior.ownerPrincipalId)
    assert.equal(saved.delivered.agentId, allowed ? next : AGENT)
    assert.deepEqual(h.calls.delivers.map(r => r.agentId), allowed ? [next] : [])
    assert.deepEqual(h.calls.errors, [])
  }
})
