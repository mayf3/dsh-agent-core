import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { writeAgentDefinition } from '../../../agent-definition/src/config.js'
import { AgentDefinition } from '../../../agent-definition/src/definition.js'
import { apply as applyRouter } from '../../../agent-router/src/index.js'
import { makeFx } from '../../../agent-router/test/helpers/fake-child.js'
import { BROKER_RPC_METHOD, createParentRpcHandler } from '../../../agent-router/src/parent-rpc-relay.js'
import { DEFAULT_MANIFESTS } from '../../../broker/src/index.js'
import { invoke } from '../../../broker/src/mapping.js'
import { createRelayHandlers } from '../../../broker/src/relay.js'
import { createPluginContext } from '../../src/context.js'
import { mountBrokerGateway } from '../../src/broker-composition.js'
import { mountIdentityCapabilityRuntime } from '../../src/identity/capability-runtime.js'
import { scenario } from '../m5-delegation/scenario.js'

// Real AgentProcess and its reconciliation store, with synthetic stdio.
// No credential store is configured: reaching the native grant check is
// observable without making a network request or giving any Agent a grant.
async function fixture(t, options = {}) {
  const s = scenario()
  const ctx = createPluginContext()
  const slots = new Map(), turns = new Map(), identities = [], lookups = [], verification = []
  const router = {
    getTurnReconciliation: id => turns.get(id)?.store.getTurnReconciliation(id),
    turnExecutionSnapshot: id => turns.get(id)?.proc.turnExecutionSnapshot(id),
    lifecycleSlotSnapshot: agentId => slots.get(agentId),
  }
  ctx.provide('agentRouter', router)
  const config = {
    channel: s.channel,
    verifierChannel: options.noVerifier ? undefined : req => {
      verification.push(req.kind)
      return s.channel(req)
    },
    now: () => s.env.now,
    resolveTask(turn) {
      lookups.push(turn)
      return turn.agentId === s.targetTurn.agentId ? s.env.assignment : null
    },
  }
  const { gateway } = mountBrokerGateway({ ctx, workflowDelegation: options.off ? undefined : config })
  const access = ctx.get('workflowDelegationAccess')
  // Installed after Broker, just as in compose().
  ctx.provide('agentPrincipalReverseResolutionAccess', { handlers: {
    agent_resolve_principal_by_agent: {
      resolve({ agentId }, { callerAgentId }) {
        identities.push([agentId, callerAgentId])
        return { ok: true, result: { agentId, principalId: s.principals.get(agentId) } }
      },
    },
  } })

  async function start({ agentId, sessionId }, beforeReceipt) {
    const fx = makeFx({ agentId, deadlines: { promptReceiptTimeoutMs: 5000, turnTimeoutMs: 15000 } })
    t.after(() => fx.childExit())
    await fx.readyNow()
    const slot = { state: 'READY', generation: fx.proc.processGeneration, entryId: randomUUID() }
    slots.set(agentId, slot)
    const pending = fx.proc.deliver(sessionId, 'isolated review')
    await fx.tick()
    const id = fx.writes.find(w => w.method === 'session/prompt').params.turnExecutionId
    turns.set(id, fx)
    const relay = createParentRpcHandler({ agentId, log: { log() {} },
      getProc: () => fx.proc, getBrokerGateway: () => gateway })
    const rpc = (call, meta = { turnExecutionId: id }) => relay(BROKER_RPC_METHOD, call, meta)
    const early = await beforeReceipt?.(rpc)
    fx.respondTo('session/prompt', { messageId: 'message' })
    await pending
    return { id, slot, rpc, early, turn: access?.turn(id),
      async finish() { fx.completeTurn(sessionId, 'message', 'done'); await fx.tick() } }
  }
  const detail = { capabilityId: 'workflow_instance_detail', operation: 'read',
    args: { workflowInstanceId: s.task.instance_id } }
  return { ...s, start, gateway, ctx, access, detail, identities, lookups, verification }
}

