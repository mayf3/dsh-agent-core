import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createParentRpcHandler, BROKER_RPC_METHOD } from '../../../../agent-router/src/parent-rpc-relay.js'
import { assignmentRelay } from '../../../../production-runtime/src/workflow/assignment-relay.js'
import { commandPosition } from '../../../../workflow-execution/src/ledger-plan.js'
import { ExecutionLedger } from '../../../../workflow-execution/src/ledger.js'
import { DEFAULT_MANIFESTS } from '../../../src/index.js'
import { invoke } from '../../../src/mapping.js'
import { createRelayHandlers } from '../../../src/relay.js'
import { buildToolDefinition } from '../../../src/registry.js'
import { createBrokerGateway } from '../../../src/gateway.js'
import { json, mockTargets, startMockServer, startTokenServer } from '../../../test-support/capability-fixtures.js'

const actor = 'agt_fixture'
const clientId = 'fixture-a'
const intent = () => ({ workflowInstanceId: randomUUID(), nodeVisitId: randomUUID(),
  ownerPrincipalId: randomUUID(), dispatchIntentId: randomUUID() })
const actions = ['create_instance', 'transition', 'cancel_instance', 'archive_instance']
function call(operation, workflowInstanceId) {
  const args = operation === 'create_instance'
    ? { domainId: randomUUID(), definitionVersionId: randomUUID(), contextPayload: {}, metadata: {} }
    : operation === 'transition'
      ? { workflowInstanceId, transitionDefinitionId: randomUUID(), expectedWorkflowStateVersion: 1, submissionPayload: { n: 1 } }
      : { workflowInstanceId, reason: 'fixture' }
  return { capabilityId: 'workflow_execute', operation, args }
}
function expected(row, operation) {
  return createHash('sha256').update(JSON.stringify(['workflow.execute.v1', clientId,
    row.workflowInstanceId, row.nodeVisitId, row.dispatchIntentId, actions.indexOf(operation) + 1])).digest('hex')
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-key-'))
  const credentialsFile = join(dir, 'identity.json')
  const state = { effects: 0, writes: [], receipts: new Map(), current: true }
  const authorize = id => writeFile(credentialsFile, JSON.stringify({ version: 1,
    credentials: { [actor]: { clientId: id, clientSecret: 'test-only' } } }))
  await authorize(clientId)
  const auth = await startTokenServer()
  const fail = (res, status, code) => json(res, status, { error: { code, message: 'fixture' } })
  const service = await startMockServer((req, res, entry) => {
    if (entry.method === 'GET' && state.detail &&
        entry.pathname === '/internal/v1/workflow-instances/' + state.detail.instance.workflow_instance_id) {
      return json(res, 200, { detail: state.detail })
    }
    if (entry.method === 'GET') return fail(res, 404, 'owner_obligation_not_managed')
    const key = entry.headers['idempotency-key']
    const hash = JSON.stringify([entry.pathname, entry.body])
    state.writes.push({ key, body: entry.body })
    if (state.refresh) {
      state.refresh = false
      state.onRefresh?.()
      return fail(res, 401, 'unauthorized')
    }
    const prior = state.receipts.get(key)
    if (prior && prior.hash !== hash) return fail(res, 409, 'idempotency_conflict')
    if (state.rejectSubmission && !prior) state.receipts.set(key, { hash, refusal: 'submission' })
    if (state.receipts.get(key)?.refusal === 'submission') return fail(res, 422, 'submission_validation_failed')
    if (!prior) {
      state.receipts.set(key, { hash, refusal: state.refuse })
      if (!state.refuse) state.effects++
    }
    if (state.lose) { state.lose = false; return res.destroy() }
    if (state.receipts.get(key).refusal) return fail(res, 409, 'workflow_state_version_conflict')
    json(res, 200, { workflowStateVersion: 2 })
  })
  t.after(async () => { await service.close(); await auth.close(); await rm(dir, { recursive: true, force: true }) })
  const options = { dir, commandClientId: () => clientId, resolveManagedAttempt: () => ({ managed: false, agentId: actor }) }
  const ledger = new ExecutionLedger(options)
  const gateway = (reader = ledger) => createBrokerGateway({ manifests: DEFAULT_MANIFESTS,
    targets: mockTargets({ 'svc-workflow': service.origin }), authServiceOrigin: auth.origin, credentialsFile,
    resolveWorkflowProvenance: ctx => ctx.workflowProvenance,
    resolveWorkflowCommand: input => commandPosition(reader, input) })
  function context(row, turn = randomUUID()) {
    const { workflowInstanceId, nodeVisitId, attemptId } = row
    const ctx = { agentId: actor, workflowProvenance: { kind: 'workflow_execution', workflowInstanceId, nodeVisitId, attemptId },
      sourceTurnExecutionId: turn }
    return Object.defineProperty(ctx, 'sourceRpc', { value: {
      sessionId: 'main', isCurrent: () => state.current, maySend: key => !state.stop && !!key,
    } })
  }
  async function start(seed = intent()) {
    const result = await ledger.beginAttemptIfAbsent(seed, undefined, () => true)
    assert.equal(result.created, true)
    const row = result.attempt
    const ctx = context(row)
    const { nodeVisitId } = row
    await ledger.recordDeliveryStarted({ nodeVisitId })
    await ledger.recordRunDelivered({ nodeVisitId, agentId: actor, requestId: row.attemptId,
      sessionId: 'main', reconciliationHandle: ctx.sourceTurnExecutionId })
    const broker = gateway(new ExecutionLedger(options))
    return { row, ctx, seed, broker, send: c => broker.execute(c, ctx) }
  }
  async function next(first) {
    const prior = ledger.get(first.row.nodeVisitId)
    const settled = await ledger.recordStaleSuperseded({ nodeVisitId: prior.nodeVisitId,
      expectedAttemptId: prior.attemptId, expectedGeneration: prior.generation,
      expected: { state: 'ACTIVE', phase: 'run_delivered', deliveredAtMs: prior.delivered.atMs },
      observedWorkflowStateVersion: 1 })
    assert.equal(settled.committed, true)
    return start(first.seed)
  }
  return { ledger, state, gateway, authorize, context, start, next }
}

