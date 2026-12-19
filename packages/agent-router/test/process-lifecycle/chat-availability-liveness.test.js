import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, rmSync, utimesSync } from 'node:fs'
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
import { createProductSurfaceConversation } from '../../src/conversation/surface.js'
import { lockedPrivateMutation } from '../../src/conversation/persistence.js'
import { promptFenceError, envelopeCarrier, monotonicNowMs } from '../../src/process/state-machine.js'
import { createDeliveryResilience } from '../../src/process/delivery-resilience.js'
import { turnExecutionMethods } from '../../src/process/turn-execution.js'
import { eventCorrelationMethods } from '../../src/process/event-correlation.js'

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

test('End-to-End Interactive Chat Plane: sendProductSurface bypasses managed_tx fence, forwards trafficPlane, and self-heals transient write failure', async (t) => {
  const dir = makeTempDir()
  t.after(() => {
    try { chmodSync(dir, 0o700) } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  })
  const file = join(dir, 'turn-recovery-v3.json')
  const store = new TurnReconciliationStore({ persistenceFile: file })

  // Fence agent with a background managed_tx outcome_unknown turn
  const handle = store.mintTurnExecution({
    agentId: 'main',
    processGeneration: 1,
    sessionId: 'wf-run-2',
    trafficPlane: 'managed_tx',
  })
  store.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'p-wf', deadlineAtWallMs: Date.now() + 5000 })
  store.markOutcomeUnknown(handle, { source: 'timeout', missingEvidence: ['exact_terminal'] })

  // Trigger transient durable_store_unavailable then restore writability
  chmodSync(dir, 0o500)
  assert.throws(() => store.persistDurable())
  assert.equal(store.businessAdmissionStatus().reason, 'durable_store_unavailable')
  chmodSync(dir, 0o700)

  let capturedOpts = null
  const surface = createProductSurfaceConversation({
    sourceDirectory: dir,
    bindingResolution: {
      getBinding: () => ({ id: 'b1', activeAgentId: 'main', activeSessionId: 'main' }),
      resolveEffectiveWorkspace: () => ({ workspaceId: null, workspacePath: dir }),
    },
    definition: { getAgent: (id) => ({ id, disabled: false }) },
    reconciliationStore: store,
    routeChain: {
      async admitWithRouteChain(_agentId, payload) {
        capturedOpts = payload.opts
        return { ok: true }
      },
    },
    workspaceBootstrap: { async ensureWorkspace() {} },
  })

  const res = await surface.sendProductSurface({
    requestId: 'req-chat-1',
    bindingId: 'b1',
    agentId: 'main',
    message: 'hello',
  })
  assert.equal(res.ok, true)
  assert.equal(capturedOpts?.trafficPlane, 'interactive_chat')
  assert.equal(store.businessAdmissionStatus().ready, true)
})

test('Multi-Layer Plane Passthrough: ensureRunning, ensureRunningForRoute, and promptFenceError allow interactive_chat while blocking managed_tx', async () => {
  const store = new TurnReconciliationStore()
  const handle = store.mintTurnExecution({
    agentId: 'main',
    processGeneration: 1,
    sessionId: 'wf-run-3',
    trafficPlane: 'managed_tx',
  })
  store.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'p-wf-3', deadlineAtWallMs: Date.now() + 5000 })
  store.markOutcomeUnknown(handle, { source: 'timeout', missingEvidence: ['exact_terminal'] })

  // In-process prompt gate
  assert.equal(promptFenceError(store, 'main', { plane: 'interactive_chat' }), null)
  assert.equal(promptFenceError(store, 'main', { plane: 'managed_tx' })?.code, 'AGENT_PROCESS_TURN_FENCED')

  const registry = createProcessRegistry({
    log: { log() {}, warn() {}, error() {} },
    cfg: { agentProfile: 'default' },
    workspaceBootstrap: {
      async ensure() {},
      resolveWorkspace: () => '/tmp/ws',
      resolveDshHome: () => '/tmp/home',
    },
    agentDefinition: { getAgent: (id) => ({ id, disabled: false }) },
    deadlineConfig: { perAgent: () => ({}) },
    reconciliationStore: store,
    resolveProcessConfig: () => ({}),
    provisionHome: () => {},
    switchAgent: () => {},
    getBrokerGateway: () => null,
    processFactory: ({ processGeneration }) => ({
      pid: 20001,
      processGeneration,
      ownership: { pid: 20001 },
      ownershipToken: 'tok-ml-1',
      state: 'READY',
      spawn() {},
      async ready() {},
      exitPromise: new Promise(() => {}),
    }),
  })

  // Process registry gate rejects managed_tx but allows interactive_chat
  await assert.rejects(
    () => registry.ensureRunning('main', { plane: 'managed_tx' }),
    (err) => err?.code === 'AGENT_PROCESS_TURN_FENCED',
  )
  const proc = await registry.ensureRunning('main', { plane: 'interactive_chat' })
  // Generation floor is 1 from the minted managed_tx turn, so the first spawned generation is 2
  assert.equal(proc.processGeneration, 2)

  // Route gate rejects managed_tx but allows interactive_chat
  await assert.rejects(
    () => registry.ensureRunningForRoute('main', { plane: 'managed_tx' }),
    (err) => err?.code === 'AGENT_PROCESS_TURN_FENCED',
  )
  const routeResult = await registry.ensureRunningForRoute('main', { plane: 'interactive_chat' })
  assert.equal(routeResult.status, 'ready')
  assert.equal(routeResult.proc.processGeneration, 2)
})

