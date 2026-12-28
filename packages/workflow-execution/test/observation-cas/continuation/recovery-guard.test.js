import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { RECOVERY_RULE } from '../../../src/recovery/automatic-ledger.js'
import { ExecutionLedger } from '../../../src/ledger.js'
import { AGENT, VISIT, T0, engine, fixture, detail, intent } from '../fixture.js'
import { recoveryMatrix } from './recovery-matrix.mjs'

const request = { nodeVisitId: VISIT, authorityRef: 'SYNTHETIC' }
const due = async () => ({ ok: true, items: [intent()] })
const permits = { reconcile() {}, inspect: () => true, mayContinue: () => true, canPlan: () => true }
const events = ledger => readFileSync(ledger.eventsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line).kind)

async function blocked(t, code = 'agent_mapping_missing') {
  const fx = fixture()
  t.after(fx.cleanup)
  const a = await fx.writer.beginAttemptIfAbsent(intent(), async () => ({ kind: 'resolution_blocked', code }),
    undefined, () => ({ preDeliveryWorkflowStateVersion: 7 }))
  assert.equal(a.created, true)
  assert.equal(a.attempt.phase, 'resolution_blocked')
  return fx
}

test('restoring a target or restarting cannot erase any of the 13 admission conflicts', async () => {
  let count = 0
  for await (const row of recoveryMatrix()) {
    assert.equal(row.reopened.evidence, 'prior_target_conflict')
    assert.equal(row.reopened.send, 0)
    assert.equal(row.reopened.sameId, true)
    assert.equal(row.reopened.after, 'resolution_blocked')
    count++
  }
  assert.equal(count, 13)
})

for (const auto of [false, true]) {
  for (const [scenario, changes, reason] of [
    ['positive', {}, null],
    ['read failed', { fetchDuePage: async () => ({ ok: false }) }, 'dispatch_unverified'],
    ['no due', { fetchDuePage: async () => ({ ok: true, items: [] }) }, 'dispatch_unverified'],
    ['different activation', { fetchDuePage: async () => ({ ok: true, items: [
      { ...intent(), dispatchIntentId: VISIT },
    ] }) }, 'dispatch_unverified'],
    ['assignee version', { readInstanceDetail: async () => detail(8) }, 'activation_version_changed'],
    ['no policy', { policy: async () => undefined }, 'attempt_policy_unverified'],
    ['wrong policy actor', { policy: async () => ({ managed: false, agentId: 'agt_other' }) }, 'attempt_policy_unverified'],
    ['correlation', { resolveCallerCorrelation: () => ({ state: 'never_existed', snapshot: {} }) }, 'unverified_router_evidence'],
    ['veto', { executionObserver: { ...permits, mayContinue: () => false } }, 'retained_operation'],
  ]) {
    test((auto ? 'automatic' : 'explicit') + ' recovery revalidates the original plan: ' + scenario, async t => {
      const fx = await blocked(t)
      const { policy, ...ports } = changes
      fx.reader.resolveManagedAttempt = policy ?? (async () => ({ managed: true, agentId: AGENT }))
      const h = engine(fx, { fetchDuePage: due, config: { automaticRecoveryEnabled: true }, ...ports })
      const ask = () => auto
        ? h.engine.reconcileOnce().then(result => result.recoveries[0])
        : h.engine.recoverAttempt(request)
      const answer = await ask()
      if (reason) {
        assert.equal(answer.evidenceClass, reason)
        assert.equal(h.calls.delivers.length, 0)
        assert.equal(events(fx.writer).includes('recovery_authorized'), false)
        if (auto) {
          const [saved] = await fx.writer.snapshotFresh()
          assert.ok(saved.recoveryCheck.nextCheckAtMs > T0 + fx.age)
          assert.ok(saved.recoveryCheck.lastResult.includes(reason))
        }
      } else {
        assert.equal(answer.outcome, 'RECOVERED_RUN_ADMITTED')
        await ask()
        assert.deepEqual(h.calls.delivers.map(d => d.requestId), [answer.attemptId])
        const relevant = events(fx.writer).filter(k => k !== 'recovery_checked')
        assert.deepEqual(relevant.slice(0, 5),
          ['attempt_planned', 'resolution_blocked', 'recovery_authorized', 'delivery_started', 'run_delivered'])
      }
      await h.engine.stop()
    })
  }
}