test('child RPC checks detail and equivalent fresh reads once, before LOCAL, HTTP or complete-body routing', async t => {
  const s = await fixture(t)
  const actor = await s.start(s.targetTurn)
  const id = s.task.instance_id, visit = s.task.visit_id
  const cases = [
    ['workflow_instance_detail', 'read'],
    ['workflow_current_task_input', 'read'],
    ['workflow_submission_history', 'list'],
    ['workflow_current_task_body_complete', 'read', { expectedNodeVisitId: visit, bodyId: visit,
      expectedDefinitionVersionId: randomUUID(), expectedContextRevisionId: randomUUID(),
      expectedWorkflowStateVersion: 1, bodyKind: 'CURRENT_DETAIL', expectedBodySha256: 'a'.repeat(64) }],
    ...['execution_trace_query', 'execution_history_audit_query'].flatMap(name => [
      [name, 'query', { root: 'workflow_instance' }], [name, 'node_history', { nodeVisitId: visit }],
    ]),
  ]
  for (const [capabilityId, operation, extra] of cases) {
    const manifest = DEFAULT_MANIFESTS.find(m => m.id === capabilityId)
    const handlers = createRelayHandlers(manifest, async call => ({ ok: true, result: await actor.rpc(call) }))
    const before = s.calls.length
    const result = await invoke(manifest, handlers, { operation, args: { workflowInstanceId: id, ...extra } }, {})
    assert.equal(result.error?.code, 'authOrObsBoundary', capabilityId)
    assert.equal(s.calls.length, before + 1)
    const call = s.calls.at(-1)
    assert.equal(call.kind, 'decisions')
    assert.equal(call.agentId, s.targetTurn.agentId)
    assert.equal(call.principalId, s.task.recipient_principal_id)
    assert.equal(call.body.instance_id, id)
    assert.equal(call.body.action, capabilityId === 'workflow_instance_detail' ? capabilityId : 'fresh-read')
  }
  assert.ok(s.identities.every(([target, caller]) => target === caller))
  assert.ok(s.lookups.every(turn => Object.isFrozen(turn) && turn.turnExecutionId === actor.id
    && turn.sessionId === s.task.target_session_id))
})

test('first RPC, missing correlation, identity loss and stale execution fail closed despite self-report', async t => {
  const s = await fixture(t)
  const actor = await s.start(s.targetTurn, rpc => rpc(s.detail))
  assert.equal(actor.early.error.detail, 'denied')
  const forged = { ...s.detail, agentId: s.owner.agentId, principalId: s.task.issuer_principal_id,
    sourceTurnExecutionId: actor.id, turnExecutionId: actor.id, sourceRpc: { sessionId: 'main' } }
  assert.equal((await actor.rpc(forged, {})).error.detail, 'unavailable')
  assert.equal((await actor.rpc({ ...forged, args: { workflowInstanceId: randomUUID() } })).error.detail, 'denied')
  s.env.assignment = undefined
  assert.equal((await actor.rpc(forged)).error.detail, 'unavailable')
  s.env.assignment = s.task
  s.ctx.provide('agentPrincipalReverseResolutionAccess', undefined)
  assert.equal((await actor.rpc(forged)).error.detail, 'unavailable')
  assert.equal(s.calls.length, 1)
  await actor.finish()
  assert.equal(actor.turn.isCurrent(), false)
  assert.equal(s.access.turn(actor.id), undefined)
  assert.equal((await actor.rpc(forged)).error.code, 'authoritative_reference_unavailable')
})

test('only affirmative native or approved reads proceed to the original credential check', async t => {
  const s = await fixture(t)
  const actor = await s.start(s.targetTurn)
  s.env.direct = true
  assert.equal((await actor.rpc(s.detail)).error.code, 'credential_unavailable')
  assert.equal(s.calls.length, 1)
  s.env.assignment = null
  assert.equal((await actor.rpc(s.detail)).error.code, 'credential_unavailable')
  assert.equal((await s.gateway.execute(s.detail, { agentId: actor.turn.agentId })).error.code, 'credential_unavailable')
  const unrelated = { capabilityId: 'execution_trace_query', operation: 'query', args: { root: 'message' } }
  assert.equal((await actor.rpc(unrelated)).error.code, 'unsupported_operation')
  assert.equal(s.calls.length, 1)
  s.env.assignment = s.task
  s.env.responses = (_, response) => { actor.slot.entryId = randomUUID(); return response }
  assert.equal((await actor.rpc(s.detail)).error.detail, 'unavailable')
  assert.equal(actor.turn.isCurrent(), false)

  const plain = await fixture(t, { off: true })
  assert.equal(plain.access, undefined)
  const ordinary = await plain.start(plain.owner)
  assert.equal((await ordinary.rpc(plain.detail, {})).error.code, 'credential_unavailable')
  assert.equal(plain.calls.length, 0)
})