for (const operation of actions) {
  test(operation + ' has one receipt across a lost reply, refresh, overlap, restart and re-entry', async t => {
    const { state, start, next } = await setup(t)
    const first = await start()
    const c = call(operation, first.row.workflowInstanceId)
    const key = expected(first.row, operation)
    state.lose = true
    assert.equal((await first.send(c)).ok, false)
    assert.equal(state.writes.length, 1)
    state.refresh = true
    const pair = await Promise.all([first.send(c), first.send(c)])
    assert.deepEqual(pair.map(r => r.ok), [true, true])
    assert.equal(state.writes.length, 4)
    const second = await next(first)
    assert.notEqual(first.row.attemptId, second.row.attemptId)
    assert.deepEqual(second.row.commandAllocation, first.row.commandAllocation)
    assert.equal((await first.send(c)).ok, false)
    assert.equal((await second.send(c)).ok, true)
    const changed = call(operation, randomUUID())
    assert.equal((await second.send(changed)).error.code, 'idempotency_conflict')
    assert.deepEqual(state.writes.map(w => w.key), Array(6).fill(key))
    assert.equal(state.effects, 1)
    for (const { body } of state.writes) {
      for (const k of ['commandAllocation', 'ordinal', 'dispatchIntentId', 'nodeVisitId', 'idempotencyKey']) {
        assert.equal(Object.hasOwn(body, k), false)
      }
    }
  })
}

