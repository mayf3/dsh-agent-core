import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { TurnReconciliationStore } from '../src/reconciliation/store.js'
import { operatorExactGenerationRecovery } from '../src/operator-exact-generation-recovery.js'

const AGENT = 'agt_recovery-test'
const GENERATION = 23

async function durableBytes(dir) {
  const files = {}
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) await visit(child)
      else files[relative(dir, child)] = createHash('sha256').update(await readFile(child)).digest('hex')
    }
  }
  await visit(dir)
  return files
}

async function fixture(t, { restart = false, terminated = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'exact-recovery-guard-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const persistenceFile = join(dir, 'recovery.json')
  let store = new TurnReconciliationStore({ runtimeEpoch: 'epoch-before', persistenceFile })
  // Model a known Agent's issuance table. This historical source base omits
  // evictedRanges in its first-Agent initializer; that unrelated defect is not
  // part of this repair. The same complete fixture is used with installed code.
  store.discriminatorSeq = 1
  store.issuance.set(AGENT, {
    discriminator: 1, maxIssuedTurnSeq: 0, evictedThroughTurnSeq: 0,
    evictedSparseSeqs: new Set(), evictedThroughGeneration: 0,
    evictedGenerations: new Map(), evictedRanges: [], generations: new Map(),
  })
  const handle = store.mintTurnExecution({ agentId: AGENT, processGeneration: GENERATION, sessionId: 'fixture' })
  store.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'fixture', deadlineAtWallMs: Date.now() })
  store.markOutcomeUnknown(handle, { source: 'turn_deadline_exceeded' })
  if (terminated) {
    store.claimRecovery(handle, { operationId: 'fixture-reap', claimantRuntimeEpoch: 'epoch-before' })
    store.commitRecoveryShutdown(handle)
    store.settleLate(handle, {
      lateOutcome: 'terminated_without_outcome', terminationEvidence: 'child_real_exit', exitObserved: true,
    })
    store.markRegistryCleanupBlocked(handle)
  }
  if (restart) {
    store = new TurnReconciliationStore({ runtimeEpoch: 'epoch-after', persistenceFile })
    if (!terminated) store.markRecoveryBlocked(handle, ['live_generation_ownership'], 'runtime_restart_ownership_unavailable')
  }
  assert.equal(store.businessAdmissionStatus().ready, true)
  return { dir, store, handle, persistenceFile }
}

function dependencies(store, { slot = { state: 'EMPTY' }, processes = [] } = {}) {
  const effects = { clearCalls: 0, ensureCalls: 0, spawnCalls: 0, audits: [] }
  const clear = store.markFenceCleared.bind(store)
  store.markFenceCleared = (...args) => { effects.clearCalls += 1; return clear(...args) }
  return {
    effects,
    reconciliationStore: store,
    registrySnapshot: () => processes,
    lifecycleSlotSnapshot: () => slot,
    ensureRunning: async agentId => {
      effects.ensureCalls += 1
      const fence = store.activeFenceForAgent(agentId)
      if (fence !== null) throw Object.assign(new Error('another exact fence still blocks admission'), {
        code: 'AGENT_PROCESS_TURN_FENCED', fencedBy: fence.handle,
      })
      effects.spawnCalls += 1
      return { agentId, pid: 4242 }
    },
    audit: async event => effects.audits.push(event),
  }
}

async function captured(action) {
  try { return { value: await action(), error: null } } catch (error) { return { value: null, error } }
}