test('only parent-minted current Turns can issue and consume an opaque projection in the same runtime', async t => {
  const s = await fixture(t)
  const { turn } = await s.start(s.owner)
  const { turn: targetTurn } = await s.start(s.targetTurn)
  const copied = ref => Object.freeze({ ...ref })
  assert.equal((await s.access.issue({ turn: copied(turn), targetTurn })).ok, false)
  assert.equal((await s.access.issue({ turn, targetTurn: copied(targetTurn) })).ok, false)
  assert.equal(s.calls.length, 0)
  const { handle } = await s.access.issue({ turn, targetTurn })
  assert.ok(handle)
  assert.equal((await s.access.consume({ turn: copied(targetTurn), handle })).ok, false)
  assert.equal((await s.access.consume({ turn: targetTurn, handle: {} })).ok, false)
  const result = await s.access.consume({ turn: targetTurn, handle })
  assert.equal(result.ok, true)
  assert.deepEqual(s.calls.map(call => [call.kind, call.agentId]),
    [['snapshot', turn.agentId], ['decisions', targetTurn.agentId]])
})

test('probe binds both real Turns and never sends verifier readbacks on the primary channel', async t => {
  for (const noVerifier of [false, true]) {
    const s = await fixture(t, { noVerifier })
    const { turn } = await s.start(s.reader)
    const { turn: verifierTurn } = await s.start(s.verifierTurn)
    const plan = s.plan
    for (const forged of [{ turn: s.reader, verifierTurn }, { turn, verifierTurn: s.verifierTurn }]) {
      assert.equal((await s.access.probe({ ...forged, plan })).observed, 'unknown')
    }
    assert.equal(s.calls.length, 0)
    const result = await s.access.probe({ turn, verifierTurn, plan })
    assert.equal(result.observed, noVerifier ? 'unknown' : 'verifiedRejection')
    assert.deepEqual(s.verification, noVerifier ? [] : ['existence', 'denial'])
    assert.deepEqual(s.calls.map(c => c.kind), ['probe', ...s.verification])
  }
})

// Real Router lifecycle slots, execution map and parent RPC installation.
// Only the OS child is replaced. No process launches or home provisioning.
async function mountedRouter(ctx, dir, agentId) {
  const configFile = join(dir, 'agents.json')
  await writeAgentDefinition(configFile, { defaultAgentId: agentId, agents: [{ id: agentId, name: 'Reader' }] })
  const definition = new AgentDefinition({ configFile })
  ctx.provide('agentDefinition', definition)
  ctx.provide('workspaceBootstrap', {
    resolveWorkspace: () => dir, resolveDshHome: () => dir,
    ensure: async () => ({ workspace: dir, dshHome: dir }),
  })
  let fx
  const router = applyRouter(ctx, {
    productionRoot: dir, bindingsStoreFile: join(dir, 'bindings.json'),
    defaultSessionId: 'main', agentProfile: 'agent-core-demo', provisionHome() {},
    processFactory(opts) {
      fx = makeFx({ ...opts, generation: opts.processGeneration, integration: opts.registryIntegration })
      fx.proc.spawn = () => fx.proc // makeFx already attached its synthetic child.
      const stdin = fx.child.stdin
      const write = stdin.write.bind(stdin)
      stdin.write = (line, callback) => {
        const accepted = write(line, callback)
        const { method } = fx.writes.at(-1)
        if (method === 'initialize') {
          queueMicrotask(() => fx.respondTo(method, {
            registeredProviders: [fx.proc.provider], deliveryReadiness: { version: 1 },
          }))
        }
        if (method === 'session/prompt') queueMicrotask(() => fx.respondTo(method, { messageId: 'native' }))
        return accepted
      }
      return fx.proc
    },
  })
  const proc = await router.ensureRunning(agentId)
  return { router, definition, proc, fx }
}

