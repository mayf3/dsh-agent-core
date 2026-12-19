import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TurnReconciliationStore } from '../../src/reconciliation/store.js'
import {
  abandonmentDeclarationRegistryPathFor,
  DURABLE_RECOVERY_VERSION,
} from '../../src/reconciliation/durable-file.js'
import { RECONCILIATION_CAPS } from '../../src/reconciliation/capacity.js'
import { createProcessRegistry } from '../../src/process-registry.js'
import { createRecoveryAdmission } from '../../src/reconciliation/admission.js'

function makeTempDir(prefix = 'chat-avail-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('Total Load Compatibility: legacy abandonment registry with >32 declarations (e.g. 46) loads without blocking admission', (t) => {
  const dir = makeTempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'turn-recovery-v3.json')

  // Seed a clean v3 store first
  const seed = new TurnReconciliationStore({ persistenceFile: file })
  assert.equal(seed.businessAdmissionStatus().ready, true)

  // Write a valid legacy abandonment registry with 46 declarations (matching prod incident)
  const declarations = Array.from({ length: 46 }, (_, i) => ({
    declarationId: `decl-legacy-${i + 1}`,
    agentId: 'main',
    handles: [],
    declaredAt: 1700000000000 + i * 1000,
  }))
  writeFileSync(
    abandonmentDeclarationRegistryPathFor(file),
    JSON.stringify({ version: DURABLE_RECOVERY_VERSION, declarations }),
    'utf8',
  )

  const reopened = new TurnReconciliationStore({ persistenceFile: file })
  assert.deepEqual(reopened.businessAdmissionStatus(), { ready: true, reason: null })
  assert.equal(reopened.adminAbandonmentDeclarations.length, 46)
})

test('Total Load Compatibility: legacy store with >MAX_RUNTIME_EPOCHS (e.g. 260) compacts on load without blocking admission', (t) => {
  const dir = makeTempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'turn-recovery-v3.json')

  const seed = new TurnReconciliationStore({ persistenceFile: file })
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  const extraCount = RECONCILIATION_CAPS.MAX_RUNTIME_EPOCHS + 8
  const legacyEpochs = [raw.runtimeEpoch]
  for (let i = 1; i < extraCount; i += 1) {
    legacyEpochs.push(`legacy-epoch-${i}`)
  }
  raw.runtimeEpochs = legacyEpochs
  writeFileSync(file, JSON.stringify(raw), 'utf8')

  const reopened = new TurnReconciliationStore({ persistenceFile: file })
  assert.deepEqual(reopened.businessAdmissionStatus(), { ready: true, reason: null })
  // Loaded epochs were compacted to cap (+1 for newly minted current epoch before next persist)
  assert.ok(reopened.runtimeEpochs.size <= RECONCILIATION_CAPS.MAX_RUNTIME_EPOCHS + 1)
})

test('Auxiliary Fault Store Isolation: corrupt .faults.json degrades observability only and never blocks chat admission', (t) => {
  const dir = makeTempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'turn-recovery-v3.json')

  new TurnReconciliationStore({ persistenceFile: file })
  writeFileSync(`${file}.faults.json`, '{not-valid-json', 'utf8')

  const reopened = new TurnReconciliationStore({ persistenceFile: file })
  assert.deepEqual(reopened.businessAdmissionStatus(), { ready: true, reason: null })
  assert.equal(reopened.faultStoreDegraded, true)
})

test('Recoverable Write-Failure Escape: transient durable_store_unavailable recovers via tryRecoverDurableWrite()', (t) => {
  const dir = makeTempDir()
  t.after(() => {
    try { chmodSync(dir, 0o700) } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  })
  const file = join(dir, 'turn-recovery-v3.json')

  const store = new TurnReconciliationStore({ persistenceFile: file })
  assert.equal(store.businessAdmissionStatus().ready, true)

  // Simulate transient write failure (read-only directory)
  chmodSync(dir, 0o500)
  assert.throws(() => store.persistDurable())
  assert.equal(store.businessAdmissionStatus().ready, false)
  assert.equal(store.businessAdmissionStatus().reason, 'durable_store_unavailable')

  // While still unwritable, recovery returns false and remains blocked
  assert.equal(store.tryRecoverDurableWrite(), false)
  assert.equal(store.businessAdmissionStatus().ready, false)

  // Restore directory writability -> self-heals without restart
  chmodSync(dir, 0o700)
  assert.equal(store.tryRecoverDurableWrite(), true)
  assert.deepEqual(store.businessAdmissionStatus(), { ready: true, reason: null })

  // Contrast: durable_store_invalid is NOT cleared by tryRecoverDurableWrite()
  store.startupBlockedReason = 'durable_store_invalid'
  assert.equal(store.tryRecoverDurableWrite(), false)
  assert.equal(store.startupBlockedReason, 'durable_store_invalid')
})