for (const [name, slot, processes] of [
  ['EMPTY', { state: 'EMPTY' }, []],
  ['newer generation', { state: 'READY', generation: 24 }, [{ agentId: AGENT, generation: 24, alive: true }]],
]) {
  test(`restart-lost + ${name} refuses before fence mutation and preserves UNKNOWN`, async t => {
    const { dir, store, handle } = await fixture(t, { restart: true })
    const deps = dependencies(store, { slot, processes })
    const before = store.getTurnReconciliation(handle)
    const bytes = await durableBytes(dir)
    const { error } = await captured(() => operatorExactGenerationRecovery({ agentId: AGENT, generation: GENERATION }, deps))
    const memoryUnchanged = JSON.stringify(store.getTurnReconciliation(handle)) === JSON.stringify(before)
    const bytesUnchanged = JSON.stringify(await durableBytes(dir)) === JSON.stringify(bytes)
    t.diagnostic(JSON.stringify({ errorCode: error?.code ?? null, clearCalls: deps.effects.clearCalls,
      spawnCalls: deps.effects.spawnCalls, memoryUnchanged, bytesUnchanged,
      admissionReady: store.businessAdmissionStatus().ready }))
    assert.equal(deps.effects.clearCalls, 0, 'absence of a current owner must not reach the mutation')
    assert.equal(error?.code, 'TERMINATION_PROOF_UNAVAILABLE')
    assert.equal(deps.effects.spawnCalls, 0)
    assert.equal(memoryUnchanged, true)
    assert.equal(bytesUnchanged, true)
    assert.equal(store.getTurnReconciliation(handle).snapshot.initialOutcome, 'outcome_unknown')
    assert.equal(store.getTurnReconciliation(handle).snapshot.fenceState, 'active')
  })
}

test('operator flag cannot bypass the store termination gate', async t => {
  const { dir, store, handle } = await fixture(t, { restart: true })
  const before = store.getTurnReconciliation(handle)
  const bytes = await durableBytes(dir)
  const { value, error } = await captured(() => store.markFenceCleared(handle, { operator: true }))
  const memoryUnchanged = JSON.stringify(store.getTurnReconciliation(handle)) === JSON.stringify(before)
  const bytesUnchanged = JSON.stringify(await durableBytes(dir)) === JSON.stringify(bytes)
  t.diagnostic(JSON.stringify({ value, errorCode: error?.code ?? null, memoryUnchanged, bytesUnchanged }))
  assert.equal(error, null, 'the core gate must refuse before the generic durable projection validator')
  assert.equal(value, false)
  assert.equal(memoryUnchanged, true)
  assert.equal(bytesUnchanged, true)
})

test('settlement without exact termination evidence cannot release a fence', async t => {
  const { dir, store, handle } = await fixture(t)
  store.settleLate(handle, { lateOutcome: 'terminated_without_outcome' })
  const before = store.getTurnReconciliation(handle)
  const bytes = await durableBytes(dir)
  const deps = dependencies(store)
  const { error } = await captured(() => operatorExactGenerationRecovery({ agentId: AGENT, generation: GENERATION }, deps))
  assert.equal(error?.code, 'TERMINATION_PROOF_UNAVAILABLE')
  assert.equal(deps.effects.clearCalls, 0)
  assert.equal(store.markFenceCleared(handle, { operator: true }), false)
  assert.deepEqual(store.getTurnReconciliation(handle), before)
  assert.deepEqual(await durableBytes(dir), bytes)
})

test('child-exit label without durable exit observation cannot release a fence', async t => {
  const { store, handle } = await fixture(t)
  store.settleLate(handle, { lateOutcome: 'terminated_without_outcome', terminationEvidence: 'child_real_exit' })
  assert.equal(store.markFenceCleared(handle, { operator: true }), false)
  assert.equal(store.getTurnReconciliation(handle).snapshot.fenceState, 'active')
})

test('durable real exit still requires successful registry cleanup at the store gate', async t => {
  const { store, handle } = await fixture(t, { terminated: true })
  assert.equal(store.markFenceCleared(handle, { operator: true }), false)
  store.recordRecoveryAction(handle, { action: 'registry_cleanup', result: 'succeeded', reasonCode: 'exact_reap_empty' })
  assert.equal(store.markFenceCleared(handle), true)
  const result = store.getTurnReconciliation(handle)
  assert.equal(result.snapshot.initialOutcome, 'outcome_unknown')
  assert.equal(result.snapshot.lateOutcome, 'terminated_without_outcome')
  assert.equal(result.snapshot.fenceState, 'cleared')
  assert.equal(result.snapshot.recoveryState, 'settled')
})

