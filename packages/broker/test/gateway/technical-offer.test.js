import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createBrokerGateway } from '../../src/gateway.js'
import { workflowAssistanceReadManifest, workflowAssistanceActionManifest } from '../../src/capabilities/workflow/assistance.js'
import { workflowDomainAdminManifest } from '../../src/capabilities/workflow/domains.js'
import { prepareTechnicalOffer } from '../../src/capabilities/workflow/technical-offer.js'
import { buildToolDefinition } from '../../src/registry.js'

function fixture() {
  const assistanceCaseId = randomUUID(), domainId = randomUUID(), nodeVisitId = randomUUID()
  const requestCommandId = randomUUID(), ownerPrincipalId = randomUUID()
  const coordinates = { assistanceCaseId, domainId, nodeVisitId, workflowInstanceId: randomUUID() }
  const detail = { ...coordinates, requestCommandId, decisionCohort: 'MANAGED', currentNodeVisitId: nodeVisitId,
    status: 'OWNER_PENDING', requestedByPrincipalId: randomUUID(), workflowStateVersion: 2 }
  const owner = { domainId, ownerPrincipalId, ownerEnabled: true }
  const args = { assistanceCaseId, classification: 'TECHNICAL', disposition: { kind: 'REPAIR' },
    expectedWorkflowStateVersion: 2, expectedDecisionRevision: 0, evidenceRefs: [{ sourceType: 'ci_log', id: 'condition:1' }] }
  const offer = { kind: 'TECHNICAL', responsiblePrincipalId: ownerPrincipalId,
    sourceAuthorityRef: 'case:' + assistanceCaseId, originalOperationRef: requestCommandId }
  const row = { ...coordinates, decisionRevision: 1, classification: args.classification,
    evidenceRefs: args.evidenceRefs, disposition: { reason: 'condition', status: 'open' },
    questionDraft: null, questionDraftDigest: null, custodyState: 'PENDING_HANDOFF',
    custodyResponsiblePrincipalId: null, custodyReceiptRef: null }
  const instance = { visibility: 'full', detail: { current_node_visit_id: detail.nodeVisitId,
    current_visit: { node_visit_id: detail.nodeVisitId, workflow_instance_id: detail.workflowInstanceId,
      assignee_principal_id: detail.requestedByPrincipalId },
    instance: { domain_id: domainId, workflow_instance_id: detail.workflowInstanceId, workflow_state_version: 2,
      domain_enabled: true, is_terminal: false, cancelled: false, archived_at: null } } }
  const read = async ({ operation }) => ({ ok: true,
    result: { detail, get_owner: owner, decision_routing: row, read: instance }[operation] })
  return { args, owner, detail, row, offer, read, instance }
}

test('real gateway derives only the named proposal and stable key using authorized reads', async t => {
  const { args, owner, detail, row, offer } = fixture()
  const root = await mkdtemp(join(tmpdir(), 'offer-'))
  const credentialsFile = join(root, 'fixture')
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(credentialsFile, JSON.stringify({ version: 1, credentials: {
    agt_fixture: { clientId: 'fixture', clientSecret: randomUUID() },
  } }), { mode: 0o600 })
  const base = '/internal/v1/assistance-cases/' + args.assistanceCaseId
  const route = base + '/decision-routing'
  const sent = []
  const api = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    const reply = (code, value) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (req.url === '/oauth/token') return reply(200, { access_token: 'local', token_type: 'Bearer', expires_in: 90 })
    assert.equal(req.headers.authorization, 'Bearer local')
    if (req.method === 'GET') {
      if (req.url === base) return reply(200, detail)
      if (req.url === '/internal/v1/domains/' + owner.domainId + '/owner') return reply(200, owner)
      assert.equal(req.url, route)
      if (sent.length === 0) return reply(404, { error: { code: 'decision_routing_not_found' } })
      return reply(200, { ...row, disposition: offer })
    }
    assert.equal(req.method, 'PUT')
    assert.equal(req.url, route)
    sent.push({ body: JSON.parse(data), key: req.headers['idempotency-key'] })
    if (sent.length === 1) return res.destroy()
    reply(200, { ...row, disposition: offer })
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  t.after(() => { api.closeAllConnections(); api.close() })
  const origin = 'http://127.0.0.1:' + api.address().port
  const gateway = createBrokerGateway({
    credentialsFile, authServiceOrigin: origin,
    manifests: [workflowAssistanceActionManifest, workflowAssistanceReadManifest, workflowDomainAdminManifest],
    targets: [{ targetId: 'svc-workflow', allowedOrigin: origin, audience: 'svc-workflow' }],
  })
  const publish = input => gateway.execute({ capabilityId: 'workflow_assistance_action',
    operation: 'decision_routing', args: input }, { agentId: 'agt_fixture' })
  assert.equal((await publish({ ...args, principalId: randomUUID() })).ok, false)
  assert.equal((await publish({ ...args, disposition: row.disposition })).ok, false)
  assert.equal(sent.length, 0)
  assert.equal((await publish(args)).ok, false)
  assert.equal(sent.length, 1)
  assert.equal((await publish({ ...args, evidenceRefs: [{ sourceType: 'ci_log', id: 'other' }] })).ok, false)
  assert.equal(sent.length, 1)
  assert.equal((await publish(args)).ok, true)
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[0], sent[1])
  assert.match(sent[0].key, /^[a-f0-9]{64}$/)
  assert.deepEqual(sent[0].body.disposition, offer)
  assert.deepEqual(args.disposition, { kind: 'REPAIR' })
})