for (const auto of [false, true]) {
  for (const source of ['local', 'remote', 'unavailable']) {
    test('legacy resolution keeps the dispatch requirement of ' + source + ', automatic=' + auto, async t => {
      const fx = fixture()
      t.after(fx.cleanup)
      await fx.writer.beginAttemptIfAbsent(intent())
      await fx.writer.recordResolutionBlocked({ nodeVisitId: VISIT, code: 'agent_mapping_missing' })
      const local = source === 'local'
      const reader = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + 100,
        resolveManagedAttempt: local ? undefined
          : async () => source === 'remote' ? { managed: false, agentId: AGENT } : undefined })
      const h = engine({ ...fx, reader }, { config: { automaticRecoveryEnabled: true },
        fetchDuePage: async () => ({ ok: true, items: [] }) })
      const result = auto ? (await h.engine.reconcileOnce()).recoveries[0] : await h.engine.recoverAttempt(request)
      await h.engine.stop()
      assert.equal(result.outcome, local ? 'RECOVERED_RUN_ADMITTED' : 'RECOVERY_INAPPLICABLE')
      assert.equal(h.calls.delivers.length, local ? 1 : 0)
      if (!local) assert.equal(result.evidenceClass, 'dispatch_unverified')
      assert.equal((await fx.writer.snapshotFresh())[0].preDeliveryWorkflowStateVersion, undefined)
    })
  }

  for (const cut of [1, 2]) {
    test('the first dependency wait binds both sides of authorization: automatic=' + auto + ' cut=' + cut, async t => {
      const fx = await blocked(t)
      const recover = async (age, actor, checkModel) => {
        const reader = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + age,
          resolveManagedAttempt: async () => ({ managed: false, agentId: actor }) })
        const h = engine({ ...fx, reader, age }, {
          config: { automaticRecoveryEnabled: true }, fetchDuePage: due,
          resolvePrincipalToAgent: async () => ({ ok: true, agentId: actor }),
          readInstanceDetail: async () => detail(7), checkModel,
        })
        const r = auto ? (await h.engine.reconcileOnce()).recoveries[0] : await h.engine.recoverAttempt(request)
        await h.engine.stop()
        assert.deepEqual(h.calls.delivers, [])
        assert.deepEqual(h.calls.errors, [])
        return r
      }
      let checks = 0
      const prior = await recover(100, AGENT, () => ({ ready: ++checks !== cut }))
      assert.equal(prior.evidenceClass, 'target_dependency_unavailable')
      const next = await recover(60_000, 'agt_other', () => ({ ready: true }))
      assert.equal(next.evidenceClass, 'held_target_changed')
      const [kept] = await fx.writer.snapshotFresh()
      assert.equal(kept.attemptId, prior.attemptId)
      assert.equal(kept.blockedAgentId, AGENT)
      assert.equal(kept.phase, 'resolution_blocked')
      assert.equal(events(fx.writer).filter(k => k === 'delivery_started').length, 0)
    })
  }
}

for (const conflict of ['admission_target_changed', 'recovery_authority_or_target_changed']) {
  test('a later transient diagnostic does not erase ' + conflict + ' at replay', async t => {
    const fx = await blocked(t, conflict)
    await fx.writer.mutateWithRecord(VISIT, record => record.resolutionBlocked('identity_resolution_unavailable'))
    const reader = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + 100 })
    const [saved] = await reader.snapshotFresh()
    assert.equal(saved.blockedCode, 'identity_resolution_unavailable')
    assert.equal(saved.targetConflict, true)
    const h = engine({ ...fx, reader }, { fetchDuePage: due })
    const result = await h.engine.recoverAttempt(request)
    assert.equal(result.evidenceClass, 'prior_target_conflict')
    assert.equal(h.calls.delivers.length, 0)
    assert.equal(events(reader).includes('recovery_authorized'), false)
  })
}

