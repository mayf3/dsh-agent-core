import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountWorkflowExecutionRuntime } from '../src/workflow-execution-runtime.js'

const VALID_ITEM = {
  dispatchIntentId: '11111111-1111-4111-8111-111111111111',
  workflowInstanceId: '22222222-2222-4222-8222-222222222222',
  nodeVisitId: '33333333-3333-4333-8333-333333333333',
  ownerPrincipalId: '44444444-4444-4444-8444-444444444444',
  nextEligibleAt: '2026-12-23T00:00:00.000Z',
  createdAt: '2026-12-23T00:00:00.000Z',
  updatedAt: '2026-12-23T00:00:00.000Z',
  // Deployed dispatch-intent feed projection requires READY-only items.
  readinessStatus: 'READY',
}

function makeMocks(deliverFn) {
  const ctx = {
    get(name) {
      if (name === 'brokerGateway') {
        return {
          execute: async (req) => {
            if (req.capabilityId === 'workflow_dispatch_intents') {
              return { ok: true, result: { items: [VALID_ITEM] } }
            }
            // Deployed admission classifies unmanaged attempts through the
            // owner-obligation read; a non-managed answer keeps the default
            // attempt limit and lets delivery proceed.
            if (req.capabilityId === 'workflow_owner_obligation') {
              return { ok: false, error: { code: 'owner_obligation_not_managed' } }
            }
            // Deployed admission collects the canonical instance detail and
            // requires the VISIT_ACTIVATION_V1 projection to attest the
            // pending dispatch (owner-assistance-resume-engine
            // detailMatchesActivation).
            return {
              ok: true,
              result: {
                visibility: 'full',
                detail: {
                  current_node_visit_id: VALID_ITEM.nodeVisitId,
                  instance: {
                    workflow_instance_id: VALID_ITEM.workflowInstanceId,
                    workflow_state_version: 1,
                    is_terminal: false,
                    cancelled: false,
                    archived_at: null,
                  },
                  current_visit: {
                    node_visit_id: VALID_ITEM.nodeVisitId,
                    workflow_instance_id: VALID_ITEM.workflowInstanceId,
                    assignee_principal_id: VALID_ITEM.ownerPrincipalId,
                  },
                },
              },
            }
          },
        }
      }
      if (name === 'agentPrincipalResolutionAccess') {
        return {
          handlers: {
            agent_resolve_principal: {
              resolve: async () => ({ ok: true, result: { agentId: 'agt_hr-agent' } }),
            },
          },
        }
      }
      return undefined
    },
  }
  const router = {
    deliver: deliverFn,
    getTurnReconciliation: () => null,
  }
  const log = { log() {}, warn(...a) { console.error(...a) }, error(...a) { console.error(...a) } }
  return { ctx, router, log }
}

test('WAE defaults to canonical main under CTR-WAE-004', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wae-sm-'))
  try {
    const calls = []
    const { ctx, router, log } = makeMocks(async (req) => {
      calls.push(req)
      return { accepted: true, sessionId: 'main', reconciliationHandle: 'rh-1' }
    })
    const rt = mountWorkflowExecutionRuntime({
      ctx,
      layout: { workflowExecutionDir: dir },
      router,
      log,
      config: { pollerAgentId: 'agt_hr-agent' },
    })
    await rt.engine.pollOnce()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].sessionMode, 'main')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('WAE allows explicit sessionMode=main and rejects invalid values fail-closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wae-opt-'))
  try {
    const calls = []
    const { ctx, router, log } = makeMocks(async (req) => {
      calls.push(req)
      return { accepted: true, sessionId: 'main', reconciliationHandle: 'rh-2' }
    })
    const rt = mountWorkflowExecutionRuntime({
      ctx,
      layout: { workflowExecutionDir: dir },
      router,
      log,
      config: { pollerAgentId: 'agt_hr-agent', sessionMode: 'main' },
    })
    await rt.engine.pollOnce()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].sessionMode, 'main')

    assert.throws(
      () => mountWorkflowExecutionRuntime({
        ctx,
        layout: { workflowExecutionDir: dir },
        router,
        log,
        config: { pollerAgentId: 'agt_hr-agent', sessionMode: 'bogus' },
      }),
      /sessionMode must be 'main'/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('WAE rejects non-main config and environment without rerouting a Run', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wae-refuse-'))
  const original = process.env.WORKFLOW_EXECUTION_SESSION_MODE
  t.after(async () => {
    if (original === undefined) delete process.env.WORKFLOW_EXECUTION_SESSION_MODE
    else process.env.WORKFLOW_EXECUTION_SESSION_MODE = original
    await rm(dir, { recursive: true, force: true })
  })
  const calls = []
  const deps = makeMocks(async (req) => { calls.push(req) })
  const mount = config => mountWorkflowExecutionRuntime({
    ...deps, layout: { workflowExecutionDir: dir }, config: { pollerAgentId: 'agt_hr-agent', ...config },
  })
  delete process.env.WORKFLOW_EXECUTION_SESSION_MODE
  assert.throws(() => mount({ sessionMode: 'fresh' }), /sessionMode must be 'main'/)
  process.env.WORKFLOW_EXECUTION_SESSION_MODE = 'fresh'
  assert.throws(() => mount({}), /sessionMode must be 'main'/)
  assert.deepEqual(calls, [])
})