test('mounted Router and Auth reverse resolver admit a real native read only under the recipient grant', async t => {
  const s = scenario()
  const { agentId, sessionId } = s.targetTurn
  const dir = await mkdtemp(join(tmpdir(), 'm5-router-'))
  const ctx = createPluginContext()
  let child
  t.after(async () => {
    child?.childExit()
    try { await ctx.disposeAll() } finally { await rm(dir, { recursive: true, force: true }) }
  })
  const { router, definition, proc, fx } = await mountedRouter(ctx, dir, agentId)
  child = fx
  const credentialsFile = join(dir, 'synthetic.json')
  const credential = { clientId: 'synthetic-recipient', clientSecret: randomUUID() }
  await writeFile(credentialsFile, JSON.stringify({ version: 1, credentials: { [agentId]: credential } }), { mode: 0o600 })
  const authServiceOrigin = 'https://directory.invalid'
  const requests = []
  const expectedBasic = 'Basic ' + Buffer.from(credential.clientId + ':' + credential.clientSecret).toString('base64')
  let principalStatus = 'active', masked = false
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname
    const authorization = new Headers(init.headers).get('authorization')
    if (path === '/oauth/token') {
      const form = new URLSearchParams(init.body)
      const resource = form.get('resource')
      requests.push([resource, form.get('scope'), authorization === expectedBasic])
      return Response.json({ access_token: 'synthetic-' + resource, expires_in: 300 })
    }
    requests.push([path, init.method, authorization])
    if (path === '/api/v1/directory/agents/' + agentId + '/principal') {
      return Response.json({ agentId, principalId: s.task.recipient_principal_id, principalStatus })
    }
    if (path !== '/internal/v1/workflow-instances/' + s.task.instance_id) throw new Error('unexpected request')
    if (masked) return Response.json({ error: { code: 'workflow_instance_not_found_or_not_visible' } },
      { status: 404, headers: { 'x-request-id': 'native-404' } })
    return Response.json({ visibility: 'full', detail: { current_node_visit_id: s.task.visit_id } })
  })
  mountBrokerGateway({ ctx, credentialsFile, authServiceOrigin, workflowDelegation: {
    channel: async request => {
      requests.push([request.kind, request.agentId, request.principalId])
      return s.channel(request)
    },
    resolveTask: turn => turn.sessionId === sessionId ? s.task : undefined,
  } })
  mountIdentityCapabilityRuntime({ ctx, definition, brokerCredentialsFile: credentialsFile,
    brokerAuthServiceOrigin: authServiceOrigin, workflowServiceOrigin: 'https://workflow.invalid' })
  const acceptance = await proc.deliver(sessionId, 'isolated native read')
  const id = acceptance.reconciliationHandle
  const access = ctx.get('workflowDelegationAccess')
  const turn = access.turn(id)
  assert.ok(Object.isFrozen(turn))
  assert.equal(turn.agentId, agentId)
  assert.equal(turn.sessionId, sessionId)
  assert.equal(turn.processGeneration, router.lifecycleSlotSnapshot(agentId).generation)
  assert.equal(router.turnExecutionSnapshot(id).phase, 'running')
  const read = () => proc.onRpcRequest(BROKER_RPC_METHOD, {
    capabilityId: 'workflow_instance_detail', operation: 'read', args: { workflowInstanceId: s.task.instance_id },
    agentId: s.owner.agentId, principalId: s.task.issuer_principal_id,
  }, { turnExecutionId: id })
  const identity = [
    ['identity-directory', 'auth.directory.read', true],
    ['/api/v1/directory/agents/' + agentId + '/principal', 'GET', 'Bearer synthetic-identity-directory'],
  ]
  const decision = ['decisions', agentId, s.task.recipient_principal_id]
  const native = ['/internal/v1/workflow-instances/' + s.task.instance_id, 'GET', 'Bearer synthetic-svc-workflow']
  assert.equal((await read()).error.detail, 'denied')
  assert.deepEqual(requests.splice(0), [...identity, decision])
  s.env.direct = true
  assert.equal((await read()).result.detail.current_node_visit_id, s.task.visit_id)
  assert.deepEqual(requests.splice(0), [...identity, decision, ...identity, ['svc-workflow', 'workflow.read', true], native])
  masked = true
  const hidden = await read()
  assert.equal(hidden.error.code, 'workflow_instance_not_found_or_not_visible')
  assert.equal(hidden.error.requestId, 'native-404')
  assert.deepEqual(requests.splice(0), [...identity, decision, ...identity, native])
  principalStatus = 'disabled'
  assert.equal((await read()).error.detail, 'unavailable')
  assert.deepEqual(requests, identity)
  fx.completeTurn(sessionId, 'native', 'done')
  await fx.tick()
  assert.equal(turn.isCurrent(), false)
  assert.equal(access.turn(id), undefined)
})
