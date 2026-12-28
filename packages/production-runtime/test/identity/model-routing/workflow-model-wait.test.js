import test from 'node:test'
import { ownerCase } from '../../../../workflow-execution/test-support/owner-case.js'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createWorkflowModelCheck } from '../../../src/identity/model-routing/shared-availability.js'
import { canonicalDefaultGlobalRoute, validateCapturedModelOverrides } from '../../../src/identity/model-routing/validator.js'
import { AGENT, VISIT, T0, advance, detail, delivered, engine, fixture, intent, ownerEvidence, runEnded } from '../../../../workflow-execution/test/observation-cas/fixture.js'
import { domain, mount, nativeCuts } from './model-admission-cuts.mjs'

const other = { workflowInstanceId: 'fd5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55',
  ownerPrincipalId: 'cd5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66', nodeVisitId: 'ad5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11',
  dispatchIntentId: 'bd5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33' }
const items = [intent(), { ...intent(), ...other }]
const alerts = d => files(join(d.layout.controlDir, 'workflow-model-incidents'))
const waits = d => files(join(d.layout.workflowExecutionDir, 'model-waits'))
const files = dir => existsSync(dir) ? readdirSync(dir).sort().map(x => join(dir, x)) : []
const read = file => JSON.parse(readFileSync(file, 'utf8'))

function setup(t) {
  const d = domain()
  t.after(d.cleanup)
  return d
}

test('production mount and WAL agree on each admission cut including a clean pass', async () => {
  const actions = []
  for await (const c of nativeCuts()) actions.push(c.action)
  assert.equal(actions.length, 16)
  assert.equal(actions.filter(a => a === 'admitted').length, 1)
  assert.equal(actions.filter(a => a === 'blocked').length, 1)
  assert.equal(actions.filter(a => a === 'deferred_dependency').length, 8)
})

test('dependency has one local incident across principals and reboot, with two original obligations', async t => {
  const d = setup(t)
  d.hold()
  const h = mount(d, { items })
  const pass = await h.runtime.engine.pollOnce()
  assert.equal(pass.admissions.length, 2)
  for (const row of pass.admissions) {
    assert.equal(row.action, 'deferred_dependency')
    assert.equal(row.reason, 'OPENAI_CODEX_REAUTH_REQUIRED')
    assert.ok(row.nextCheckAt > Date.now())
  }
  assert.deepEqual(h.events(), [])
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.errors, [])
  assert.equal(h.warnings.filter(x => x.includes('REAUTH_REQUIRED')).length, 1)
  await h.runtime.stop()
  const [alert] = alerts(d)
  assert.equal(alerts(d).length, 1)
  assert.deepEqual(read(alert), { provider: 'openai-codex', reason: 'OPENAI_CODEX_REAUTH_REQUIRED', generationId: d.present() })
  const recorded = waits(d)
  const original = recorded.map(f => statSync(f).ino)
  assert.deepEqual(new Set(recorded.map(f => read(f).scope.nodeVisitId)), new Set(items.map(i => i.nodeVisitId)))
  for (const f of [alert, ...recorded]) {
    assert.equal(statSync(f).mode & 0o777, 0o600)
    assert.ok(!readFileSync(f, 'utf8').includes(d.root))
  }
  const again = mount(d, { items })
  t.after(() => again.runtime.stop())
  await again.runtime.engine.pollOnce()
  assert.deepEqual(again.sent, [])
  assert.deepEqual(again.events(), [])
  assert.equal(again.warnings.filter(x => x.includes('REAUTH_REQUIRED')).length, 0)
  assert.deepEqual(recorded.map(f => statSync(f).ino), original, 'no write churn before recheck')
  assert.equal(alerts(d).length, 1)
  // A replacement alone does not validate the old intent.
  writeFileSync(d.file + '.new', 'synthetic generation two', { mode: 0o600 })
  renameSync(d.file + '.new', d.file)
  const newer = await again.runtime.engine.pollOnce()
  assert.equal(newer.admissions[0].reason, 'model_refresh_unresolved')
  assert.deepEqual(again.sent, [])
  d.hold()
  await again.runtime.engine.pollOnce()
  assert.equal(alerts(d).length, 2)
  d.reset()
  await again.runtime.engine.pollOnce()
  assert.deepEqual(again.sent.map(x => x.agentId).sort(), [AGENT, 'agt_independent'].sort())
  assert.equal(again.events().filter(x => x.kind === 'attempt_planned').length, 2)
  assert.deepEqual(waits(d), [])
})

