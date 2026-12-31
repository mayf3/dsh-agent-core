import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandPosition } from '../../../../workflow-execution/src/ledger-plan.js'
import { ExecutionLedger } from '../../../../workflow-execution/src/ledger.js'
import { DEFAULT_MANIFESTS } from '../../../src/index.js'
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
    return { row, ctx, seed, send: c => broker.execute(c, ctx) }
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