test('exact durable real exit plus current registry cleanup permits targeted recovery after restart', async t => {
  const { store, handle, persistenceFile } = await fixture(t, { terminated: true, restart: true })
  assert.equal(store.unresolvedRecoveryRecords().length, 0, 'cleanup-pending settled records are absent from unresolved results')
  const deps = dependencies(store)
  const result = await operatorExactGenerationRecovery({ agentId: AGENT, generation: GENERATION }, deps)
  assert.equal(result.result, 'recovered')
  assert.equal(deps.effects.clearCalls, 1)
  assert.equal(deps.effects.spawnCalls, 1)
  const reopened = new TurnReconciliationStore({ runtimeEpoch: 'epoch-final', persistenceFile })
  assert.equal(reopened.businessAdmissionStatus().ready, true)
  const snapshot = reopened.getTurnReconciliation(handle).snapshot
  assert.equal(snapshot.initialOutcome, 'outcome_unknown')
  assert.equal(snapshot.lateOutcome, 'terminated_without_outcome')
  assert.ok(snapshot.outcome == null, 'termination-only recovery does not fabricate a business outcome')
  assert.equal(snapshot.terminationEvidence, 'child_real_exit')
  assert.equal(snapshot.fenceState, 'cleared')
  assert.ok(snapshot.attemptedActions.some(row => row.action === 'registry_cleanup' && row.result === 'succeeded'))
})

test('an exact live registry owner refuses cleanup even after durable termination is reported', async t => {
  const { store, handle } = await fixture(t, { terminated: true })
  const deps = dependencies(store, { slot: { state: 'REAP', generation: GENERATION } })
  await assert.rejects(() => operatorExactGenerationRecovery({ agentId: AGENT, generation: GENERATION }, deps),
    error => error.code === 'LIVE_GENERATION_OWNERSHIP')
  assert.equal(deps.effects.clearCalls, 0)
  assert.equal(deps.effects.spawnCalls, 0)
  assert.equal(store.getTurnReconciliation(handle).snapshot.fenceState, 'active')
})


test('cleanup of one generation preserves another UNKNOWN fence and a retry cannot claim recovery', async t => {
  const { store, handle } = await fixture(t, { terminated: true })
  const other = store.mintTurnExecution({ agentId: AGENT, processGeneration: 24, sessionId: 'another-fixture' })
  store.markAdmitted(other, { eventWatermarkSeq: 0, promptRequestId: 'other', deadlineAtWallMs: Date.now() })
  store.markOutcomeUnknown(other, { source: 'turn_deadline_exceeded' })
  store.markRecoveryBlocked(other, ['live_generation_ownership'], 'runtime_restart_ownership_unavailable')
  const untouched = store.getTurnReconciliation(other)
  const deps = dependencies(store)
  await assert.rejects(() => operatorExactGenerationRecovery({ agentId: AGENT, generation: GENERATION }, deps),
    error => error.code === 'AGENT_PROCESS_TURN_FENCED' && error.fencedBy === other)
  assert.equal(deps.effects.spawnCalls, 0)
  assert.equal(deps.effects.ensureCalls, 1)
  assert.deepEqual(deps.effects.audits.map(event => event.result), ['fence_cleared'])
  assert.equal(store.getTurnReconciliation(handle).snapshot.fenceState, 'cleared')
  assert.deepEqual(store.getTurnReconciliation(other), untouched)
  const cleared = store.getTurnReconciliation(handle)
  await assert.rejects(() => operatorExactGenerationRecovery({ agentId: AGENT, generation: GENERATION }, deps),
    error => error.code === 'RECOVERY_RECORD_NOT_FOUND')
  assert.equal(deps.effects.ensureCalls, 1)
  assert.equal(deps.effects.clearCalls, 1)
  assert.deepEqual(store.getTurnReconciliation(handle), cleared)
  assert.deepEqual(store.getTurnReconciliation(other), untouched)
})
