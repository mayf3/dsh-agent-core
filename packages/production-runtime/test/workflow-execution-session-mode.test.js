import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { makeFx } from '../../agent-router/test/helpers/fake-child.js'
import { BROKER_RPC_METHOD, createParentRpcHandler } from '../../agent-router/src/parent-rpc-relay.js'
import { createPluginContext } from '../src/context.js'
import { mountBrokerGateway } from '../src/broker-composition.js'
import { mountWorkflowCapabilityRuntime } from '../src/workflow/capability-runtime.js'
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

test('mounted gateway binds both early and admitted RPCs to the same plan and client', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mounted-command-'))
  const ctx = createPluginContext()
  const agentId = `agt_${randomUUID()}`
  const clientId = 'service-fixture'
  const fx = makeFx({ agentId, deadlines: { promptReceiptTimeoutMs: 5000, turnTimeoutMs: 15000 } })
  const log = { log() {}, warn() {}, error() {} }
  const credentialsFile = join(dir, 'test.json')
  t.after(async () => {
    fx.childExit()
    try { await ctx.disposeAll() } finally { await rm(dir, { recursive: true, force: true }) }
  })
  await fx.readyNow()
  await writeFile(credentialsFile, JSON.stringify({ version: 1,
    credentials: { [agentId]: { clientId, clientSecret: 'fixture' } } }))
  const keys = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname
    if (path.endsWith('/oauth/token')) return Response.json({ access_token: 'test', token_type: 'Bearer', expires_in: 3600 })
    if (path.endsWith('/owner-obligation')) {
      return Response.json({ error: { code: 'owner_obligation_not_managed', message: 'fixture' } }, { status: 404 })
    }
    assert.ok(path.endsWith('/transitions'))
    keys.push(init.headers['Idempotency-Key'])
    return Response.json({ workflowStateVersion: 2 })
  })
  const { gateway } = mountBrokerGateway({ ctx, credentialsFile, authServiceOrigin: 'https://auth.invalid' })
  ctx.provide('agentPrincipalResolutionAccess', { handlers: { agent_resolve_principal: {
    resolve: async () => ({ ok: true, result: { agentId } }),
  } } })
  const { ledger } = mountWorkflowCapabilityRuntime({ ctx, log, brokerCredentialsFile: credentialsFile,
    layout: { developmentExecutionDir: join(dir, 'dev'), workflowExecutionDir: join(dir, 'ledger') },
    router: { getTurnReconciliation: () => null }, opts: { workflowExecution: { pollerAgentId: agentId } } })
  const seed = { workflowInstanceId: randomUUID(), nodeVisitId: randomUUID(),
    dispatchIntentId: randomUUID(), ownerPrincipalId: randomUUID() }
  const { workflowInstanceId, nodeVisitId, dispatchIntentId } = seed
  const relay = createParentRpcHandler({ agentId, log, getProc: () => fx.proc, getBrokerGateway: () => gateway })
  const call = { capabilityId: 'workflow_execute', operation: 'transition',
    args: { workflowInstanceId, transitionDefinitionId: randomUUID(), expectedWorkflowStateVersion: 1 } }
  let turnExecutionId
  const submit = () => relay(BROKER_RPC_METHOD, call, { turnExecutionId })
  const admitted = await ledger.beginAttemptIfAbsent(seed, async ({ attemptId }, { recordDeliveryStarted }) => {
    recordDeliveryStarted()
    const messageOrigin = { kind: 'workflow_execution', workflowInstanceId, nodeVisitId, attemptId }
    const pending = fx.proc.deliver('main', 'test', { messageOrigin })
    await fx.tick()
    turnExecutionId = fx.writes.find(w => w.method === 'session/prompt').params.turnExecutionId
    const early = await submit()
    fx.respondTo('session/prompt', { messageId: 'fixture' })
    await pending
    assert.deepEqual(early, { ok: true, result: { workflowStateVersion: 2 } })
    return { kind: 'run_delivered', agentId, requestId: attemptId, sessionId: 'main', reconciliationHandle: turnExecutionId }
  })
  assert.equal(admitted.created, true)
  assert.equal((await submit()).ok, true)
  const key = createHash('sha256').update(JSON.stringify(['workflow.execute.v1', clientId,
    workflowInstanceId, nodeVisitId, dispatchIntentId, 2])).digest('hex')
  assert.deepEqual(keys, [key, key])
  assert.equal((await relay(BROKER_RPC_METHOD, call, { turnExecutionId: randomUUID() })).ok, false)
  assert.equal(keys.length, 2)
})