test('Bounded REAP Liveness on Route Gate: ensureRunningForRoute returns reaping within maxReapWaitMs and force-releases once expired', async () => {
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
    agentDefinition: { getAgent: (id) => ({ id, disabled: false }) },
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
        pid: 30000 + spawnCount,
        processGeneration,
        ownership: { pid: 30000 + spawnCount },
        ownershipToken: `tok-rg-${spawnCount}`,
        state: 'READY',
        spawn() {},
        async ready() {},
        exitPromise: new Promise(() => {}),
      }
    },
  })

  const r1 = await registry.ensureRunningForRoute('main', { plane: 'interactive_chat' })
  assert.equal(r1.status, 'ready')
  assert.equal(r1.proc.processGeneration, 1)

  capturedIntegration.casReap(r1.proc, 'simulated_route_gate_wedged_child')
  const rReaping = await registry.ensureRunningForRoute('main', { plane: 'interactive_chat' })
  assert.equal(rReaping.status, 'reaping')

  await new Promise((r) => setTimeout(r, 45))
  const r2 = await registry.ensureRunningForRoute('main', { plane: 'interactive_chat' })
  assert.equal(r2.status, 'ready')
  assert.equal(r2.proc.processGeneration, 2)
  assert.equal(spawnCount, 2)
  assert.ok(registry.staleSlotAuditsSnapshot().some((a) => a.detail.includes('reap timeout')))
})