test('initial intake and overdue governance repair only unaddressed observations', async () => {
  for (const key of ['status', 'type']) {
    const { owner, detail, args, row, read, offer } = fixture()
    args.expectedDecisionRevision = 1
    row.disposition = { reason: 'condition', [key]: 'technical' }
    if (key === 'type') {
      detail.ownerFollowup = { reason: 'DEADLINE', state: 'GOV_REQUIRED', ownerPrincipalId: owner.ownerPrincipalId }
      detail.ownerFollowupGap = { kind: 'NO_DISPOSITION', nextAction: 'REVIEW_OR_BIND' }
    }
    assert.deepEqual((await prepareTechnicalOffer(args, read)).args.disposition, offer)
    for (const overrides of [
      { disposition: offer }, { decisionRevision: 3 }, { disposition: { arbitrary: true } },
      { custodyState: 'ACCEPTED' }, { custodyReceiptRef: 'receipt:1' }, { domainId: randomUUID() },
      { custodyResponsiblePrincipalId: randomUUID() }, { classification: 'EFFECT_UNKNOWN' },
    ]) {
      const current = async call => call.operation === 'decision_routing' ? { ok: true, result: { ...row, ...overrides } } : read(call)
      assert.equal((await prepareTechnicalOffer(args, current)).ok, false)
    }
  }
})

test('unknown effects, dedicated governance, closed visits and revoked owners stay on their own paths', async () => {
  for (const overrides of [
    { ownerFollowupGap: { kind: 'DELIVERY_UNKNOWN', nextAction: 'RECONCILE' } },
    { ownerFollowupGap: { kind: 'AUTHORITY_MISSING' } }, { ownerFollowupGap: { kind: 'SOURCE_UNVERIFIED' } },
    { ownerObligation: {} }, { governanceBinding: {} }, { governanceTerminalProof: {} },
    { ownerFollowup: { ownerPrincipalId: randomUUID() } }, { currentNodeVisitId: randomUUID() },
    { decisionCohort: 'LEGACY' }, { decisionCohort: 'UNKNOWN' }, { workflowStateVersion: 3 },
    { status: 'RESOLVED' }, { requestCommandId: null }, { assistanceCaseId: randomUUID() },
  ]) {
    const { args, detail, read } = fixture()
    args.expectedDecisionRevision = 1
    Object.assign(detail, overrides)
    assert.equal((await prepareTechnicalOffer(args, read)).ok, false)
  }
  const { owner, args, read } = fixture()
  args.expectedDecisionRevision = 1
  owner.ownerEnabled = false
  assert.equal((await prepareTechnicalOffer(args, read)).ok, false)
})

