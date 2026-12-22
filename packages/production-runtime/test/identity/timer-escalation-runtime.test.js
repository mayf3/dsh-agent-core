import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountWorkflowCapabilityRuntime } from '../../src/workflow/capability-runtime.js'
import { createObservedSchedulerInvoker } from '../../src/scheduler-invoker.js'
import { createHrEscalationWakeStore } from '../../../product-api/src/hr-escalation-store.js'
import { hrEscalationRequestId } from '../../../product-api/src/hr-escalation-wakes.js'

const coordinates = {
  workflowInstanceId: 'fe9ad767-4931-4a32-891e-9f4082180a5c',
  nodeVisitId: '52439277-23b4-4a30-9ccb-d95289a202ae',
}
const svc = { principalId: 'svc-workflow', principalType: 'service', clientId: 'workflow' }
const agentId = 'agt_target'
const intent = {
  ...coordinates,
  dispatchIntentId: 'b32cdc07-0742-43f2-a591-53e2c5d0f4a9',
  ownerPrincipalId: '1ac63e9c-d9e2-4af0-a32b-f750e5fa5e7a',
}
const at = '2026-12-15T00:00:00Z'
const wake = {
  ...coordinates, reason: 'AGENT_DISABLED', generation: 2, phase: 'HR_ESCALATION',
  ownerPrincipalId: null, targetAgentId: agentId, deadlineAt: '2030-08-17T17:30:00Z',
}
wake.requestId = hrEscalationRequestId(wake)

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'timer-runtime-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const layout = { workflowExecutionDir: join(dir, 'workflow'), developmentExecutionDir: join(dir, 'dev') }
  function mount(enabled, options = {}, router = {}) {
    const calls = [], logs = []
    const due = Promise.withResolvers()
    const capture = line => logs.push(line)
    const services = new Map([
      ['brokerGateway', { execute: async request => {
        calls.push(request.capabilityId)
        if (request.capabilityId === 'workflow_owner_obligation') {
          return { ok: true, result: {
            version: 1, workflowInstanceId: intent.workflowInstanceId, managedKind: 'REVIEW',
            state: 'ACTIVE', currentNode: { nodeVisitId: intent.nodeVisitId },
          } }
        }
        if (request.capabilityId === 'workflow_instance_detail') {
          return { ok: true, result: { visibility: 'full', detail: {
            instance: { workflow_instance_id: intent.workflowInstanceId, is_terminal: false, workflow_state_version: 7 },
            current_node_visit_id: intent.nodeVisitId,
            current_visit: {
              workflow_instance_id: intent.workflowInstanceId, node_visit_id: intent.nodeVisitId,
              assignee_principal_id: intent.ownerPrincipalId,
            },
          } } }
        }
        if (request.capabilityId === 'workflow_dispatch_intents') due.resolve()
        const items = router.deliver
          ? [{ ...intent, readinessStatus: 'READY', createdAt: at, updatedAt: at, nextEligibleAt: at }]
          : []
        return { ok: true, result: { items } }
      } }],
      ['agentPrincipalResolutionAccess', {
        handlers: { agent_resolve_principal: { resolve: () => ({ ok: true, result: { agentId } }) } },
      }],
    ])
    const ctx = { get: key => services.get(key), provide: (key, service) => services.set(key, service) }
    const runtime = mountWorkflowCapabilityRuntime({
      ctx, layout, router: { getTurnReconciliation: () => ({ state: 'pending' }), ...router },
      log: { log: capture, warn: capture, error: capture },
      opts: {
        workflowTimerEscalationEnabled: enabled,
        workflowExecution: { pollerAgentId: 'agt_hr-agent', dedicatedPollerEnabled: false },
        ...options,
      },
    })
    return { runtime, services, calls, logs, due: due.promise }
  }
  return { dir, mount }
}

test('runtime pilot recovers pending wakes through the guard and rollback leaves new records untouched', async t => {
  const { mount, dir } = fixture(t)
  const store = createHrEscalationWakeStore({ dir })
  await store.accept(wake, { service: svc })
  const effects = []
  const hrEscalation = {
    dir, trustedSvc: svc,
    readback: () => { effects.push('readback'); return { ...coordinates, generation: 2, escalationActive: true } },
    execute({ step }) { step(); effects.push('execute') },
    notify: () => { effects.push('feishu'); return { delivered: true, resolved: true, token: 'Bearer secret' } },
  }
  const off = mount(false, { hrEscalation })
  assert.equal(off.services.has('hrEscalationWakeAccess'), false)
  await off.runtime.stop()
  assert.deepEqual(effects, [])
  const pilot = mount(true, { hrEscalation })
  const access = pilot.services.get('hrEscalationWakeAccess')
  assert.equal((await access.startupRecovery).dispatched, 1)
  assert.deepEqual(effects, ['readback', 'execute', 'feishu'])
  const summary = pilot.logs.filter(line => line.startsWith('{')).map(JSON.parse)
    .find(item => item.event === 'hr_escalation_guard')
  assert.equal(summary.businessStatus, 'ACTIVE')
  assert.equal(summary.notificationStatus, 'DELIVERED')
  assert.doesNotMatch(JSON.stringify(pilot.logs), /Bearer|secret/)
  await pilot.runtime.stop()
  const next = { ...wake, generation: 3 }
  next.requestId = hrEscalationRequestId(next)
  await store.accept(next, { service: svc })
  const rollback = mount(false, { hrEscalation })
  assert.equal(rollback.runtime.hrEscalationAccess, null)
  await rollback.runtime.stop()
  assert.equal((await store.listUndispatched()).records[0].requestId, next.requestId)
  assert.deepEqual(effects, ['readback', 'execute', 'feishu'])
})