test('same denial, changed CAS and changed payload cannot consume another position', async t => {
  const { state, start, next } = await setup(t)
  const first = await start()
  const c = call('transition', first.row.workflowInstanceId)
  state.refuse = true
  assert.equal((await first.send(c)).error.code, 'workflow_state_version_conflict')
  state.refuse = false
  const second = await next(first)
  assert.equal((await second.send(c)).error.code, 'workflow_state_version_conflict')
  for (const patch of [{ expectedWorkflowStateVersion: 2 }, { submissionPayload: { n: 2 } }]) {
    const altered = { ...c, args: { ...c.args, ...patch } }
    assert.equal((await second.send(altered)).error.code, 'idempotency_conflict')
  }
  assert.equal(state.writes.length, 4)
  assert.equal(state.receipts.size, 1)
  assert.equal(state.effects, 0)
  const guidance = DEFAULT_MANIFESTS.find(m => m.id === c.capabilityId).description
  assert.match(guidance, /never change version or payload/)
  assert.match(guidance, /Outside a dispatch only/)
})

test('different Visits and distinct operation positions remain independent', async t => {
  const { state, start } = await setup(t)
  const a = await start()
  const b = await start({ ...intent(), workflowInstanceId: a.row.workflowInstanceId })
  for (const f of [a, b]) {
    for (const op of actions) {
      assert.equal((await f.send(call(op, f.row.workflowInstanceId))).ok, true)
      assert.equal(state.writes.at(-1).key, expected(f.row, op))
    }
  }
  assert.equal(state.effects, 8)
})

test('stale turn, switched client, rejected permit or invalid invocation sends no command', async t => {
  const { state, start, authorize, gateway, context } = await setup(t)
  const f = await start()
  const c = call('transition', f.row.workflowInstanceId)
  for (const extra of [{ ordinal: 2 }, { idempotencyKey: 'x' }, { dispatchIntentId: randomUUID() }]) {
    assert.equal((await f.send({ ...c, args: { ...c.args, ...extra } })).ok, false)
  }
  for (const wrong of [{}, { workflowInstanceId: randomUUID() }, { attemptId: 'wfeat-' + 'b'.repeat(24) }]) {
    assert.equal((await gateway().execute(c, context({ ...f.row, ...wrong }))).ok, false)
  }
  assert.equal((await gateway().execute(c, { ...f.ctx })).ok, false)
  await authorize('fixture-new')
  assert.equal((await f.send(c)).ok, false)
  await authorize(clientId)
  state.stop = true
  assert.equal((await f.send(c)).ok, false)
  state.stop = false
  state.current = false
  assert.equal((await f.send(c)).ok, false)
  assert.equal(state.writes.length, 0)
  state.current = true
  state.onRefresh = () => { state.current = false }
  state.refresh = true
  assert.equal((await f.send(c)).ok, false)
  assert.equal(state.writes.length, 1)
  assert.equal(state.effects, 0)
})

test('a torn tail, a legacy plan and a contradictory position never fall back to random', async t => {
  const { state, ledger, start, next } = await setup(t)
  const f = await start()
  const c = call('transition', f.row.workflowInstanceId)
  const text = await readFile(ledger.eventsFile, 'utf8')
  await appendFile(ledger.eventsFile, '{')
  assert.equal((await f.send(c)).ok, false)
  assert.equal(await readFile(ledger.eventsFile, 'utf8'), text + '{')
  for (const mutate of [
    plan => { plan.commandAllocation.positions.transition = 3 },
    plan => { plan.ownerPrincipalId = randomUUID() },
    plan => { plan.generation = 2 },
    plan => { delete plan.commandAllocation },
  ]) {
    const rows = text.trimEnd().split('\n').map(s => JSON.parse(s))
    mutate(rows[0])
    await writeFile(ledger.eventsFile, rows.map(r => JSON.stringify(r) + '\n').join(''))
    assert.equal((await f.send(c)).ok, false)
  }
  const second = await next(f)
  assert.equal(second.row.commandAllocation, undefined)
  assert.equal((await second.send(c)).ok, false)
  assert.equal(state.writes.length, 0)
})

