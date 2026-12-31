import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeFx } from '../../../agent-router/test/helpers/fake-child.js'
import { BROKER_RPC_METHOD, createParentRpcHandler } from '../../../agent-router/src/parent-rpc-relay.js'
import { createPluginContext } from '../../src/context.js'
import { mountBrokerGateway } from '../../src/broker-composition.js'
import { mountWorkflowCapabilityRuntime } from '../../src/workflow/capability-runtime.js'

test('mounted gateway binds both early and admitted RPCs to the same plan and client', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mounted-command-'))
  const ctx = createPluginContext()
  const agentId = 'agt_fixture'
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
