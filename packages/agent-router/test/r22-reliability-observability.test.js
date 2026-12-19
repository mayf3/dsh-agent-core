import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  ADMISSION_REJECTION_CODES,
  ProcessHealthWatch,
  sessionInjectionReceipt,
  snapshotAgentProcessHealth,
  structureAdmissionRejection,
} from '../src/r22-reliability-observability.js'

test('process snapshot exposes exited agent instead of silent absence', () => {
  const result = snapshotAgentProcessHealth({
    registrySnapshot: [],
    lifecycleSlotSnapshot: () => ({ state: 'REAP', generation: 4, cause: 'AGENT_PROCESS_EXITED' }),
    agentIds: ['agt_cto'],
  })
  assert.deepEqual(result[0], {
    type: 'agent.process.health', agentId: 'agt_cto', state: 'AGENT_PROCESS_EXITED', generation: 4,
    pid: null, alive: false, cause: 'AGENT_PROCESS_EXITED',
  })
})

test('restart-lost EMPTY slot with one unresolved fence is observable and recoverable', async () => {
  const result = snapshotAgentProcessHealth({
    registrySnapshot: [],
    lifecycleSlotSnapshot: () => ({ state: 'EMPTY' }),
    reconciliationStore: { unresolvedRecoveryRecords: () => [{ agentId: 'agt_hr', processGeneration: 57 }] },
    agentIds: ['agt_hr'],
  })
  assert.equal(result[0].state, 'AGENT_PROCESS_RESTART_LOST')
  assert.equal(result[0].generation, 57)
  const recoveries = []
  const watch = new ProcessHealthWatch({ snapshot: () => result, alert: async () => {}, recover: async event => recoveries.push(event) })
  await watch.check()
  assert.equal(recoveries[0].reason, 'AGENT_PROCESS_RESTART_LOST')
  assert.equal(recoveries[0].generation, 57)
})



test('production ProcessHealthWatch construction passes reconciliationStore into its snapshot', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/index.js', import.meta.url)), 'utf8')
  const watchBlock = source.slice(source.indexOf('const processHealthWatch = new ProcessHealthWatch({'), source.indexOf('const processHealthIntervalMs'))
  assert.match(watchBlock, /agentIds: agentDefinition\.listAgents\(\)\.map\(agent => agent\.id\),\s*reconciliationStore,/) 
})

test('process snapshot marks a live registry process ready and alive', () => {
  const result = snapshotAgentProcessHealth({
    registrySnapshot: [{ agentId: 'agt_a', pid: 10, alive: true }],
    lifecycleSlotSnapshot: () => ({ state: 'READY', generation: 2 }),
    agentIds: ['agt_a'],
  })
  assert.equal(result[0].state, 'READY_ALIVE'); assert.equal(result[0].alive, true)
})

test('process watch alerts once and invokes controlled recovery on exit', async () => {
  const alerts = []; const recoveries = []
  const watch = new ProcessHealthWatch({
    snapshot: () => [{ agentId: 'agt_a', state: 'AGENT_PROCESS_EXITED', generation: 3 }],
    alert: async event => alerts.push(event), recover: async event => recoveries.push(event),
  })
  await watch.check(); await watch.check()
  assert.equal(alerts.length, 1); assert.equal(recoveries.length, 2); assert.equal(recoveries[0].agentId, 'agt_a'); assert.equal(recoveries[0].generation, 3); assert.equal(recoveries[1].fault.attempts, 2)
})

test('process watch alerts again after a healthy interval', async () => {
  const states = ['AGENT_PROCESS_EXITED', 'READY_ALIVE', 'AGENT_PROCESS_EXITED']; const alerts = []
  const watch = new ProcessHealthWatch({ snapshot: () => [{ agentId: 'agt_a', state: states.shift() }], alert: async event => alerts.push(event) })
  await watch.check(); await watch.check(); await watch.check(); assert.equal(alerts.length, 2)
})


test('process watch reconciles an open fault on every cycle', async () => {
  const recoveries = []
  const watch = new ProcessHealthWatch({
    snapshot: () => [{ agentId: 'agt_a', state: 'AGENT_PROCESS_EXITED', generation: 9 }],
    alert: async () => {}, recover: async event => recoveries.push(event),
  })
  await watch.check(); await watch.check(); await watch.check()
  assert.equal(recoveries.length, 3)
  assert.equal(watch.openFaultsSnapshot()[0].attempts, 3)
})

test('open fault survives monitor restart through reconciliation store', async () => {
  const persisted = new Map(); const store = {
    recoveryFaultSnapshot: () => [...persisted].map(([key, value]) => ({ key, ...value })),
    upsertRecoveryFault: (key, value) => persisted.set(key, value),
    deleteRecoveryFault: key => persisted.delete(key),
  }
  const first = new ProcessHealthWatch({ snapshot: () => [{ agentId: 'agt_a', state: 'AGENT_PROCESS_EXITED', generation: 2 }], alert: async () => {}, faultStore: store })
  await first.check(); await first.check()
  const restarted = new ProcessHealthWatch({ snapshot: () => [{ agentId: 'agt_a', state: 'AGENT_PROCESS_EXITED', generation: 2 }], alert: async () => {}, faultStore: store })
  assert.equal(restarted.openFaultsSnapshot()[0].attempts, 2)
  await restarted.check(); assert.equal(restarted.openFaultsSnapshot()[0].attempts, 3)
})


