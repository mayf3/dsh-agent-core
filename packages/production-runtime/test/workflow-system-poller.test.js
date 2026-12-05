// WPB R2-A 反 no-op 硬测试：SYSTEM_POLLER 双态必须真实生效。
//  - 档 2（SYSTEM_POLLER 无/0）：poller 关闭 = 诚实禁用（不拉起、wakeDue not_ready）；
//  - 档 3a（SYSTEM_POLLER=1 + 专用 agent id）：due feed 以专用身份拉起；
//    SYSTEM_POLLER=1 但专用身份缺失/自环 → 仍关闭（绝不静默回退 legacy）；
//  - itops 暂停经 AdmissionPauseControl 真实阻断（pauseAdmission → pollOnce paused）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mountWorkflowExecutionRuntime } from '../src/workflow-execution-runtime.js'

const LEGACY = 'agt_legacy_poller'
const DEDICATED = 'agt_system_poller'

function fakeCtx({ calls }) {
  return {
    get: (name) => {
      if (name === 'brokerGateway') {
        return { execute: async ({ capabilityId, operation }, { agentId } = {}) => {
          calls.push({ capabilityId, operation, agentId })
          if (capabilityId === 'workflow_dispatch_intents') {
            return {
              ok: true,
              result: { items: [{
                dispatchIntentId: '11111111-1111-4111-8111-111111111111',
                nodeVisitId: '22222222-2222-4222-8222-222222222222',
                workflowInstanceId: '33333333-3333-4333-8333-333333333333',
                ownerPrincipalId: '44444444-4444-4444-8444-444444444444',
                nextEligibleAt: '2026-11-04T00:00:00Z', createdAt: '2026-11-04T00:00:00Z', updatedAt: '2026-11-04T00:00:00Z',
              }] },
            }
          }
          return { ok: true, result: {} }
        } }
      }
      if (name === 'agentPrincipalResolutionAccess') {
        return { handlers: { agent_resolve_principal: { resolve: async () => ({ ok: true, result: { agentId: 'agt_target' } }) } } }
      }
      return undefined
    },
  }
}

function fakeRouter() {
  return {
    deliver: async () => ({ sessionId: 'main', status: 'delivered' }),
    getTurnReconciliation: () => ({ state: 'pending' }),
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    registrySnapshot: () => [],
  }
}

function mount({ env, config = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'system-poller-'))
  const calls = []
  const warns = []
  const saved = {}
  for (const key of ['WORKFLOW_EXECUTION_POLLER_AGENT_ID', 'WORKFLOW_EXECUTION_SYSTEM_POLLER_ENABLED', 'WORKFLOW_EXECUTION_SYSTEM_POLLER_AGENT_ID', 'WORKFLOW_DUE_WAKE_ENABLED', 'POLL_GOVERN_ENABLED']) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  Object.assign(process.env, env)
  const handle = mountWorkflowExecutionRuntime({
    ctx: fakeCtx({ calls }),
    layout: { workflowExecutionDir: dir },
    router: fakeRouter(),
    log: { log: () => {}, warn: (m) => warns.push(m), error: () => {} },
    config,
  })
  const cleanup = () => {
    handle.stop()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
  return { handle, calls, warns, cleanup }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('档 2：SYSTEM_POLLER 未配置 → 关闭且 wakeDue 明确 not_ready（零轮询零调用）', () => {
  const { handle, calls, warns, cleanup } = mount({ env: {} })
  try {
    assert.equal(handle.enabled, false)
    assert.equal(handle.wakeDue().ok, false)
    assert.equal(handle.wakeDue().code, 'not_ready')
    handle.start({ intervalMs: 20 })
    assert.ok(warns.some((m) => m.includes('poller disabled')), 'honest disabled line required')
  } finally {
    cleanup()
  }
  assert.equal(calls.length, 0, 'disabled poller must not touch the gateway')
})

test('档 3a：SYSTEM_POLLER=1 + 专用身份 → due feed 以专用身份拉起（反 no-op 正向）', async () => {
  const { handle, calls, cleanup } = mount({
    env: {
      WORKFLOW_EXECUTION_POLLER_AGENT_ID: LEGACY,
      WORKFLOW_EXECUTION_SYSTEM_POLLER_ENABLED: '1',
      WORKFLOW_EXECUTION_SYSTEM_POLLER_AGENT_ID: DEDICATED,
      WORKFLOW_DUE_WAKE_ENABLED: '1',
    },
  })
  try {
    assert.equal(handle.enabled, true)
    assert.equal(handle.dueCaller, DEDICATED)
    const wake = handle.wakeDue()
    assert.equal(wake.ok, true, 'dueWake enabled → kick must fire')
    for (let i = 0; i < 100 && !calls.some((c) => c.capabilityId === 'workflow_dispatch_intents'); i += 1) await sleep(20)
    const due = calls.find((c) => c.capabilityId === 'workflow_dispatch_intents')
    assert.ok(due, 'system poller must drive the due feed')
    assert.equal(due.agentId, DEDICATED, 'due feed caller must be the DEDICATED identity')
    assert.equal(handle.pauseAdmission('itops').paused, true)
    const paused = await (async () => { const p = handle.engine.pollOnce(); return p })()
    assert.equal(paused.paused, true, 'AdmissionPauseControl must really block new admissions')
    assert.equal(handle.resumeAdmission().paused, false)
  } finally {
    cleanup()
  }
})

test('SYSTEM_POLLER=1 但专用身份缺失或自环 → 必须保持关闭（绝不静默回退 legacy）', () => {
  for (const env of [
    { WORKFLOW_EXECUTION_POLLER_AGENT_ID: LEGACY, WORKFLOW_EXECUTION_SYSTEM_POLLER_ENABLED: '1' },
    { WORKFLOW_EXECUTION_POLLER_AGENT_ID: LEGACY, WORKFLOW_EXECUTION_SYSTEM_POLLER_ENABLED: '1', WORKFLOW_EXECUTION_SYSTEM_POLLER_AGENT_ID: LEGACY },
    { WORKFLOW_EXECUTION_POLLER_AGENT_ID: LEGACY, WORKFLOW_EXECUTION_SYSTEM_POLLER_ENABLED: '1', WORKFLOW_EXECUTION_SYSTEM_POLLER_AGENT_ID: 'agt_hr-agent' },
  ]) {
    const { handle, cleanup } = mount({ env })
    try {
      assert.equal(handle.enabled, false, `expected closed for ${JSON.stringify(env)}`)
      assert.equal(handle.wakeDue().ok, false)
    } finally {
      cleanup()
    }
  }
})
