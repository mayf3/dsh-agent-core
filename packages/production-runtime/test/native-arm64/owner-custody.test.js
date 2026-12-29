// CTR-OF-001/002/005/006/007. Real store, installed runner, mapping and
// transport. Simulate remote observations only. No service or network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createBrokerGateway } from '../../../broker/src/gateway.js'
import { invoke } from '../../../broker/src/mapping.js'
import { createHttpHandlers, createHttpTransport } from '../../../broker/src/transport/http.js'
import { workflowAssistanceActionManifest, workflowAssistanceReadManifest } from '../../../broker/src/capabilities/workflow/assistance.js'
import { attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
import { bindOwnerEvidence, createBoundOwner } from '../../src/workflow/owner-round/provider.js'
import { sameCustody } from '../../src/workflow/owner-round/provider-routing.js'
import { installOrdinaryOwnerFollowup } from '../../src/workflow/owner-round/installation.js'
import { createOwnerFollowupConsumer } from '../../src/workflow/owner-followup-consumer.js'
import { roundGate } from '../../src/workflow/owner-round/gate.js'
import { PACKET, makeAcceptanceStore, inputFor, classifyPayload, OTHER_OWNER } from '../fixtures/owner-followup-round.js'

const { workflowInstanceId, nodeVisitId, assistanceCaseId, ownerPrincipalId } = PACKET
const iso = delta => new Date(Date.now() + delta).toISOString()
const agentId = 'agt_domain-owner'

function offer() {
  const { principalId, clientId } = inputFor().service
  const service = { servicePrincipalId: principalId, serviceClientId: clientId, servicePrincipalType: 'service' }
  const binding = { enabled: true, agentId, bindingId: 'bind-runner', ownerPrincipalId, capabilities: ['workflow.execute', 'workflow.read'] }
  const scope = { escalationPrincipalId: randomUUID(), domainId: randomUUID(), definitionKey: 'research', nodeKey: 'check',
    validFromMs: Date.now() - 60_000, expiresAtMs: Date.now() + 60_000 }
  const verifier = { verifierId: 'checker', source: 'isolated', authorizedRole: 'inspector' }
  const approval = { service, binding, scope, verifier }
  const requestCommandId = randomUUID(), decisionCohort = 'MANAGED'
  const dispatchIntentId = randomUUID(), attemptId = attemptIdFor(nodeVisitId, 3)
  const escalation = { reason: 'ATTEMPTS_EXHAUSTED', attemptCount: 3, lastAttemptId: attemptId, dispatchIntentId }
  const detail = { assistanceCaseId, workflowInstanceId, nodeVisitId, currentNodeVisitId: nodeVisitId,
    domainId: scope.domainId, definitionKey: scope.definitionKey, node: { nodeKey: scope.nodeKey }, createdAt: iso(-1000),
    requestCommandId, requestedByPrincipalId: scope.escalationPrincipalId, decisionCohort, workflowStateVersion: 2, status: 'OWNER_PENDING',
    ownerFollowup: { ownerPrincipalId, reason: 'RECHECK', round: 1, state: 'PENDING', deadlineAt: iso(50000), nextCheckAt: null },
    request: { supportingPayload: { ...escalation, source: 'execution_policy' } },
    escalatedAt: null, resolvedAt: null, voidedAt: null, escalation: null, resolution: null,
    escalatedByPrincipalId: null, resolvedByPrincipalId: null }
  const row = { domainId: scope.domainId, workflowInstanceId, nodeVisitId, assistanceCaseId, decisionRevision: 2, classification: 'TECHNICAL',
    custodyState: 'PENDING_HANDOFF', custodyResponsiblePrincipalId: null, custodyReceiptRef: null,
    questionDraft: null, questionDraftDigest: null, evidenceRefs: [{ sourceType: 'example', id: 'record' }], createdAt: iso(-100),
    // Paired Svc tests/decision_handoff/custody.rs Case::route sends no duplicate aliases.
    disposition: { kind: 'TECHNICAL', originalOperationRef: requestCommandId,
      sourceAuthorityRef: 'case:' + assistanceCaseId, responsiblePrincipalId: ownerPrincipalId } }
  return { approval, service, detail, row }
}

function wire({ store, live, row, scenario }) {
  const transport = createHttpTransport({
    credentialProvider: { getCredential() {
      if (live.round === 1 && scenario === 'credential-missing') return
      if (live.round === 1 && scenario === 'credential-throws') throw Error('unavailable')
      return { clientId: 'synthetic', clientSecret: 'synthetic' }
    } },
    targets: [{ targetId: 'svc-workflow', allowedOrigin: 'https://svc.invalid', audience: 'svc-workflow' }],
    authServiceOrigin: 'https://auth.invalid',
    async fetchImpl(url, init) {
      if (url.startsWith('https://auth.invalid/')) {
        if (scenario === 'revoke') live.grant.scope.acceptTechnicalCustody = false
        return Response.json({ access_token: 'fixture', expires_in: 60 })
      }
      const requestId = url.split('/').at(-1)
      const { record } = await store.readRecord(inputFor({ ...PACKET, round: live.round }).requestId)
      live.send.push({ url, method: init.method, body: JSON.parse(init.body), key: record.writeIntent?.key, state: record.state })
      if (scenario === '401' && live.send.length === 1) return new Response(null, { status: 401 })
      if (scenario === 'conflict') return Response.json({ code: 'custody_conflict' }, { status: 409 })
      if (scenario === 'refusal') return Response.json({ code: 'custody_actor_mismatch' }, { status: 403 })
      const receiptRef = 'custody:' + requestId
      Object.assign(row, { custodyState: 'ACCEPTED', custodyResponsiblePrincipalId: ownerPrincipalId, custodyReceiptRef: receiptRef })
      if (scenario === 'lost') throw Error('reply lost after commit')
      const result = { assistanceCaseId, decisionRevision: 2, custodyState: 'ACCEPTED', responsiblePrincipalId: ownerPrincipalId, receiptRef }
      if (scenario === 'wrong-receipt') result.receiptRef = 'custody:' + randomUUID()
      if (scenario === 'wrong-person') result.responsiblePrincipalId = OTHER_OWNER
      if (scenario === 'wrong-revision') result.decisionRevision++
      if (scenario === 'drift') row.decisionRevision++
      if (scenario === 'stale') row.custodyReceiptRef = 'custody:' + randomUUID()
      if (scenario === 'inner') result.error = 'unverifiable'
      if (scenario === 'bad-status') return Response.json(result, { status: 503 })
      return Response.json(result)
    },
  })
  const handlers = createHttpHandlers(workflowAssistanceActionManifest, transport)
  return call => invoke(workflowAssistanceActionManifest, handlers, call, { resolvePrincipal: () => undefined })
}

async function fixture(t, { change, scenario, optIn = true } = {}) {
  const { detail, row, approval, service } = offer()
  change?.(row, detail)
  const { acceptance, store } = await makeAcceptanceStore(t, { register: false })
  if (optIn) approval.scope.acceptTechnicalCustody = optIn
  const live = { grant: structuredClone(approval), calls: [], send: [], retests: 0, readbacks: 0, proofs: 0 }
  const installation = createBoundOwner({ approval, readDelegation: () => live.grant, readReceipt() { live.retests++ } })
  const action = wire({ store, live, row, scenario })
  const gateway = { async execute(call, actor) {
    live.calls.push(call.operation)
    if (actor.agentId !== agentId) throw Error('wrong caller')
    if (call.operation === 'detail') return { ok: true, result: structuredClone(detail) }
    if (call.operation === 'decision_routing' && call.capabilityId === 'workflow_assistance_read') {
      if (scenario === 'missing') return { ok: false, error: { code: 'decision_routing_not_found' } }
      if (live.send.length) live.readbacks++
      return { ok: true, result: structuredClone(row) }
    }
    if (call.operation !== 'custody' || call.capabilityId !== 'workflow_assistance_action') throw Error('unexpected action')
    if (live.round === 1 && scenario?.startsWith('gateway-')) {
      const manifests = scenario === 'gateway-unavailable' ? [] : [workflowAssistanceActionManifest, workflowAssistanceReadManifest]
      const broker = createBrokerGateway({ manifests, targets: [],
        authServiceOrigin: 'https://auth.invalid', credentialsFile: undefined })
      const reply = await broker.execute(call, actor)
      return scenario === 'gateway-copied' ? structuredClone(reply) : reply
    }
    if (scenario === 'unverified-denial') return { ok: false, error: { code: 'credential_unavailable' } }
    return action(call)
  } }
  bindOwnerEvidence(installation, { inspectFresh() { live.proofs++ } }, {}, gateway)
  const { consumers } = installOrdinaryOwnerFollowup(installation, gateway)
  const build = () => createOwnerFollowupConsumer({ acceptance, consumers, service: { ...service, restrictedOwnerChannel: true } })
  let worker = build()
  t.after(() => worker.stop())
  async function run(round, restart = false) {
    live.round = round
    detail.ownerFollowup.round = round
    if (restart) {
      await worker.stop()
      worker = build()
    }
    assert.ok((await worker.start()).ok)
    const input = inputFor({ ...PACKET, round })
    assert.ok((await worker.accept(input)).accepted)
    await worker.drain()
    return (await store.readRecord(input.requestId)).record
  }
  return { live, run }
}

test('named offer commits by the durable path UUID and does not resolve in its intake round', async t => {
  const { run, live } = await fixture(t, { scenario: '401' })
  const first = await run(1)
  assert.equal(first.state, 'COMPLETED', JSON.stringify({ first, live }))
  const path = 'https://svc.invalid/internal/v1/assistance-cases/' + assistanceCaseId
    + '/decision-routing/2/custody/' + first.writeIntent.key
  const expected = { url: path, method: 'PUT', body: { custodyState: 'ACCEPTED' }, key: first.writeIntent.key, state: 'WRITE_INTENT' }
  assert.deepEqual(live.send, [expected, expected])
  assert.equal(live.readbacks, 1)
  assert.equal(live.proofs, 0)
  assert.equal((await run(1)).state, 'COMPLETED')
  await run(2)
  assert.ok(live.proofs > 0)
  assert.equal(live.retests, 0)
  assert.equal(live.send.length, 2)
  assert.ok(!live.calls.includes('resolve'))
})

test('no opt-in, missing classification or incomplete, foreign or forged offer never reserves a write', async t => {
  for (const options of [
    { optIn: false }, { optIn: 'true' }, { scenario: 'missing' },
    { change: r => { r.disposition.responsiblePrincipalId = OTHER_OWNER } },
    { change: r => { delete r.disposition.responsiblePrincipalId } },
    { change: r => { delete r.disposition.sourceAuthorityRef } },
    { change: r => { r.disposition.sourceAuthorityRef = 'case:' + randomUUID() } },
    { change: r => { delete r.disposition.originalOperationRef } },
    { change: r => { r.disposition.originalOperationRef = randomUUID() } },
    { change: r => { r.disposition.requestCommandId = randomUUID() } },
    { change: r => { r.disposition.assistanceCaseId = randomUUID() } },
    { change: r => { r.disposition.extra = { originalOperationRef: r.disposition.originalOperationRef } } },
    { change: r => { r.disposition.originalExecutionProof = true } },
    { change: r => { r.custodyReceiptRef = 'untrusted' } },
    { change: r => { r.evidenceRefs = [] } },
    { change: r => { r.workflowInstanceId = randomUUID() } },
    { change: r => { r.nodeVisitId = randomUUID() } },
    { change: r => { r.classification = 'EFFECT_UNKNOWN' } },
    { change: (_, detail) => { detail.request.supportingPayload.source = 'other' } },
  ]) {
    const { live, run } = await fixture(t, options)
    assert.equal((await run(1)).writeIntent, null, options.change?.toString())
    assert.equal(live.send.length, 0)
    assert.ok(live.calls.every(op => ['detail', 'decision_routing'].includes(op)))
    assert.equal(live.retests, 0)
  }
})

test('only the canonical top-level ADH work-order reference is not execution evidence', async () => {
  const { detail, row } = offer()
  const evaluate = roundGate({ bounded: async fn => ({ ok: true, value: await fn() }), clock: Date.now })
  const check = async disposition => {
    const payload = classifyPayload({ disposition })
    const original = structuredClone(payload)
    const result = await evaluate({ operation: 'classify', payload }, detail)
    assert.deepEqual(payload, original)
    return result.ok
  }
  assert.equal(await check(row.disposition), true)
  assert.equal(await check({ ...row.disposition, originalOperationRef: randomUUID() }), false)
  assert.equal(await check({ ...row.disposition, sourceAuthorityRef: 'forged' }), false)
  assert.equal(await check({ ...row.disposition, attemptRef: 'forged' }), false)
  assert.equal(await check({ ...row.disposition, nested: { originalOperationRef: detail.requestCommandId } }), false)
  assert.equal(await check({ assistanceCaseId, requestCommandId: detail.requestCommandId }), true)
})

test('lost, ambiguous or mismatched custody replies survive duplicate delivery, restart and later rounds', async t => {
  for (const scenario of ['lost', 'conflict', 'wrong-receipt', 'wrong-person', 'wrong-revision', 'inner', 'drift', 'stale', 'bad-status']) {
    const { live, run } = await fixture(t, { scenario })
    const first = await run(1)
    assert.equal(first.state, 'UNKNOWN', scenario)
    assert.equal((await run(1, true)).writeIntent.key, first.writeIntent.key)
    assert.equal((await run(2)).writeIntent, null)
    assert.equal(live.send.length, 1)
    assert.equal(live.retests, 0)
    assert.equal(live.proofs, 0)
  }
})

test('definite service refusal is retained as failed, without a resolve or automatic resend', async t => {
  const { live, run } = await fixture(t, { scenario: 'refusal' })
  const result = await run(1)
  assert.equal(result.state, 'FAILED', JSON.stringify(result))
  assert.equal(result.resultRef.code, 'custody_actor_mismatch')
  assert.equal(live.send.length, 1)
})

test('delegation revocation during token acquisition stops the actual PUT', async t => {
  const { live, run } = await fixture(t, { scenario: 'revoke' })
  const result = await run(1)
  assert.equal(result.state, 'FAILED')
  assert.equal(result.resultRef.code, 'custody_not_sent')
  assert.equal(live.send.length, 0)
})

test('paired ACCEPTED offer derives absent aliases only from the exact ADH references', () => {
  const { detail, row } = offer()
  Object.assign(row, { custodyState: 'ACCEPTED', custodyResponsiblePrincipalId: ownerPrincipalId, custodyReceiptRef: 'custody:' + randomUUID() })
  const valid = patch => sameCustody({ ok: true, result: { ...row, disposition: { ...row.disposition, ...patch } } },
    detail, { decisionRevision: row.decisionRevision })
  assert.ok(valid({}))
  assert.ok(valid({ assistanceCaseId, requestCommandId: detail.requestCommandId }))
  for (const patch of [{ assistanceCaseId: randomUUID() }, { requestCommandId: randomUUID() },
    { originalOperationRef: randomUUID() }, { sourceAuthorityRef: 'case:' + randomUUID() },
    { responsiblePrincipalId: OTHER_OWNER }, { originalOperationRef: undefined }]) assert.equal(valid(patch), false)
})

test('trusted gateway or transport refusal before PUT preserves the next authorized round', async t => {
  for (const scenario of ['gateway-unavailable', 'gateway-denial', 'credential-missing', 'credential-throws']) {
    const { live, run } = await fixture(t, { scenario })
    const first = await run(1)
    assert.equal(first.state, 'FAILED', scenario)
    assert.equal(first.resultRef.code, 'custody_not_sent')
    assert.equal(live.send.length, 0)
    const next = await run(2, true)
    assert.equal(next.state, 'COMPLETED', JSON.stringify(next))
    assert.equal(live.send.length, 1)
    assert.equal(live.send[0].key, next.writeIntent.key)
    assert.equal(live.proofs, 0)
  }
})

test('an unverified gateway error alone cannot clear a durable write intent', async t => {
  for (const scenario of ['unverified-denial', 'gateway-copied']) {
    const { live, run } = await fixture(t, { scenario })
    assert.equal((await run(1)).state, 'UNKNOWN')
    assert.equal((await run(2, true)).writeIntent, null)
    assert.equal(live.calls.filter(op => op === 'custody').length, 1)
  }
})