for (const index of [1, 2]) {
  for (const change of ['mismatch', 'missing']) {
    test('unproven delivery instance blocks this and later generations: ' + index + ' ' + change, async t => {
      const { state, ledger, start, next } = await setup(t)
      const f = await start()
      const c = call('transition', f.row.workflowInstanceId)
      const rows = (await readFile(ledger.eventsFile, 'utf8')).trimEnd().split('\n').map(s => JSON.parse(s))
      assert.equal(rows[index].kind, index === 1 ? 'delivery_started' : 'run_delivered')
      if (change === 'mismatch') rows[index].workflowInstanceId = randomUUID()
      else delete rows[index].workflowInstanceId
      await writeFile(ledger.eventsFile, rows.map(row => JSON.stringify(row) + '\n').join(''))
      assert.equal((await f.send(c)).ok, false)
      assert.equal((await (await next(f)).send(c)).ok, false)
      assert.equal(state.writes.length, 0)
    })
  }
}

test('a synchronous Router may use only its own durable start under the admission lock', { timeout: 4000 }, async t => {
  const { state, ledger, gateway, context } = await setup(t)
  const seed = intent()
  const c = call('transition', seed.workflowInstanceId)
  const broker = gateway()
  await ledger.beginAttemptIfAbsent(seed, async (row, { recordDeliveryStarted }) => {
    const ctx = context(row)
    assert.equal((await broker.execute(c, ctx)).ok, false)
    recordDeliveryStarted()
    assert.equal((await broker.execute(c, ctx)).ok, true)
    return { kind: 'run_delivered', agentId: actor, requestId: row.attemptId,
      reconciliationHandle: ctx.sourceTurnExecutionId, sessionId: 'main' }
  })
  assert.equal(state.effects, 1)
  assert.equal(state.writes[0].key, expected(seed, 'transition'))
  const abandoned = intent()
  const row = (await ledger.beginAttemptIfAbsent(abandoned)).attempt
  await ledger.recordDeliveryStarted(abandoned)
  await ledger.mutate(async () => {
    assert.equal((await broker.execute(c, context(row))).ok, false)
  })
  assert.equal(state.writes.length, 1)
})

async function workflowCase(t) {
  const { start, state, next } = await setup(t)
  const active = await start()
  // These workflow runs are not assignment-profile deliveries. Ordinary
  // read RPCs do not carry a write-position-only assignment permit.
  delete active.ctx.sourceRpc.maySend
  const { workflowInstanceId, nodeVisitId } = active.row
  const read = { capabilityId: 'workflow_instance_detail', operation: 'read', args: { workflowInstanceId } }
  const change = call('transition', workflowInstanceId)
  const digest = 'd'.repeat(64)
  change.args.submissionPayload = { entryDigest: digest, optionEnabled: false, check: 'mode_a' }
  const schema = { type: 'object', additionalProperties: false,
    properties: { entryDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      check: { const: 'mode_a' }, optionEnabled: { const: false } },
    required: ['entryDigest', 'check', 'optionEnabled'] }
  state.detail = { instance: { workflow_instance_id: workflowInstanceId, workflow_state_version: 1 },
    current_node_visit_id: nodeVisitId,
    outgoing_transitions: [{ transition_id: change.args.transitionDefinitionId,
      executable_for_actor: false, submission_schema: schema }] }
  return { active, state, next, read, change, digest }
}

function routed(active) {
  const turnExecutionId = active.ctx.sourceTurnExecutionId
  const execution = { sessionId: 'main', settled: false,
    workflowProvenance: Object.freeze({ ...active.ctx.workflowProvenance }) }
  const proc = { agentId: actor, state: 'READY', processGeneration: 'test',
    executions: new Map([[turnExecutionId, execution]]) }
  const seen = []
  const relay = createParentRpcHandler({ agentId: actor, getProc: () => proc, log: { log() {} },
    getBrokerGateway: () => ({ execute(call, ctx) {
      seen.push(ctx)
      return active.broker.execute(call, ctx)
    } }) })
  const request = async params => ({ ok: true,
    result: structuredClone(await relay(BROKER_RPC_METHOD, structuredClone(params), { turnExecutionId })) })
  return { seen, send: ({ capabilityId, operation, args }) => {
    const manifest = DEFAULT_MANIFESTS.find(m => m.id === capabilityId)
    return invoke(manifest, createRelayHandlers(manifest, request), { operation, args }, {})
  } }
}