test('one unavailable route does not freeze a healthy visit or substitute a fallback', async t => {
  const d = setup(t)
  d.hold()
  const h = mount(d, { items, resolve: id => d.route(id, id === AGENT) })
  t.after(() => h.runtime.stop())
  const pass = await h.runtime.engine.pollOnce()
  assert.deepEqual(pass.admissions.map(x => x.action).sort(), ['admitted', 'deferred_dependency'])
  assert.deepEqual(h.sent.map(r => r.agentId), ['agt_independent'])
  assert.equal(h.events().filter(e => e.kind === 'attempt_planned')[0].nodeVisitId, other.nodeVisitId)
  assert.equal(read(waits(d)[0]).scope.nodeVisitId, VISIT)
})

test('the same Codex provider and model via global passthrough require a proven binding', async t => {
  const d = setup(t)
  const options = { deploymentRoot: d.root }
  const routing = validateCapturedModelOverrides({ file: 'synthetic', filePresent: false }, [AGENT], options)
  const canonical = canonicalDefaultGlobalRoute(options)
  const { provider, model, subscription } = canonical
  // The explicit env layer can produce just provider and model. Exercise
  // the actual passthrough, not a hand-constructed processConfig.
  let global = { provider, model }
  const h = mount(d, { resolve: id => routing.resolveChain(id, global) })
  t.after(() => h.runtime.stop())
  d.hold()
  const poll = async () => (await h.runtime.engine.pollOnce()).admissions[0]
  assert.equal((await poll()).reason, 'model_dependency_unverified')
  assert.deepEqual(alerts(d), [])
  global = canonical
  assert.equal((await poll()).reason, 'OPENAI_CODEX_REAUTH_REQUIRED')
  d.reset()
  global = { provider, model, subscription: { ...subscription, credentialFile: join(d.root, 'unbound') } }
  assert.equal((await poll()).reason, 'model_dependency_unverified')
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.events(), [])
  d.hold()
  global = { provider: 'openai', model }
  assert.equal((await poll()).action, 'admitted')
  assert.deepEqual(h.sent.map(r => r.agentId), [AGENT])
  assert.deepEqual(h.errors, [])
})

test('an independent route leaves mixed selection to Router but cannot hide an invalid Codex binding', t => {
  const d = setup(t)
  d.hold()
  const normal = d.route(AGENT)
  const independent = d.route(AGENT, false).routes[0]
  const shared = normal.routes[0]
  const bad = { ...shared, processConfig: { provider: shared.provider, model: shared.model } }
  const check = routes => createWorkflowModelCheck({ layout: d.layout,
    resolveRouteChain: () => ({ ...normal, routes }) })({ intent: intent(), agentId: AGENT })
  assert.equal(check([shared, independent]).ready, true)
  assert.equal(check([independent, bad]).reason, 'model_dependency_unverified')
  assert.equal(check([bad, independent]).reason, 'model_dependency_unverified')
  assert.deepEqual(alerts(d), [])
})

test('a later model hold cannot suppress readback of an already ended turn', async t => {
  const d = setup(t)
  for (const read of [detail(8), { ok: false, code: 'synthetic_unavailable' }]) {
    const fx = fixture({ age: 120_000 })
    t.after(fx.cleanup)
    const ended = await runEnded(fx.writer, await delivered(fx.writer))
    d.hold()
    const h = engine(fx, { readInstanceDetail: async () => read,
      checkModel: createWorkflowModelCheck({ layout: d.layout, resolveRouteChain: d.route }) })
    await h.engine.reconcileOnce()
    const [current] = await fx.writer.snapshotFresh()
    assert.equal(current.readback?.category, 'version')
    assert.equal(current.attemptId, ended.attemptId)
    assert.equal(current.judgment, 'run_ended_no_submission')
    assert.deepEqual(h.calls, { delivers: [], errors: [] })
  }
})

test('a later model hold preserves both custody veto and the original exhausted attempt escalation', async t => {
  const d = setup(t)
  const fx = fixture({ age: 120_000 })
  t.after(fx.cleanup)
  let ended = await runEnded(fx.writer, await delivered(fx.writer))
  for (let i = 1; i < 3; i++) ended = await advance(fx.writer, ended, { terminal: true })
  d.hold()
  let released = false
  const escalations = []
  const svcCase = ownerCase(7)
  const h = engine(fx, {
    fetchDuePage: async () => ({ ok: true, items: [intent()] }),
    executionObserver: { reconcile() {}, canPlan: () => true, inspect: () => true, mayContinue: () => released },
    checkModel: createWorkflowModelCheck({ layout: d.layout, resolveRouteChain: d.route }),
    readInstanceDetail: async () => detail(svcCase.version),
    escalateAttemptLimit: async (p, authorize) => {
      escalations.push(p.lastAttemptId)
      return svcCase.open(authorize)
    },
  })
  await h.engine.pollOnce()
  assert.deepEqual(escalations, [])
  released = true
  await h.engine.pollOnce()
  await h.engine.pollOnce()
  assert.deepEqual(escalations, [ended.attemptId])
  const [current] = await fx.writer.snapshotFresh()
  assert.equal(current.generation, 3)
  assert.equal(current.escalation.attemptCount, 3)
  assert.deepEqual(h.calls, { delivers: [], errors: [] })
})