test('admission rejection exposes a stable fence classification', () => {
  const event = structureAdmissionRejection({ requestId: 'r', agentId: 'a', fenceId: 'f', code: 'FENCE_ACTIVE', detail: 'fenced' })
  assert.equal(event.type, 'admission.rejected'); assert.equal(event.fenceId, 'f'); assert.ok(ADMISSION_REJECTION_CODES.includes(event.code))
})

test('admission rejection rejects unknown classifications', () => {
  assert.throws(() => structureAdmissionRejection({ requestId: 'r', agentId: 'a', code: 'UNKNOWN' }), TypeError)
})

test('injection receipt binds transport message to session', () => {
  const event = sessionInjectionReceipt({ requestId: 'r', messageId: 'm', agentId: 'a', sessionId: 's', turnId: 't', status: 'INJECTED' })
  assert.deepEqual(event, { type: 'session.injection_receipt', requestId: 'r', messageId: 'm', agentId: 'a', sessionId: 's', turnId: 't', status: 'INJECTED', at: event.at })
})

test('transport rejection is not an injection success', () => {
  const event = sessionInjectionReceipt({ requestId: 'r', messageId: 'm', agentId: 'a', sessionId: 's', status: 'REJECTED' })
  assert.equal(event.status, 'REJECTED')
})

test('admin-abandoned restart-lost tombstone does not trigger RESTART_LOST_FENCE alerts and clears stale faults', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { TurnReconciliationStore } = await import('../src/reconciliation/store.js')

  const dir = mkdtempSync(join(tmpdir(), 'r22-abandoned-health-'))
  try {
    const file = join(dir, 'turn-recovery-v3.json')
    const store1 = new TurnReconciliationStore({ persistenceFile: file })
    const handle = store1.mintTurnExecution({
      agentId: 'agt_stock_agent',
      processGeneration: 9,
      sessionId: 'cron-run-occ:1',
    })
    store1.markPromptWriteAttempted(handle)

    // Simulate control-plane restart: record becomes blocked + outcome_unknown + active fence.
    const store2 = new TurnReconciliationStore({ persistenceFile: file })
    const beforeAbandon = snapshotAgentProcessHealth({
      registrySnapshot: [],
      lifecycleSlotSnapshot: () => ({ state: 'EMPTY' }),
      reconciliationStore: store2,
      agentIds: ['agt_stock_agent'],
    })
    assert.equal(beforeAbandon[0].state, 'AGENT_PROCESS_RESTART_LOST')
    assert.equal(beforeAbandon[0].generation, 9)

    // Pre-populate a stale fault entry as seen in production faults.json.
    store2.upsertRecoveryFault('agt_stock_agent:9', { firstSeenAt: '2026-12-19T00:00:00.000Z', attempts: 100 })

    // Operator explicitly abandons the restart-lost turn.
    store2.declareAdminAbandonment({
      agentId: 'agt_stock_agent',
      declarationId: 'abandon-stock-g9',
      ownerRiskAcceptance: true,
    })

    const afterAbandon = snapshotAgentProcessHealth({
      registrySnapshot: [],
      lifecycleSlotSnapshot: () => ({ state: 'EMPTY' }),
      reconciliationStore: store2,
      agentIds: ['agt_stock_agent'],
    })
    assert.equal(afterAbandon[0].state, 'EMPTY')
    assert.equal(afterAbandon[0].cause, null)

    const alerts = []
    const recoveries = []
    const watch = new ProcessHealthWatch({
      snapshot: () => afterAbandon,
      alert: async event => alerts.push(event),
      recover: async event => recoveries.push(event),
      faultStore: store2,
    })
    await watch.check()
    assert.equal(alerts.length, 0)
    assert.equal(recoveries.length, 0)
    assert.equal(watch.openFaultsSnapshot().length, 0)
    assert.equal(store2.recoveryFaultSnapshot().length, 0)

    // A subsequent NEW un-abandoned restart-lost turn on a newer generation is still detected.
    const handle2 = store2.mintTurnExecution({
      agentId: 'agt_stock_agent',
      processGeneration: 10,
      sessionId: 'cron-run-occ:2',
    })
    store2.markPromptWriteAttempted(handle2)
    const store3 = new TurnReconciliationStore({ persistenceFile: file })
    const withNewFence = snapshotAgentProcessHealth({
      registrySnapshot: [],
      lifecycleSlotSnapshot: () => ({ state: 'EMPTY' }),
      reconciliationStore: store3,
      agentIds: ['agt_stock_agent'],
    })
    assert.equal(withNewFence[0].state, 'AGENT_PROCESS_RESTART_LOST')
    assert.equal(withNewFence[0].generation, 10)
    assert.equal(withNewFence[0].cause, 'RESTART_LOST_FENCE')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
