import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { bindOwnerEvidence, createBoundOwner } from '../../src/workflow/owner-round/provider.js'
import { installOrdinaryOwnerFollowup } from '../../src/workflow/owner-round/installation.js'
import { createOwnerFollowupConsumer } from '../../src/workflow/owner-followup-consumer.js'
import { PACKET, makeAcceptanceStore, inputFor } from '../fixtures/owner-followup-round.js'

const packet = { ...PACKET, reason: 'DEADLINE' }
const { workflowInstanceId, nodeVisitId, assistanceCaseId, ownerPrincipalId } = packet
const { principalId, clientId } = inputFor(packet).service
const agentId = 'agt_domain-owner'
const service = { servicePrincipalId: principalId, serviceClientId: clientId, servicePrincipalType: 'service' }

function fixture() {
  const binding = { enabled: true, agentId, bindingId: 'bind-runner', ownerPrincipalId, capabilities: ['workflow.execute', 'workflow.read'] }
  const deadlineCase = { workflowInstanceId, nodeVisitId, assistanceCaseId, round: 1, requestCommandId: randomUUID(),
    workflowStateVersion: 4, decisionRevision: 1 }
  const scope = { domainId: randomUUID(), nodeId: randomUUID(), definitionVersionId: randomUUID(), nodeKey: 'node_a',
    definitionKey: 'flow_a', escalationPrincipalId: randomUUID(), validFromMs: Date.now() - 10000,
    expiresAtMs: Date.now() + 60000, deadlineCase }
  const approval = { service, binding, scope, verifier: { verifierId: 'checker', source: 'isolated', authorizedRole: 'inspector' } }
  const iso = delta => new Date(Date.now() + delta).toISOString()
  const detail = { workflowInstanceId, nodeVisitId, assistanceCaseId, currentNodeVisitId: nodeVisitId, status: 'OWNER_PENDING',
    createdAt: iso(-7200000), requestCommandId: deadlineCase.requestCommandId, decisionCohort: 'MANAGED', workflowStateVersion: 4,
    domainId: scope.domainId, definitionKey: scope.definitionKey, node: { nodeId: scope.nodeId, nodeKey: scope.nodeKey },
    requestedByPrincipalId: scope.escalationPrincipalId, ownerFollowupGap: { kind: 'NO_DISPOSITION', nextAction: 'REVIEW_OR_BIND' },
    ownerFollowup: { ownerPrincipalId, round: 1, reason: 'DEADLINE', state: 'GOV_REQUIRED', deadlineAt: iso(-3600000), nextCheckAt: null } }
  const route = { domainId: scope.domainId, workflowInstanceId, nodeVisitId, assistanceCaseId, classification: 'TECHNICAL',
    decisionRevision: 1, custodyState: 'PENDING_HANDOFF' }
  const live = { granted: true, calls: [], unexpected: [], detail, route, items: [
    { ...detail, assistanceCaseId: randomUUID(), content: 'unrelated' }, structuredClone(detail),
  ] }
  const inputs = { approval, readDelegation: () => live.granted ? approval : null,
    readReceipt() { live.unexpected.push('receipt') } }
  const install = () => {
    const bound = createBoundOwner(inputs)
    const gateway = { async execute(call, actor) {
      const name = call.operation
      if (actor.agentId !== agentId || call.capabilityId !== 'workflow_assistance_read'
        || !['detail', 'decision_routing', 'owner_inbox'].includes(name)) live.unexpected.push(name)
      live.calls.push(name)
      if (name === 'owner_inbox') {
        assert.deepEqual(call.args, { limit: 50 })
        if (live.revoke) live.granted = false
        return { ok: true, result: { items: structuredClone(live.items) } }
      }
      assert.deepEqual(call.args, { assistanceCaseId })
      return { ok: true, result: structuredClone(name === 'detail' ? detail : route) }
    } }
    bindOwnerEvidence(bound, { inspectFresh() { live.unexpected.push('inspection') } }, {}, gateway)
    return installOrdinaryOwnerFollowup(bound, gateway).consumers
  }
  return { live, scope, install }
}