test('Corrupt Lock Bounded Recovery: lockedPrivateMutation rejects fresh corrupt .lock and reclaims stale corrupt .lock', (t) => {
  const dir = makeTempDir('chat-lock-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  chmodSync(dir, 0o700)
  const target = join(dir, 'conversation.json')
  const lockFile = `${target}.lock`

  // Write a truncated/corrupt .lock file (simulating crash mid-write)
  writeFileSync(lockFile, '{', { mode: 0o600 })

  // While fresh (< staleLockMs), must fail closed
  assert.throws(
    () => lockedPrivateMutation(target, () => 'should-not-run', { staleLockMs: 60_000 }),
    /storage lock unavailable/,
  )

  // Age the corrupt lock past staleLockMs -> safely unlinked and mutation succeeds
  const past = new Date(Date.now() - 5_000)
  utimesSync(lockFile, past, past)
  const result = lockedPrivateMutation(target, () => 'recovered-ok', { staleLockMs: 1_000 })
  assert.equal(result, 'recovered-ok')
})

test('Pre-Admission Pipe Failure Auto-Recovery: session/prepare write EPIPE and stdin-not-writable retire broken child and succeed on fresh generation', async (t) => {
  const dir = makeTempDir('chat-epipe-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  for (const errCode of ['AGENT_PROCESS_PROMPT_WRITE_FAILED', 'AGENT_PROCESS_STDIN_NOT_WRITABLE']) {
    const resilience = createDeliveryResilience({
      log: { log() {}, warn() {}, error() {} },
      deadLetterDirectory: dir,
      transportRetry: { baseDelayMs: 1, sleep: async () => {} },
    })
    let gen = 0
    let retiredGen1 = false
    const acquire = async () => {
      gen += 1
      const currentGen = gen
      return {
        processGeneration: currentGen,
        pid: 40000 + currentGen,
        state: 'READY',
        exit: undefined,
        turnInFlight: false,
        executions: new Map(),
        async prepareDelivery() {
          if (currentGen === 1) {
            const err = envelopeCarrier('failed', null, errCode,
              'stdin write for session/prepare failed (agent agt_build-in-public-agent): write EPIPE',
              { source: 'prompt_write_failed', deliveryPreparation: true })
            throw err
          }
          return { version: 1, ready: true, sessionId: 'main' }
        },
        async shutdown() {
          if (currentGen === 1) retiredGen1 = true
          this.state = 'EXITED'
          this.exit = { code: null, signal: 'SIGKILL' }
        },
      }
    }
    const result = await resilience.run({
      agentId: 'agt_build-in-public-agent',
      route: { routeRef: 'primary' },
      sessionId: 'main',
      message: 'hello build in public',
      opts: { trafficPlane: 'interactive_chat', conversationSource: { requestId: 'req-epipe' } },
      deadlineMono: monotonicNowMs() + 5000,
      acquire,
      onAcquired() {},
      invoke: async (proc) => ({ accepted: true, gen: proc.processGeneration }),
    })
    assert.equal(retiredGen1, true, `${errCode}: broken generation 1 must be retired`)
    assert.equal(result.accepted, true, `${errCode}: retry on generation 2 must succeed`)
    assert.equal(result.gen, 2)
  }
})

test('In-Process Queue Non-Interference: managed_tx outcome_unknown fence never rejects or blocks interactive_chat in turnQueueEntries', async () => {
  const store = new TurnReconciliationStore()
  const mtxHandle = store.mintTurnExecution({
    agentId: 'main',
    processGeneration: 1,
    sessionId: 'wf-run-q',
    trafficPlane: 'managed_tx',
  })
  store.markAdmitted(mtxHandle, { eventWatermarkSeq: 0, promptRequestId: 'p-q', deadlineAtWallMs: Date.now() + 5000 })
  store.markOutcomeUnknown(mtxHandle, { source: 'timeout', missingEvidence: ['exact_terminal'] })

  const dispatched = []
  const fakeProc = Object.assign({}, turnExecutionMethods, eventCorrelationMethods, {
    agentId: 'main',
    state: 'READY',
    store,
    activeUnknownFences: new Map(),
    activeUnknownFence: null,
    turnInFlight: true,
    turnQueueEntries: [],
    queuedPromptBytes: 0,
    auditBounded() {},
    async runPromptExecution(entry) {
      dispatched.push({ plane: entry.opts?.trafficPlane, text: entry.text })
      entry.resolve({ ok: true, text: entry.text })
    },
  })

  // Enqueue one managed_tx turn and one interactive_chat turn while turnInFlight=true
  const mtxPromise = fakeProc.enqueuePromptExecution('turn', 'wf-run-q', 'bg', { trafficPlane: 'managed_tx' })
  const chatPromise = fakeProc.enqueuePromptExecution('turn', 'main', 'hi human', { trafficPlane: 'interactive_chat' })

  // Installing the managed_tx unknown fence rejects the queued managed_tx turn, NOT the interactive_chat turn
  fakeProc.installUnknownFence({ handle: mtxHandle, sessionId: 'wf-run-q' })
  await assert.rejects(() => mtxPromise, (err) => err?.code === 'AGENT_PROCESS_TURN_FENCED')

  // Once in-flight slot frees, drainTurnQueue dispatches the queued interactive_chat turn cleanly
  fakeProc.turnInFlight = false
  fakeProc.drainTurnQueue()
  const chatRes = await chatPromise
  assert.deepEqual(chatRes, { ok: true, text: 'hi human' })
  assert.deepEqual(dispatched, [{ plane: 'interactive_chat', text: 'hi human' }])
})
