import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { bindOwnerEvidence, createBoundOwner, registerBoundOwner } from '../../src/workflow/owner-round/provider.js'
import { installOrdinaryOwnerFollowup } from '../../src/workflow/owner-round/installation.js'
import { takeOwnerFollowupInstallation } from '../../src/workflow/owner-round/launch.js'
import { attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
import { projectRouting, sameCustody } from '../../src/workflow/owner-round/provider-routing.js'
import { RETEST_RECEIPT_KIND } from '../../src/workflow/owner-assistance-followup-retest.js'

const iso = delta => new Date(Date.now() + delta).toISOString()

function setup(pins = {}) {
  const service = { servicePrincipalId: randomUUID(), serviceClientId: 'paired', servicePrincipalType: 'service' }
  const ownerPrincipalId = randomUUID()
  const binding = { enabled: true, agentId: 'agt_owner', bindingId: 'owner', ownerPrincipalId,
    capabilities: ['workflow.execute', 'workflow.read'] }
  const scope = { ...pins, escalationPrincipalId: randomUUID(), domainId: randomUUID(), definitionKey: 'research', nodeKey: 'check',
    validFromMs: Date.now() - 60_000, expiresAtMs: Date.now() + 60_000 }
  const verifier = { verifierId: 'checker', source: 'isolated', authorizedRole: 'inspector' }
  const approval = { service, binding, scope, verifier }
  const workflowInstanceId = randomUUID(), nodeVisitId = randomUUID(), assistanceCaseId = randomUUID()
  const packet = { workflowInstanceId, nodeVisitId, assistanceCaseId, ownerPrincipalId, round: 1, reason: 'RECHECK' }
  const requestCommandId = randomUUID(), decisionCohort = 'LEGACY'
  const coordinates = { workflowInstanceId, nodeVisitId, assistanceCaseId, ownerPrincipalId, round: 1, requestCommandId,
    decisionCohort, expectedWorkflowStateVersion: 2, decisionRevision: null, decisionRevisionAbsent: true }
  const dispatchIntentId = randomUUID(), attemptId = attemptIdFor(nodeVisitId, 3)
  const escalation = { reason: 'ATTEMPTS_EXHAUSTED', attemptCount: 3, lastAttemptId: attemptId, dispatchIntentId }
  const detail = { assistanceCaseId, workflowInstanceId, nodeVisitId, currentNodeVisitId: nodeVisitId,
    domainId: scope.domainId, definitionKey: scope.definitionKey, node: { nodeKey: scope.nodeKey }, createdAt: iso(-1000),
    requestCommandId, requestedByPrincipalId: scope.escalationPrincipalId, decisionCohort, workflowStateVersion: 2, status: 'OWNER_PENDING',
    ownerFollowup: { ownerPrincipalId, reason: 'RECHECK', round: 1, state: 'PENDING', deadlineAt: iso(50000), nextCheckAt: null },
    request: { supportingPayload: { ...escalation, source: 'execution_policy' } },
    escalatedAt: null, resolvedAt: null, voidedAt: null, escalation: null, resolution: null,
    escalatedByPrincipalId: null, resolvedByPrincipalId: null }
  const handle = 'turn:epoch:a2:g1:s1', messageId = randomUUID(), sessionId = 'main', agentId = 'agt_worker'
  const attempt = { workflowInstanceId, nodeVisitId, generation: 3, workflowStateVersionAtDispatch: 1, attemptId, ownerPrincipalId: randomUUID(),
    dispatchIntentId, escalation, state: 'NEEDS_REVIEW',
    delivered: { agentId, sessionId, reconciliationHandle: handle, messageId, requestId: attemptId } }
  const snapshot = { state: 'settled', recoveryState: 'settled', runtimeEpoch: 'epoch', processGeneration: 1,
    handle, turnExecutionId: handle, messageId, promptRequestId: 'rpc-1', agentId, sessionId,
    callerCorrelation: { requestId: attemptId }, settledAtWallMs: Date.now() - 2000, exitObservedAt: null,
    initialOutcome: null, lateOutcome: null, outcome: 'failed', outcomeEvidence: 'exact_turn_end_failure',
    terminationEvidence: 'exact_terminal_then_idle', settlementResult: 'failed' }
  const receipt = { kind: RETEST_RECEIPT_KIND, version: 1, receiptRef: 'independent:1', verifier, coordinates,
    origin: { commandType: 'SYSTEM_EXECUTION_ESCALATION', systemCommandId: randomUUID(),
      requestCommandId, assistanceCaseId, requestedByPrincipalId: scope.escalationPrincipalId },
    originalExecution: { attemptRef: attemptId, originalOperationRef: dispatchIntentId, termination: 'TERMINATED' },
    blockerCleared: true, effectFact: { kind: 'NO_EFFECT', independent: true, evidenceRef: 'fact:1' },
    checkedAt: iso(-100), expiresAt: iso(30000), businessEffectReplayed: false }
  const live = { grant: structuredClone(approval), receipt, tailIncomplete: false }
  const inputs = { approval, readDelegation: () => live.grant, readReceipt(key) {
    assert.deepEqual(key, { assistanceCaseId, round: 1 })
    return live.receipt
  } }
  const installation = createBoundOwner(inputs)
  const gateway = { execute(req, actor) {
    assert.deepEqual(actor, { agentId: binding.agentId })
    assert.equal(req.operation, 'detail')
    return { ok: true, result: detail }
  } }
  bindOwnerEvidence(installation, { inspectFresh: fn => fn([attempt], live) },
    { getTurnReconciliation: h => h === handle && { state: 'settled', snapshot } }, gateway)
  const [host] = installOrdinaryOwnerFollowup(installation, gateway).consumers
  return { inputs, packet, live, coordinates, attempt, snapshot, detail, host }
}

test('controlled launcher registers exactly one paired and revocable Owner', () => {
  const { inputs, live } = setup()
  const { service } = inputs.approval
  process.env.WORKFLOW_OWNER_FOLLOWUP_ENABLED = 'true'
  process.env.WORKFLOW_SERVICE_CLIENT_ID = service.serviceClientId
  process.env.WORKFLOW_SERVICE_PRINCIPAL_ID = service.servicePrincipalId
  assert.throws(() => registerBoundOwner({ ...inputs, readDelegation: () => true }))
  assert.throws(() => registerBoundOwner({ ...inputs, readReceipt: undefined }))
  registerBoundOwner(inputs)
  const registered = takeOwnerFollowupInstallation()
  assert.equal(registered.channels.length, 1)
  assert.equal(registered.channels[0].binding.enabled, true)
  live.grant.scope.nodeKey = 'other'
  assert.equal(registered.channels[0].binding.enabled, false)
  assert.throws(() => takeOwnerFollowupInstallation())
})

test('positive independent receipt still needs live authority and the original settled attempt at send', async () => {
  for (const revoke of [
    s => { s.detail.ownerFollowup.reason = 'OWNER_CHANGED' },
    s => { s.live.grant = null }, s => { s.snapshot.terminationEvidence = null }]) {
    const s = setup()
    assert.equal(await s.host.ready({ packet: s.packet }), true)
    const result = await s.host.retestGate({ coordinates: s.coordinates }, s.packet.reason)
    assert.equal(result.ok, true, result.code)
    assert.equal(typeof await result.prepareResolve(() => true), 'function')
    revoke(s)
    assert.equal(await result.prepareResolve(() => true), undefined)
  }
})

test('independent attestation, exact original, non-self execution and scope are mandatory', async () => {
  for (const reject of [
    s => { delete s.live.receipt.origin }, s => { s.live.receipt.origin.assistanceCaseId = randomUUID() },
    s => { s.live.receipt.origin.requestCommandId = randomUUID() }, s => { s.detail.requestedByPrincipalId = randomUUID() },
    s => { s.live.receipt.origin.commandType = 'REQUEST_WORKFLOW_ASSISTANCE' },
    s => { s.live.receipt = undefined }, s => { s.live.receipt.effectFact.kind = 'UNKNOWN' },
    s => { s.live.receipt.expiresAt = iso(-50) }, s => { s.live.receipt.coordinates = { ...s.coordinates, round: 2 } },
    s => { s.live.tailIncomplete = true }, s => { s.attempt.delivered.agentId = 'agt_owner' },
    s => { s.attempt.ownerPrincipalId = s.packet.ownerPrincipalId }, s => { s.snapshot.promptRequestId = null },
    s => { s.attempt.workflowStateVersionAtDispatch++ }, s => { s.attempt.attemptId = randomUUID() },
    s => { s.snapshot.messageId = randomUUID() }, s => { s.detail.request.supportingPayload.attemptCount++ },
    s => { s.detail.domainId = randomUUID() }, s => { s.detail.createdAt = iso(-70000) },
    s => { s.detail.definitionKey = 'other' }, s => { s.detail.node.nodeKey = 'publish' },
    s => { s.detail.ownerFollowup.reason = 'DEADLINE' }, s => { s.detail.requestedByPrincipalId = s.packet.ownerPrincipalId },
    s => { s.live.grant.binding.capabilities.pop() }, s => { s.live.grant.verifier.authorizedRole = 'other' },
  ]) {
    const s = setup()
    reject(s)
    assert.equal((await s.host.retestGate({ coordinates: s.coordinates }, s.packet.reason)).ok, false, reject.toString())
  }
})

test('paired Svc routing separates the request command from real execution and binds custody to the current revision', () => {
  const { detail, packet, coordinates, attempt } = setup()
  detail.decisionCohort = 'MANAGED'
  const { domainId, workflowInstanceId, nodeVisitId, assistanceCaseId, requestCommandId } = detail
  const request = { ...coordinates, decisionCohort: 'MANAGED', decisionRevision: 2, decisionRevisionAbsent: false }
  const row = { domainId, workflowInstanceId, nodeVisitId, assistanceCaseId, decisionRevision: 2, classification: 'TECHNICAL',
    custodyState: 'ACCEPTED', custodyResponsiblePrincipalId: packet.ownerPrincipalId, custodyReceiptRef: 'custody:ok',
    disposition: { kind: 'TECHNICAL', assistanceCaseId, requestCommandId, originalOperationRef: requestCommandId,
      sourceAuthorityRef: 'case:' + assistanceCaseId, responsiblePrincipalId: packet.ownerPrincipalId } }
  const reply = { ok: true, result: row }
  assert.equal(sameCustody(reply, detail, request), true)
  assert.equal(projectRouting(reply, detail).result.disposition.originalOperationRef, undefined)
  assert.equal(row.disposition.originalOperationRef, requestCommandId)
  assert.equal(sameCustody(reply, detail, coordinates), false)
  for (const change of [
    r => { r.decisionRevision++ }, r => { r.nodeVisitId = randomUUID() }, r => { r.custodyReceiptRef = null },
    r => { r.custodyState = 'PENDING_HANDOFF' }, r => { r.custodyResponsiblePrincipalId = randomUUID() },
    r => { r.disposition.sourceAuthorityRef = randomUUID() }, r => { r.disposition.originalOperationRef = attempt.dispatchIntentId },
    r => { r.disposition.extra = { originalOperationRef: requestCommandId } }, r => { r.custody = {} },
  ]) {
    const result = structuredClone(row)
    change(result)
    assert.equal(sameCustody({ ok: true, result }, detail, request), false, change.toString())
  }
})

test('version-scoped owner checks the exact node before accepting a packet', async () => {
  const pins = { definitionVersionId: randomUUID(), nodeId: randomUUID() }
  assert.throws(() => setup({ definitionVersionId: pins.definitionVersionId }))
  assert.throws(() => setup({ nodeId: pins.nodeId }))
  const { host, packet, detail } = setup(pins)
  assert.equal(await host.ready({ packet }), undefined)
  detail.node.nodeId = randomUUID()
  assert.equal(await host.ready({ packet }), undefined)
  detail.node.nodeId = pins.nodeId
  assert.equal(await host.ready({ packet }), true)
})