test('malformed digest yields field diagnostic, then one correct transition and an unchanged replay', async t => {
  const { active, state, read, change, digest } = await workflowCase(t)
  const { send, seen } = routed(active)
  const detail = await send(read)
  assert.equal(detail.ok, true)
  const malformed = structuredClone(change)
  malformed.args.submissionPayload.entryDigest = digest.slice(1)
  const result = await send(malformed)
  assert.notEqual(seen[0], seen[1])
  assert.equal(seen[0].workflowProvenance, seen[1].workflowProvenance)
  assert.equal(result.error.code, 'invalid_arguments')
  assert.equal(result.error.status, undefined)
  const manifest = DEFAULT_MANIFESTS.find(m => m.id === change.capabilityId)
  const { definition } = buildToolDefinition({ manifest, handlers: {} })
  const rendered = definition.output.render({ operation: 'transition' }, result)[0].text
  assert.match(rendered, /submissionPayload field entryDigest.*64 lowercase hexadecimal characters, got length 63/)
  assert.match(rendered, /sent no transition/)
  assert.equal(rendered.includes(digest.slice(1)), false)
  assert.equal(state.writes.length, 0)
  assert.equal(state.receipts.size, 0)
  const first = await send(change)
  assert.equal(first.ok, true)
  assert.deepEqual(await send(change), first)
  assert.equal(state.effects, 1)
  assert.equal(state.writes.length, 2)
  assert.deepEqual(state.writes.map(w => w.key), Array(2).fill(expected(active.row, 'transition')))
  assert.deepEqual(state.writes[0].body.submissionPayload, change.args.submissionPayload)
  assert.equal(state.receipts.size, 1)
})

test('structural contradictions stay local, never repair a payload or trust an executability hint', async t => {
  const { active, state, read, change } = await workflowCase(t)
  assert.equal((await active.send(read)).ok, true)
  for (const delta of [ { check: 'impostor' }, { optionEnabled: true },
    { extra: 'text' }, { entryDigest: 'A'.repeat(64) }, { entryDigest: 42 }, { check: undefined } ]) {
    const bad = structuredClone(change)
    Object.assign(bad.args.submissionPayload, delta)
    if (Object.hasOwn(delta, 'check') && delta.check === undefined) delete bad.args.submissionPayload.check
    assert.equal((await active.send(bad)).error.code, 'invalid_arguments')
  }
  assert.equal(state.writes.length, 0)
  assert.equal((await active.send(change)).ok, true)
  assert.equal(state.writes.length, 1)
})

test('genuine service 422 remains authoritative across readback and re-entry with changed arguments', async t => {
  const { active, state, next, read, change } = await workflowCase(t)
  assert.equal((await active.send(read)).ok, true)
  state.rejectSubmission = true
  const denied = await active.send(change)
  assert.equal(denied.error.status, 422)
  assert.equal(denied.error.code, 'submission_validation_failed')
  state.rejectSubmission = false
  assert.equal((await active.send(read)).ok, true)
  assert.equal((await active.send(change)).error.status, 422)
  const second = await next(active)
  delete second.ctx.sourceRpc.maySend
  assert.equal((await second.send(read)).ok, true)
  const alternate = structuredClone(change)
  alternate.args.submissionPayload.entryDigest = 'a'.repeat(64)
  assert.equal((await second.send(alternate)).error.code, 'idempotency_conflict')
  assert.deepEqual(state.writes.map(w => w.key), Array(3).fill(expected(active.row, 'transition')))
  assert.equal(state.receipts.size, 1)
  assert.equal(state.effects, 0)
})

