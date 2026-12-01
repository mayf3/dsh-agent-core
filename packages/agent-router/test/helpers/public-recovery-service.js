import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentProcess } from '../../src/process.js'
import { apply as applyRouter } from '../../src/index.js'
import { makeFakeChild } from './fake-child.js'

export const RECOVERY_AGENT = 'agt_public-recovery'
const tick = () => new Promise(resolve => setImmediate(resolve))
let nextFakePid = 51_000

// The production AgentProcess/parser/registry run, but spawn() only attaches the
// existing in-memory fake child. No OS child, model, prompt or tool is started.
class IsolatedProcess extends AgentProcess {
  spawn() {
    this.counters.spawnAttempts += 1
    this.fakeChild = makeFakeChild({ pid: nextFakePid++ })
    return this.attachChild(this.fakeChild)
  }
  async ready() {
    const ready = super.ready()
    await tick()
    const initialize = this.fakeChild.writes.find(row => row.method === 'initialize')
    assert.ok(initialize, 'the actual AgentProcess emitted initialize to the fake child')
    this.fakeChild.stdout.handler(`${JSON.stringify({ id: initialize.id, result: { registeredProviders: [this.provider] } })}\n`)
    return ready
  }
}

export async function publicRecoveryFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'public-recovery-service-'))
  const persistenceFile = join(dir, 'recovery.json')
  const definition = { id: RECOVERY_AGENT, name: 'Public recovery fixture', disabled: false }
  const definitionService = {
    listAgents: () => [definition],
    getAgent: id => {
      if (id !== RECOVERY_AGENT) throw Object.assign(new Error('unknown fixture agent'), { code: 'AGENT_NOT_FOUND' })
      return definition
    },
    getDefaultAgent: () => definition,
    resolveAgentRef: () => definition,
  }
  const bootstrap = {
    ensure: async () => ({ workspace: join(dir, 'workspace'), dshHome: join(dir, 'home') }),
    resolveWorkspace: () => join(dir, 'workspace'),
    resolveDshHome: () => join(dir, 'home'),
  }
  const services = new Map([['agentDefinition', definitionService], ['workspaceBootstrap', bootstrap]])
  const disposers = []
  const ctx = {
    get: name => services.get(name),
    provide: (name, value) => { services.set(name, value) },
    effect: effect => { const dispose = effect(); disposers.push(dispose); return dispose },
  }
  const processes = []
  let store
  const router = applyRouter(ctx, {
    bindingsStoreFile: join(dir, 'bindings.json'), reconciliationStoreFile: persistenceFile,
    productionRoot: dir, defaultAgentId: RECOVERY_AGENT, defaultSessionId: 'main',
    agentProfile: 'agent-core-production', processHealthIntervalMs: 3_600_000,
    provisionHome: () => {},
    processFactory: options => {
      store = options.reconciliationStore
      const proc = new IsolatedProcess(options)
      proc.fixtureRegistry = options.registryIntegration
      processes.push(proc)
      return proc
    },
  })
  assert.equal(ctx.get('agentRouter'), router, 'test uses the actually published service object')
  t.after(async () => {
    for (const proc of processes) {
      if (proc.exit === undefined) proc.fakeChild.handlers.exit?.(0, null)
    }
    await tick()
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(dir, { recursive: true, force: true })
  })
  const first = await router.ensureRunning(RECOVERY_AGENT)
  assert.equal(processes.length, 1)

  function unknown(generation = first.processGeneration) {
    // Complete known-Agent fixture shared by the historical and installed
    // stores. The carrier's unrelated first-Agent evictedRanges initializer
    // defect is not repaired or relied on by this entrypoint test.
    if (!store.issuance.has(RECOVERY_AGENT)) {
      store.discriminatorSeq = 1
      store.issuance.set(RECOVERY_AGENT, {
        discriminator: 1, maxIssuedTurnSeq: 0, evictedThroughTurnSeq: 0,
        evictedSparseSeqs: new Set(), evictedThroughGeneration: 0,
        evictedGenerations: new Map(), evictedRanges: [], generations: new Map(),
      })
    }
    const handle = store.mintTurnExecution({ agentId: RECOVERY_AGENT, processGeneration: generation, sessionId: 'fixture' })
    store.markAdmitted(handle, { eventWatermarkSeq: 0, promptRequestId: 'controlled-fixture', deadlineAtWallMs: Date.now() })
    store.markOutcomeUnknown(handle, { source: 'turn_deadline_exceeded' })
    return handle
  }
  async function exitFirst() {
    if (first.exit === undefined) first.fakeChild.handlers.exit?.(0, null)
    await first.exitPromise
    await tick()
    assert.equal(router.lifecycleSlotSnapshot(RECOVERY_AGENT).state, 'EMPTY')
  }
  async function terminated() {
    const handle = unknown()
    store.claimRecovery(handle, { operationId: 'public-fixture-reap', claimantRuntimeEpoch: store.runtimeEpoch })
    store.commitRecoveryShutdown(handle)
    await exitFirst()
    // These are controlled authoritative input facts for the public guard;
    // this fixture does not claim to test the whole automatic REAP protocol.
    store.settleLate(handle, { lateOutcome: 'terminated_without_outcome', terminationEvidence: 'child_real_exit', exitObserved: true })
    store.markRegistryCleanupBlocked(handle)
    return handle
  }
  function noBusinessDispatch() {
    assert.equal(processes.flatMap(proc => proc.fakeChild.writes).filter(row => row.method === 'session/prompt').length, 0)
    assert.equal(processes.flatMap(proc => proc.fakeChild.killSignals).length, 0)
  }
  return { dir, ctx, router, store, processes, first, definition, unknown, terminated, exitFirst,
    bytes: () => readFile(persistenceFile), noBusinessDispatch }
}