test('whitespace and a copied scheduler name cannot act as manual authority', async t => {
  const fx = await blocked(t)
  const h = engine(fx, { fetchDuePage: due })
  const before = readFileSync(fx.writer.eventsFile)
  for (const authorityRef of ['   ', RECOVERY_RULE, ' ' + RECOVERY_RULE]) {
    assert.equal((await h.engine.recoverAttempt({ ...request, authorityRef })).outcome, 'REFUSED_CALL')
  }
  assert.deepEqual(readFileSync(fx.writer.eventsFile), before)
  assert.deepEqual(h.calls.delivers, [])
})

test('malformed plan versions cannot be read as unversioned historical evidence', async t => {
  const fx = await blocked(t)
  const file = fx.writer.eventsFile
  const [plan, block] = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  for (const value of ['7', null, -1, 0.25, Number.MAX_SAFE_INTEGER + 1]) {
    const bytes = JSON.stringify({ ...plan, preDeliveryWorkflowStateVersion: value }) + '\n' + JSON.stringify(block) + '\n'
    writeFileSync(file, bytes)
    await assert.rejects(async () => new ExecutionLedger({ dir: fx.dir }).snapshotFresh(), /invalid pre-delivery baseline/)
    assert.equal(readFileSync(file, 'utf8'), bytes)
  }
})

test('a historical zero baseline remains readable alongside another visit without granting execution', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const result = await fx.writer.beginAttemptIfAbsent(intent(),
    async () => ({ kind: 'resolution_blocked', code: 'identity_resolution_unavailable' }),
    undefined, () => ({ preDeliveryWorkflowStateVersion: 0 }))
  assert.equal(result.created, true)
  const other = { ...intent(), nodeVisitId: intent().workflowInstanceId }
  assert.equal((await fx.writer.beginAttemptIfAbsent(other)).created, true)
  const reader = new ExecutionLedger({ dir: fx.dir })
  assert.equal((await reader.snapshotFresh()).length, 2)
  assert.equal(reader.get(VISIT).preDeliveryWorkflowStateVersion, 0)
  const h = engine({ ...fx, reader }, { fetchDuePage: due })
  assert.equal((await h.engine.recoverAttempt(request)).evidenceClass, 'activation_version_changed')
  assert.deepEqual(h.calls.delivers, [])
})

for (const auto of [true, false]) {
  test('a well-shaped request id from another generation cannot start a run, automatic=' + auto, async t => {
    const fx = await blocked(t)
    const file = fx.writer.eventsFile
    const [plan, block] = readFileSync(file, 'utf8').trim().split('\n')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(plan), attemptId: 'wfeat-' + '0'.repeat(24) }) + '\n' + block + '\n')
    const h = engine(fx, { config: { automaticRecoveryEnabled: true }, fetchDuePage: due })
    const r = auto ? (await h.engine.reconcileOnce()).recoveries[0] : await h.engine.recoverAttempt(request)
    assert.equal(r.evidenceClass, 'attempt_identity_unverified')
    assert.deepEqual(h.calls.delivers, [])
  })
  test('target conflict outranks a veto between authorization and delivery, automatic=' + auto, async t => {
    const fx = await blocked(t)
    let lookups = 0
    const ask = async (retry, age) => {
      const agentId = retry ? 'agt_next' : AGENT
      const reader = new ExecutionLedger({ dir: fx.dir, clock: () => T0 + age,
        resolveManagedAttempt: async () => ({ managed: false, agentId }) })
      const h = engine({ ...fx, reader, age }, {
        config: { automaticRecoveryEnabled: true },
        fetchDuePage: due,
        resolvePrincipalToAgent: async () => ({ ok: true, agentId: lookups++ === 0 ? AGENT : 'agt_next' }),
        executionObserver: { ...permits, mayContinue: () => retry || lookups < 2 },
      })
      const response = auto ? (await h.engine.reconcileOnce()).recoveries[0] : await h.engine.recoverAttempt(request)
      assert.deepEqual(h.calls.delivers, [])
      await h.engine.stop()
      return response
    }
    assert.equal((await ask(false, 100)).outcome, 'STILL_BLOCKED:recovery_authority_or_target_changed')
    assert.equal((await ask(true, 60_000)).evidenceClass, 'prior_target_conflict')
    assert.equal(events(fx.writer).filter(k => k === 'recovery_authorized').length, 1)
  })
}