test('an old malformed submission cannot look locally correctable on a new generation', async t => {
  const { active, state, next, read, change } = await workflowCase(t)
  const malformed = structuredClone(change)
  malformed.args.submissionPayload.entryDigest = 'd'.repeat(63)
  state.rejectSubmission = true
  // Simulate an existing denied receipt from a client that skipped detail.
  assert.equal((await active.send(malformed)).error.status, 422)
  state.rejectSubmission = false
  const { send } = routed(await next(active))
  assert.equal((await send(read)).ok, true)
  assert.equal((await send(malformed)).error.status, 422)
  assert.equal((await send(change)).error.code, 'idempotency_conflict')
  assert.deepEqual(state.writes.map(w => w.key), Array(3).fill(expected(active.row, 'transition')))
  assert.equal(state.receipts.size, 1)
  assert.equal(state.effects, 0)
})

test('a lost reply followed by a new detail cannot turn an existing receipt into a local diagnostic', async t => {
  const { active, state, read, change } = await workflowCase(t)
  const { send } = routed(active)
  assert.equal((await send(read)).ok, true)
  state.lose = true
  assert.equal((await send(change)).ok, false)
  assert.equal(state.writes.length, 1)
  assert.equal(state.effects, 1)
  // A changed definition must not cause local interception of the original replay.
  state.detail.outgoing_transitions[0].submission_schema.properties.optionEnabled.const = true
  assert.equal((await send(read)).ok, true)
  assert.equal((await send(change)).ok, true)
  assert.deepEqual(state.writes.map(w => w.key), Array(2).fill(expected(active.row, 'transition')))
  assert.equal(state.receipts.size, 1)
  assert.equal(state.effects, 1)
})

const explicitDraft = n => ({ $schema: 'http://json-schema.org/draft-0' + n + '/schema#' })
const withReference = { type: 'object', definitions: { id: { type: 'string' } },
  properties: { id: { $ref: '#/definitions/id', type: 'integer' } } }
for (const [name, schema] of [
  ['draft-07 ignores reference siblings', { ...explicitDraft(7), ...withReference }],
  ['draft-04 ignores const', { ...explicitDraft(4), type: 'object', properties: { id: { const: false } } }],
  ['inline property reference', withReference],
  ['root reference', { type: 'object', $ref: '#/definitions/root', definitions: { root: { type: 'object' } },
    properties: { id: { type: 'integer' } } }],
  ['nested explicit dialect', { type: 'object', properties: { id: { ...explicitDraft(4), const: false } } }],
]) {
  test('defer to service for ' + name, async t => {
    const { active, state, read, change } = await workflowCase(t)
    state.detail.outgoing_transitions[0].submission_schema = schema
    change.args.submissionPayload = { id: 'abc' }
    const { send } = routed(active)
    assert.equal((await send(read)).ok, true)
    assert.equal((await send(change)).ok, true)
    assert.equal(state.writes.length, 1)
    assert.deepEqual(state.writes[0].body.submissionPayload, { id: 'abc' })
    assert.equal(state.writes[0].key, expected(active.row, 'transition'))
  })
}

test('a restricted assignment preserves its original single-send permit and denial handling', async t => {
  const { active, state, read, change } = await workflowCase(t)
  const history = []
  const relay = assignmentRelay({ transitions: [change.args.transitionDefinitionId] },
    { workflowInstanceId: change.args.workflowInstanceId, stateVersion: 1 },
    { authorize: () => true }, () => true, event => history.push(event))
  const send = input => relay('restricted', input, maySend => {
    const ctx = Object.defineProperty({ ...active.ctx }, 'sourceRpc',
      { value: { ...active.ctx.sourceRpc, maySend } })
    return active.broker.execute(input, ctx)
  })
  assert.equal((await send(read)).ok, true)
  change.args.submissionPayload.entryDigest = 'f'.repeat(63)
  state.rejectSubmission = true
  assert.equal((await send(change)).error.status, 422)
  assert.equal(history.at(-1).result, 'unknown')
  assert.equal(history.at(-1).commandKey, expected(active.row, 'transition'))
  assert.equal(history.filter(event => event.kind === 'dispatch').length, 1)
  assert.equal((await send(change)).error.code, 'ASSIGNMENT_OPERATION_DENIED')
  assert.equal(state.writes.length, 1)
  assert.equal(state.effects, 0)
})