test('native coordinates are never silently repaired or used to impersonate a third party', async () => {
  const { args, offer, read, detail } = fixture()
  args.expectedDecisionRevision = 1
  for (const disposition of [offer, { ...offer, responsiblePrincipalId: detail.requestedByPrincipalId }]) {
    assert.deepEqual((await prepareTechnicalOffer({ ...args, disposition }, read)).args.disposition, disposition)
  }
  for (const override of [
    { originalOperationRef: randomUUID() }, { sourceAuthorityRef: 'case:' + randomUUID() },
    { responsiblePrincipalId: randomUUID() }, { principalId: randomUUID() }, { kind: 'EFFECT_UNKNOWN' },
    { receiptRef: 'not-a-receipt' }, { releaseConditionRef: 'not-a-condition' },
  ]) {
    assert.equal((await prepareTechnicalOffer({ ...args, disposition: { ...offer, ...override } }, read)).ok, false)
  }
  assert.equal((await prepareTechnicalOffer({ ...args, evidenceRefs: [] }, read)).ok, false)
})

test('a technical self-offer describes the exact evidence fields and rejects misplaced ones', async () => {
  const { definition } = buildToolDefinition({ manifest: workflowAssistanceActionManifest, handlers: {} })
  assert.match(definition.parameters.evidenceRefs.description, /sourceType.*\bid\b/)
  assert.match(definition.parameters.disposition.description, /exactly \{kind:"REPAIR"\}/)
  const { args, read } = fixture()
  const ref = { kind: 'case', assistanceCaseId: args.assistanceCaseId }
  const invalid = await prepareTechnicalOffer({ ...args, evidenceRefs: [ref] }, read)
  assert.equal(invalid.ok, false)
  assert.match(invalid.error.detail, /sourceType.*\bid\b/)
  for (const extra of [{ reason: 'observed' }, { evidenceRefs: args.evidenceRefs }]) {
    assert.equal((await prepareTechnicalOffer({ ...args, disposition: { kind: 'REPAIR', ...extra } }, read)).ok, false)
  }
})

test('the escalation sender has no implied assignment on the original visit', async () => {
  const { detail, args, read, offer, instance } = fixture()
  args.expectedDecisionRevision = 1
  const actor = instance.detail.current_visit.assignee_principal_id
  const propose = responsiblePrincipalId => prepareTechnicalOffer({
    ...args, disposition: { ...offer, responsiblePrincipalId },
  }, read)
  detail.requestedByPrincipalId = randomUUID()
  assert.equal((await propose(detail.requestedByPrincipalId)).ok, false)
  assert.equal((await propose(actor)).ok, true)
  for (const [key, value] of [['node_visit_id', randomUUID()], ['workflow_instance_id', randomUUID()],
    ['assignee_principal_id', null]]) {
    const visit = instance.detail.current_visit
    const prior = visit[key]
    visit[key] = value
    assert.equal((await propose(actor)).ok, false)
    visit[key] = prior
  }
  instance.visibility = 'summary'
  assert.equal((await propose(actor)).ok, false)
})

test('explicit current Owner renewal never signs or redirects a pending named offer', async () => {
  const { args, read, row, offer, detail } = fixture()
  args.expectedDecisionRevision = 1
  row.disposition = { ...offer, responsiblePrincipalId: randomUUID() }
  assert.equal((await prepareTechnicalOffer(args, read)).ok, false)
  const propose = disposition => prepareTechnicalOffer({ ...args, disposition }, read)
  assert.deepEqual((await propose(offer)).args.disposition, offer)
  assert.equal((await propose({ ...offer, responsiblePrincipalId: detail.requestedByPrincipalId })).ok, false)
  row.disposition.originalOperationRef = randomUUID()
  assert.equal((await propose(offer)).ok, false)
  row.disposition = offer
  assert.equal((await propose(offer)).ok, true)
  row.custodyState = 'ACCEPTED'
  assert.equal((await propose(offer)).ok, false)
})

test('failed reads preserve authorization and availability without exposing upstream data', async () => {
  const { args, read } = fixture()
  args.expectedDecisionRevision = 1
  for (const [operation, code, status] of [
    ['detail', 'authorization_denied', 403], ['get_owner', 'not_domain_owner', 403],
    ['decision_routing', 'unavailable', 503], ['decision_routing', 'decision_revision_conflict', 409],
  ]) {
    const invoke = call => call.operation === operation
      ? { ok: false, error: { code, status, detail: 'not-public', requestId: 'not-public' } } : read(call)
    assert.deepEqual(await prepareTechnicalOffer(args, invoke), { ok: false, error: { code, status } })
  }
  assert.deepEqual(await prepareTechnicalOffer(args, () => { throw new Error('not-public') }),
    { ok: false, error: { code: 'transport_failure' } })
})