async function run(t, change = () => {}) {
  const { live, install } = fixture()
  change(live)
  const { acceptance, store } = await makeAcceptanceStore(t, { register: false })
  const worker = createOwnerFollowupConsumer({ acceptance, consumers: install(), service: { ...service, restrictedOwnerChannel: true } })
  const input = inputFor(packet)
  try {
    assert.ok((await worker.start()).ok)
    assert.ok((await worker.accept(input)).accepted)
    await worker.drain()
    const prior = await store.readRecord(input.requestId)
    const replay = await worker.accept(input)
    assert.equal(replay.ok === true, live.granted)
    await worker.drain()
    const { record } = await store.readRecord(input.requestId)
    assert.equal(record.state, 'ACCEPTED')
    assert.equal(record.writeIntent, null)
    assert.deepEqual(live.unexpected, [])
    assert.equal(live.calls.filter(x => x === 'decision_routing').length, 1)
    assert.equal(JSON.stringify(record).includes('unrelated'), false)
    if (!live.granted) assert.equal(prior.record.failures.at(-1).code, 'owner_followup_handoff_unclosed')
    return { record: prior.record, live }
  } finally { await worker.stop() }
}

test('deadline pin reads one original handoff, retains the gap and never signs, resolves or retries', async t => {
  const { record, live } = await run(t)
  assert.equal(live.calls.filter(x => x === 'owner_inbox').length, 1)
  assert.equal(record.failures.at(-1).step, 'OWNER_RETURN')
  assert.equal(record.failures.at(-1).code, 'owner_check_review_or_bind')
})

test('historical permission is explicit, versioned, revocable and incompatible with intake', async () => {
  const { scope, live, install } = fixture()
  const pin = scope.deadlineCase
  delete scope.deadlineCase
  assert.notEqual(await install()[0].ready({ packet }), true)
  for (const value of [null, {}, { ...pin, round: 0 }, { ...pin, extra: true }, { ...pin, decisionRevision: -1 }]) {
    scope.deadlineCase = value
    assert.throws(install)
  }
  scope.deadlineCase = pin
  scope.acceptTechnicalCustody = true
  assert.throws(install)
  delete scope.acceptTechnicalCustody
  const [host] = install()
  assert.equal(host.prepareCustody, undefined)
  assert.equal(host.deadlineReadOnly, true)
  assert.equal(await host.ready({ packet }), true)
  for (const key of ['ownerPrincipalId', 'workflowInstanceId', 'assistanceCaseId', 'nodeVisitId', 'reason', 'round']) {
    assert.notEqual(await host.ready({ packet: { ...packet, [key]: key === 'round' ? 2 : key === 'reason' ? 'RECHECK' : randomUUID() } }), true)
  }
  for (const key of ['domainId', 'requestCommandId', 'workflowStateVersion', 'currentNodeVisitId', 'requestedByPrincipalId']) {
    const prior = live.detail[key]
    live.detail[key] = key === 'workflowStateVersion' ? 5 : randomUUID()
    assert.notEqual(await host.ready({ packet }), true)
    live.detail[key] = prior
  }
  live.granted = false
  assert.notEqual(await host.ready({ packet }), true)
})

for (const [name, change] of Object.entries({
  missing: x => x.items.pop(), ambiguous: x => x.items.push(x.items[1]),
  access: x => { x.items[1].currentAccess = 'requester' }, drift: x => x.items[1].workflowStateVersion++,
  changed: x => x.route.decisionRevision++, unrelated: x => { x.route.workflowInstanceId = randomUUID() },
  signed: x => { x.route.custodyState = 'ACCEPTED' }, revoked: x => { x.revoke = true },
})) test('deadline stays unclosed on ' + name, async t => {
  const { record } = await run(t, change)
  assert.equal(record.failures.at(-1).code, 'owner_followup_handoff_unclosed')
})


test('recovery resumes a pending deadline once and retains its return through log rotation', async t => {
  const { live, install } = fixture()
  const { acceptance, store } = await makeAcceptanceStore(t, { register: false })
  const input = inputFor(packet)
  // Simulate interruption after durable acceptance and before the first read.
  assert.equal((await acceptance.accept(input)).accepted, true)
  async function restart() {
    const worker = createOwnerFollowupConsumer({ acceptance, consumers: install(), service: { ...service, restrictedOwnerChannel: true } })
    try {
      assert.equal((await worker.start()).ok, true)
      await worker.drain()
    } finally { await worker.stop() }
  }
  await restart()
  assert.equal(live.calls.filter(x => x === 'owner_inbox').length, 1)
  const count = live.calls.length
  await restart()
  assert.equal(live.calls.length, count)
  for (let i = 0; i < 33; i++) {
    const note = await store.recordFailure(input.requestId, { step: 'AUTHORITY_CHECK', code: 'owner_readiness_stopped' })
    assert.equal(note.ok, true)
  }
  await restart()
  assert.equal(live.calls.length, count)
  const { record } = await store.readRecord(input.requestId)
  assert.equal(record.state, 'ACCEPTED')
  assert.equal(record.writeIntent, null)
  assert.equal(record.failures.filter(x => x.step === 'OWNER_RETURN').length, 1)
})