test('Interactive Chat Non-Interference: managed_tx fence blocks managed_tx but never blocks interactive_chat', () => {
  const store = new TurnReconciliationStore()
  const handle = store.mintTurnExecution({
    agentId: 'main',
    processGeneration: 1,
    sessionId: 'wf-run-1',
    callerCorrelation: { occurrenceId: 'occ-1', runId: 'run-1', requestId: 'req-1' },
    trafficPlane: 'managed_tx',
  })
  store.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'p1', deadlineAtWallMs: Date.now() + 5000 })
  store.markOutcomeUnknown(handle, { source: 'timeout', missingEvidence: ['exact_terminal'] })

  const admission = createRecoveryAdmission(store, {})
  // Managed transactional plane IS fenced (safety preserved)
  const managedBlocker = store.admissionBlockerForAgent('main', { plane: 'managed_tx' })
  assert.equal(managedBlocker?.handle, handle)
  assert.throws(
    () => admission.assertUnfenced('main', { plane: 'managed_tx' }),
    (err) => err?.status === 'not_admitted' && err?.fencedBy === handle,
  )

  // Interactive human chat plane is NOT blocked by a managed_tx fence (liveness guaranteed)
  const chatBlocker = store.admissionBlockerForAgent('main', { plane: 'interactive_chat' })
  assert.equal(chatBlocker, null)
  assert.doesNotThrow(() => admission.assertUnfenced('main', { plane: 'interactive_chat' }))

  // Whereas an interactive_chat fence (trafficPlane: null or 'interactive_chat') still fences interactive_chat
  const chatHandle = store.mintTurnExecution({
    agentId: 'other-agent',
    processGeneration: 1,
    sessionId: 'main',
    trafficPlane: 'interactive_chat',
  })
  store.markAdmitted(chatHandle, { eventWatermarkSeq: 0, promptRequestId: 'p2', deadlineAtWallMs: Date.now() + 5000 })
  store.markOutcomeUnknown(chatHandle, { source: 'timeout', missingEvidence: ['exact_terminal'] })
  assert.equal(store.admissionBlockerForAgent('other-agent', { plane: 'interactive_chat' })?.handle, chatHandle)
})

test('Bounded REAP Liveness: wedged REAP slot rejects within maxReapWaitMs and auto-releases once expired', async () => {
  const store = new TurnReconciliationStore()
  let spawnCount = 0
  let capturedIntegration = null

  const registry = createProcessRegistry({
    log: { log() {}, warn() {}, error() {} },
    cfg: { agentProfile: 'default' },
    workspaceBootstrap: {
      async ensure() {},
      resolveWorkspace: () => '/tmp/ws',
      resolveDshHome: () => '/tmp/home',
    },
    agentDefinition: {
      getAgent: (id) => ({ id, disabled: false }),
    },
    deadlineConfig: { perAgent: () => ({}) },
    reconciliationStore: store,
    resolveProcessConfig: () => ({}),
    provisionHome: () => {},
    switchAgent: () => {},
    getBrokerGateway: () => null,
    maxReapWaitMs: 30,
    processFactory: ({ processGeneration, registryIntegration }) => {
      spawnCount += 1
      capturedIntegration = registryIntegration
      return {
        pid: 10000 + spawnCount,
        processGeneration,
        ownership: { pid: 10000 + spawnCount },
        ownershipToken: `tok-${spawnCount}`,
        state: 'READY',
        spawn() {},
        async ready() {},
        exitPromise: new Promise(() => {}), // never resolves (simulates lost OS exit event)
      }
    },
  })

  const proc1 = await registry.ensureRunning('main')
  assert.equal(proc1.processGeneration, 1)

  // Move slot to REAP and simulate lost OS exit event (casEmpty never called)
  const reapEntry = capturedIntegration.casReap(proc1, 'simulated_wedged_child')
  assert.equal(reapEntry?.state, 'REAP')

  // Immediately after entering REAP (< maxReapWaitMs): must reject AGENT_PROCESS_REAPING
  await assert.rejects(
    () => registry.ensureRunning('main'),
    (err) => err?.code === 'AGENT_PROCESS_REAPING',
  )

  // Wait past maxReapWaitMs -> wedged REAP slot is force-released and generation 2 spawns cleanly
  await new Promise((r) => setTimeout(r, 45))
  const proc2 = await registry.ensureRunning('main')
  assert.equal(proc2.processGeneration, 2)
  assert.equal(spawnCount, 2)
  assert.ok(registry.staleSlotAuditsSnapshot().some((a) => a.detail.includes('reap timeout')))
})