test('HR due-feed startup retains explicit kicks without arming periodic HR bulk scans', async t => {
  const { mount } = fixture(t)
  const scheduled = []
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    scheduled.push(ms)
    return { unref() {} }
  })
  const pilot = mount(true)
  pilot.runtime.start({ intervalMs: 1234 })
  assert.equal(scheduled.includes(1234), false)
  assert.deepEqual(pilot.calls, [])
  assert.equal(pilot.services.get('workflowExecutionAccess').kick().ok, true)
  const timeout = AbortSignal.timeout(5000)
  await Promise.race([pilot.due, new Promise((_, reject) => {
    timeout.addEventListener('abort', () => reject(new Error('kick did not reach the due feed')), { once: true })
  })])
  await pilot.runtime.stop()
  assert.deepEqual(pilot.calls, ['workflow_dispatch_intents'])
  const rollback = mount(false)
  rollback.runtime.start({ intervalMs: 1234 })
  assert.equal(scheduled.includes(1234), true)
  await rollback.runtime.stop()
})

test('managed workflow delivery uses runtime-owned coordinates for immediate reporting and preserves uncertainty', async t => {
  for (const [enabled, unknown] of [[true, false], [false, false], [true, true]]) {
    const { mount } = fixture(t)
    const reports = []
    const { runtime } = mount(enabled, {
      executionUnrunnable: payload => { reports.push(payload); return { ok: true } },
    }, {
      deliver: async () => {
        throw Object.assign(new Error('agent unavailable'), {
          code: 'AGENT_NOT_FOUND',
          ...(unknown ? { envelope: 'outcome_unknown', reconciliationHandle: 'pending' } : {}),
        })
      },
    })
    const admission = await runtime.engine.admitDueIntent(intent)
    assert.notEqual(admission.action, 'pre_plan_unavailable')
    await runtime.stop()
    assert.equal(reports.length, enabled && !unknown ? 1 : 0)
    if (reports.length) {
      assert.equal(reports[0].workflowInstanceId, coordinates.workflowInstanceId)
      assert.equal(reports[0].nodeVisitId, coordinates.nodeVisitId)
      assert.equal(reports[0].targetAgentId, agentId)
      assert.equal(reports[0].errorCode, 'AGENT_NOT_FOUND')
    }
  }
})

test('production scheduler evidence includes only the fast-feedback audit summary', async () => {
  const evidence = []
  const invoke = createObservedSchedulerInvoker({
    workflowTimerEscalationEnabled: true,
    router: { runTurnWithRouteChain: () => assert.fail(), registrySnapshot: () => [] },
    definition: { getAgent: () => ({ disabled: true }) },
    writeEvidence: entry => evidence.push(entry),
    executionUnrunnable: () => ({ ok: true, body: 'private chat', token: 'Bearer secret' }),
  })
  const result = await invoke({ ...coordinates, agentId, generation: 4, sessionId: 's' })
  assert.equal(result.started, false)
  assert.deepEqual(evidence[0].executionUnrunnable, result.executionUnrunnable.audit)
  assert.equal(evidence[0].executionUnrunnable.generation, 4)
  assert.equal(evidence[0].executionUnrunnable.reason, 'AGENT_DISABLED')
  assert.doesNotMatch(JSON.stringify(evidence), /Bearer|secret|private chat|payload/)
})

test('env-backed HR escalation config mounts store and accepts wakes without explicit opts.hrEscalation', async t => {
  const { mount, dir } = fixture(t)
  const saved = {
    WORKFLOW_TIMER_ESCALATION_ENABLED: process.env.WORKFLOW_TIMER_ESCALATION_ENABLED,
    WORKFLOW_HR_ESCALATION_SVC_PRINCIPAL_ID: process.env.WORKFLOW_HR_ESCALATION_SVC_PRINCIPAL_ID,
    WORKFLOW_HR_ESCALATION_SVC_CLIENT_ID: process.env.WORKFLOW_HR_ESCALATION_SVC_CLIENT_ID,
    WORKFLOW_HR_ESCALATION_SVC_PRINCIPAL_TYPE: process.env.WORKFLOW_HR_ESCALATION_SVC_PRINCIPAL_TYPE,
    WORKFLOW_HR_ESCALATION_STORE_DIR: process.env.WORKFLOW_HR_ESCALATION_STORE_DIR,
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const storeDir = join(dir, 'workflow', 'hr-escalation-wakes')
  process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = 'true'
  process.env.WORKFLOW_HR_ESCALATION_SVC_PRINCIPAL_ID = svc.principalId
  process.env.WORKFLOW_HR_ESCALATION_SVC_CLIENT_ID = svc.clientId
  process.env.WORKFLOW_HR_ESCALATION_SVC_PRINCIPAL_TYPE = svc.principalType
  delete process.env.WORKFLOW_HR_ESCALATION_STORE_DIR

  const mounted = mount(undefined, {})
  t.after(() => mounted.runtime.stop())
  const access = mounted.services.get('hrEscalationWakeAccess')
  assert.ok(access, 'expected hrEscalationWakeAccess to be mounted from env')
  assert.deepEqual(mounted.services.get('hrEscalationTrustedSvc'), svc)
  assert.equal(access.store.dir, storeDir)
  const accepted = await access.hrEscalationWake(wake, { service: svc })
  assert.equal(accepted.ok, true)
  assert.equal(accepted.accepted, true)
  assert.equal(accepted.requestId, wake.requestId)
})