test('metadata is negative only: locks, invalid documents and read errors are never positive auth evidence', t => {
  const d = setup(t)
  let at = T0, broken = false
  const check = createWorkflowModelCheck({ layout: d.layout, clock: () => at, resolveRouteChain: id => {
    if (broken) throw new Error('redact')
    return d.route(id)
  } })
  const poll = () => check({ intent: intent(), agentId: AGENT })
  assert.equal(poll().ready, true)
  broken = true
  assert.equal(poll().reason, 'model_dependency_unverified')
  broken = false
  d.hold()
  writeFileSync(d.lock, 'synthetic', { mode: 0o600 })
  assert.equal(poll().reason, 'model_refresh_in_progress')
  assert.equal(readFileSync(d.lock, 'utf8'), 'synthetic')
  renameSync(d.lock, d.lock + '.released')
  for (const data of ['{}', 'x', 'z'.repeat(1100)]) {
    writeFileSync(d.marker, data)
    assert.equal(poll().reason, 'model_dependency_unverified')
    assert.equal(readFileSync(d.marker, 'utf8'), data)
  }
  d.reset()
  symlinkSync(d.file, d.marker)
  assert.equal(poll().ready, false)
  d.reset()
  chmodSync(d.file, 0o644)
  const first = poll()
  assert.equal(first.ready, false)
  at = first.nextCheckAt
  assert.ok(poll().nextCheckAt > first.nextCheckAt)
  assert.deepEqual(alerts(d), [])
  assert.equal(readFileSync(d.file, 'utf8'), 'non-credential fixture')
})

test('failure after plan costs the original generation once, then uses only exact blocked recovery', async t => {
  const d = setup(t)
  let reads = 0
  const h = mount(d, { resolve: id => {
    if (++reads === 3) d.hold()
    return d.route(id)
  } })
  await h.runtime.engine.pollOnce()
  const [plan, block] = h.events()
  assert.equal(block.code, 'target_dependency_unavailable')
  assert.equal(h.sent.length, 0)
  await h.runtime.stop()
  const fresh = mount(d)
  t.after(() => fresh.runtime.stop())
  const recover = () => fresh.runtime.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: 'SYNTHETIC' })
  assert.equal((await recover()).evidenceClass, 'target_dependency_unavailable')
  assert.deepEqual(fresh.events(), [plan, block])
  d.reset()
  assert.equal((await recover()).outcome, 'RECOVERED_RUN_ADMITTED')
  await recover()
  assert.deepEqual(fresh.sent.map(x => x.requestId), [plan.attemptId])
  assert.equal(fresh.events().filter(e => e.kind === 'attempt_planned').length, 1)
})

test('the production mount requires current dispatch even for an unversioned first attempt', async t => {
  const d = setup(t)
  const h = mount(d, { items: [] })
  const { ledger, engine } = h.runtime
  t.after(() => engine.stop())
  await ledger.beginAttemptIfAbsent(intent())
  await ledger.recordResolutionBlocked({ nodeVisitId: VISIT, code: 'agent_mapping_missing' })
  const r = await engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: 'SYNTHETIC' })
  assert.equal(r.evidenceClass, 'dispatch_unverified')
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.events().map(x => x.kind), ['attempt_planned', 'resolution_blocked'])
})

test('restart of a planned Owner continuation cannot bypass the shared model hold', async t => {
  const d = setup(t)
  const fx = fixture()
  t.after(fx.cleanup)
  await runEnded(fx.writer, await delivered(fx.writer))
  const planned = await fx.writer.beginAttemptIfAbsent(intent(), undefined, undefined,
    () => ({ preDeliveryWorkflowStateVersion: 12, assistanceResume: ownerEvidence() }), () => true)
  assert.equal(planned.created, true)
  const h = engine(fx, { fetchDuePage: async () => ({ ok: true, items: [intent()] }),
    readInstanceDetail: async () => detail(12),
    checkModel: createWorkflowModelCheck({ layout: d.layout, resolveRouteChain: d.route }) })
  d.hold()
  await h.engine.reconcileOnce()
  const [a] = await fx.writer.snapshotFresh()
  assert.equal(a.phase, 'resolution_blocked')
  assert.equal(a.attemptId, planned.attempt.attemptId)
  assert.deepEqual(h.calls.delivers, [])
  d.reset()
  const r = await h.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: 'SYNTHETIC' })
  assert.equal(r.outcome, 'RECOVERED_RUN_ADMITTED')
  assert.deepEqual(h.calls.delivers.map(x => x.requestId), [a.attemptId])
})
