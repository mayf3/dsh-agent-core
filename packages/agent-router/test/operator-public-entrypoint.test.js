import assert from 'node:assert/strict'
import test from 'node:test'
import { publicRecoveryFixture, RECOVERY_AGENT } from './helpers/public-recovery-service.js'

const exact = fx => ({ agentId: RECOVERY_AGENT, generation: fx.first.processGeneration })

async function captured(action) {
  try { return { result: await action(), error: null } }
  catch (error) { return { result: null, error } }
}

test('published recovery service cannot clear a live REAP slot', async t => {
  const fx = await publicRecoveryFixture(t)
  const handle = fx.unknown()
  fx.first.fixtureRegistry.casReap(fx.first, 'controlled-public-entrypoint-test')
  const slot = fx.router.lifecycleSlotSnapshot(RECOVERY_AGENT)
  const bytes = await fx.bytes()
  const { result, error } = await captured(() => fx.router.operatorExactGenerationRecovery(exact(fx)))
  t.diagnostic(JSON.stringify({ code: error?.code ?? null, rawCleared: result?.cleared ?? false,
    slotBefore: slot.state, slotAfter: fx.router.lifecycleSlotSnapshot(RECOVERY_AGENT).state,
    fakeChildren: fx.processes.length, fence: fx.store.getTurnReconciliation(handle).snapshot.fenceState }))
  assert.equal(error?.code, 'LIVE_GENERATION_OWNERSHIP')
  assert.deepEqual(fx.router.lifecycleSlotSnapshot(RECOVERY_AGENT), slot)
  assert.deepEqual(await fx.bytes(), bytes)
  assert.equal(fx.processes.length, 1)
  fx.noBusinessDispatch()
})

test('published recovery service rejects an EMPTY slot without exact durable termination', async t => {
  const fx = await publicRecoveryFixture(t)
  const handle = fx.unknown()
  await fx.exitFirst()
  const before = fx.store.getTurnReconciliation(handle)
  const bytes = await fx.bytes()
  await assert.rejects(async () => fx.router.operatorExactGenerationRecovery(exact(fx)), { code: 'TERMINATION_PROOF_UNAVAILABLE' })
  assert.deepEqual(fx.store.getTurnReconciliation(handle), before)
  assert.deepEqual(await fx.bytes(), bytes)
  assert.equal(fx.processes.length, 1)
  fx.noBusinessDispatch()
})

test('published recovery service reaches the guard, clears exact proven fence and starts one fake replacement', async t => {
  const fx = await publicRecoveryFixture(t)
  const handle = await fx.terminated()
  const events = []
  const result = await fx.router.operatorExactGenerationRecovery(exact(fx), { audit: event => events.push(event) })
  assert.equal(result.result, 'recovered')
  assert.equal(result.handle, handle)
  assert.equal(result.process, fx.processes[1])
  assert.equal(fx.processes.length, 2)
  assert.ok(result.process.processGeneration > fx.first.processGeneration)
  assert.equal(fx.store.getTurnReconciliation(handle).snapshot.initialOutcome, 'outcome_unknown')
  assert.equal(fx.store.getTurnReconciliation(handle).snapshot.fenceState, 'cleared')
  assert.deepEqual(events.map(event => event.result), ['fence_cleared', 'spawned'])
  assert.equal(fx.router.lifecycleSlotSnapshot(RECOVERY_AGENT).state, 'READY')
  fx.noBusinessDispatch()
})

test('published recovery service preserves generation and exact-input checks', async t => {
  const fx = await publicRecoveryFixture(t)
  await fx.terminated()
  const bytes = await fx.bytes()
  await assert.rejects(async () => fx.router.operatorExactGenerationRecovery({ ...exact(fx), generation: 99 }), { code: 'RECOVERY_RECORD_NOT_FOUND' })
  await assert.rejects(async () => fx.router.operatorExactGenerationRecovery({ ...exact(fx), all: true }), { code: 'INVALID_RECOVERY_REQUEST' })
  assert.deepEqual(await fx.bytes(), bytes)
  assert.equal(fx.processes.length, 1)
  fx.noBusinessDispatch()
})

test('public recovery keeps another generation fenced at the real ensureRunning gate', async t => {
  const fx = await publicRecoveryFixture(t)
  const old = await fx.terminated()
  const other = fx.unknown(fx.first.processGeneration + 1)
  await assert.rejects(async () => fx.router.operatorExactGenerationRecovery(exact(fx)), { code: 'AGENT_PROCESS_TURN_FENCED' })
  assert.equal(fx.store.getTurnReconciliation(old).snapshot.fenceState, 'cleared')
  assert.equal(fx.store.getTurnReconciliation(other).snapshot.fenceState, 'active')
  assert.equal(fx.processes.length, 1)
  fx.noBusinessDispatch()
})

test('public recovery still obeys the real disabled-Agent startup gate after valid cleanup', async t => {
  const fx = await publicRecoveryFixture(t)
  const handle = await fx.terminated()
  fx.definition.disabled = true
  await assert.rejects(async () => fx.router.operatorExactGenerationRecovery(exact(fx)), { code: 'AGENT_DISABLED' })
  assert.equal(fx.store.getTurnReconciliation(handle).snapshot.fenceState, 'cleared')
  assert.equal(fx.processes.length, 1)
  fx.noBusinessDispatch()
})
