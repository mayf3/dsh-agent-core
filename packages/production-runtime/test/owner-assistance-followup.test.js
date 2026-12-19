import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import {
  ownerFollowupRequestDigest,
  ownerFollowupRequestId,
  validateOwnerFollowupPacket,
} from '../src/workflow/owner-assistance-followup-contract.js'
import {
  OWNER_ASSISTANCE_FOLLOWUP_PATH,
  OWNER_ASSISTANCE_WAKE_PATH,
  authorizeOwnerFollowupPrincipal,
  buildOwnerAssistanceFollowupMessage,
  buildOwnerAssistanceInitialWakeMessage,
  classifyOwnerAssistanceWakeReuse,
  deliverOwnerAssistanceFollowup,
  handleOwnerAssistanceFollowupRequest,
  ownerAssistanceInitialWakeRequestId,
  resolveOwnerFollowupTrustedConfig,
  wakeDomainOwnerAssistanceInitial,
} from '../src/workflow/owner-assistance-followup.js'
import { wakeDomainOwnerAssistanceReview } from '../src/workflow/owner-assistance-review-wake.js'

const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111'
const VISIT_ID = '22222222-2222-4222-8222-222222222222'
const CASE_ID = '33333333-3333-4333-8333-333333333333'
const OWNER_PRINCIPAL = '44444444-4444-4444-8444-444444444444'
const SVC_PRINCIPAL = '55555555-5555-4555-8555-555555555555'
const POLLER = 'agt_workflow-poller'
const OWNER_AGENT = 'agt_domain-owner'
const SVC_TOKEN = 'svc-workflow-access-token'
const SERVICE_CLIENT_ID = 'svc-workflow'

const CONFIG = Object.freeze({
  servicePrincipalId: SVC_PRINCIPAL,
  servicePrincipalType: 'service',
  serviceClientId: SERVICE_CLIENT_ID,
  restrictedOwnerChannel: true,
})

const PACKET = Object.freeze({
  phase: 'OWNER_FOLLOWUP',
  workflowInstanceId: WORKFLOW_ID,
  nodeVisitId: VISIT_ID,
  assistanceCaseId: CASE_ID,
  ownerPrincipalId: OWNER_PRINCIPAL,
  round: 1,
  reason: 'RECHECK',
})

const EXPECTED_KEY = `wfassist-followup-${CASE_ID}-${OWNER_PRINCIPAL}-1`

function makeRequest({ method = 'POST', body, authorization } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(chunks)
  req.method = method
  req.headers = {}
  if (authorization !== undefined) req.headers.authorization = authorization
  return req
}

function urlFor(path = OWNER_ASSISTANCE_FOLLOWUP_PATH, search = '') {
  return new URL(`${path}${search}`, 'http://127.0.0.1')
}

function svcPrincipal(overrides = {}) {
  return {
    principalId: SVC_PRINCIPAL,
    principalType: 'service',
    clientId: SERVICE_CLIENT_ID,
    scopes: new Set(['workflow.execute']),
    ...overrides,
  }
}

function verifierReturning(principal, calls = []) {
  return {
    verify: async (token) => {
      calls.push(token)
      if (principal === undefined) throw new Error('token rejected')
      return principal
    },
  }
}

function createDurableAccept() {
  const records = new Map()
  const calls = []
  return {
    calls,
    records,
    accept: async (args) => {
      calls.push(args)
      const existing = records.get(args.requestId)
      if (existing !== undefined && existing !== args.requestDigest) {
        return { ok: false, conflict: true, code: 'owner_followup_conflict' }
      }
      const reused = existing !== undefined
      if (!reused) records.set(args.requestId, args.requestDigest)
      return { ok: true, accepted: true, ...(reused ? { reused: true } : {}) }
    },
  }
}

async function invoke({
  packet = PACKET,
  config = CONFIG,
  principal = svcPrincipal(),
  accept = createDurableAccept().accept,
  authorization = `Bearer ${SVC_TOKEN}`,
  method = 'POST',
  path = OWNER_ASSISTANCE_FOLLOWUP_PATH,
  search = '',
  rawBody,
} = {}) {
  const verifyCalls = []
  const verifier = verifierReturning(principal, verifyCalls)
  const response = await handleOwnerAssistanceFollowupRequest({
    req: makeRequest({ method, body: rawBody !== undefined ? rawBody : packet, authorization }),
    url: urlFor(path, search),
    verifier,
    config,
    accept,
  })
  return { ...response, verifyCalls }
}

test('CTR-OF-004: closed follow-up packet validation, canonical key and digest', () => {
  const valid = validateOwnerFollowupPacket({ ...PACKET })
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.packet, PACKET)
  assert.equal(ownerFollowupRequestId(valid.packet), EXPECTED_KEY)

  const uppercase = validateOwnerFollowupPacket({
    ...PACKET,
    workflowInstanceId: WORKFLOW_ID.toUpperCase(),
    nodeVisitId: VISIT_ID.toUpperCase(),
    assistanceCaseId: CASE_ID.toUpperCase(),
    ownerPrincipalId: OWNER_PRINCIPAL.toUpperCase(),
  })
  assert.equal(uppercase.ok, true)
  assert.deepEqual(uppercase.packet, PACKET)
  assert.equal(ownerFollowupRequestId(uppercase.packet), EXPECTED_KEY)
  assert.equal(
    ownerFollowupRequestDigest(uppercase.packet),
    ownerFollowupRequestDigest(valid.packet),
  )

  const invalidBodies = [
    null,
    [],
    {},
    { ...PACKET, extra: true },
    (() => { const { nodeVisitId, ...missing } = PACKET; return missing })(),
    { ...PACKET, phase: 'GOVERNANCE_CHILD_REVIEW' },
    { ...PACKET, workflowInstanceId: 'not-a-uuid' },
    { ...PACKET, ownerPrincipalId: '44444444-4444-4444-8444' },
    { ...PACKET, round: 0 },
    { ...PACKET, round: 4 },
    { ...PACKET, round: 1.5 },
    { ...PACKET, round: '1' },
    { ...PACKET, reason: 'OTHER' },
    { ...PACKET, reason: 'deadline' },
  ]
  for (const body of invalidBodies) {
    const result = validateOwnerFollowupPacket(body)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'invalid_arguments')
  }

  const changedPayload = validateOwnerFollowupPacket({ ...PACKET, reason: 'OWNER_CHANGED' })
  assert.equal(changedPayload.ok, true)
  assert.equal(ownerFollowupRequestId(changedPayload.packet), EXPECTED_KEY)
  assert.notEqual(
    ownerFollowupRequestDigest(changedPayload.packet),
    ownerFollowupRequestDigest(valid.packet),
  )

  assert.notEqual(
    ownerFollowupRequestId({ ...PACKET, ownerPrincipalId: '66666666-6666-4666-8666-666666666666' }),
    EXPECTED_KEY,
  )
  assert.notEqual(
    ownerFollowupRequestId({ ...PACKET, round: 2 }),
    EXPECTED_KEY,
  )
})

test('CTR-OF-004: restricted endpoint accepts only the verified paired Svc principal and durably accepted packet', async () => {
  const durable = createDurableAccept()
  const first = await invoke({ accept: durable.accept })
  assert.equal(first.status, 200)
  assert.deepEqual(first.body, { ok: true, requestId: EXPECTED_KEY })
  assert.deepEqual(first.verifyCalls, [SVC_TOKEN])
  assert.equal(durable.calls.length, 1)
  assert.deepEqual(durable.calls[0].packet, PACKET)
  assert.equal(durable.calls[0].requestId, EXPECTED_KEY)
  assert.equal(durable.calls[0].requestDigest, ownerFollowupRequestDigest(PACKET))
  assert.deepEqual(durable.calls[0].service, {
    principalId: SVC_PRINCIPAL,
    principalType: 'service',
    clientId: SERVICE_CLIENT_ID,
  })

  const duplicate = await invoke({ accept: durable.accept })
  assert.equal(duplicate.status, 200)
  assert.deepEqual(duplicate.body, { ok: true, requestId: EXPECTED_KEY })
  assert.equal(durable.calls.length, 2)

  const uppercase = await invoke({
    accept: durable.accept,
    packet: {
      ...PACKET,
      workflowInstanceId: WORKFLOW_ID.toUpperCase(),
      assistanceCaseId: CASE_ID.toUpperCase(),
    },
  })
  assert.equal(uppercase.status, 200)
  assert.deepEqual(uppercase.body, { ok: true, requestId: EXPECTED_KEY })
  assert.deepEqual(durable.calls[2].packet, PACKET)

  const conflictingBody = await invoke({
    accept: durable.accept,
    packet: { ...PACKET, workflowInstanceId: '77777777-7777-4777-8777-777777777777' },
  })
  assert.equal(conflictingBody.status, 409)
  assert.equal(conflictingBody.body.error.code, 'owner_followup_conflict')
  assert.equal(conflictingBody.body.ok, undefined)
  assert.equal(durable.records.size, 1)
})

test('CTR-OF-004: endpoint is fail-closed on missing configuration, verifier, acceptance and old path fallback', async () => {
  let verifyCount = 0
  const verifier = { verify: async () => { verifyCount += 1; return svcPrincipal() } }
  const acceptCalls = []
  const accept = async () => { acceptCalls.push(1); return { ok: true, accepted: true } }

  const badConfigs = [
    undefined,
    null,
    {},
    { ...CONFIG, servicePrincipalId: 'not-a-uuid' },
    { ...CONFIG, servicePrincipalType: 'agent' },
    { ...CONFIG, serviceClientId: '' },
    { ...CONFIG, restrictedOwnerChannel: false },
    { ...CONFIG, restrictedOwnerChannel: { enabled: false } },
  ]
  for (const config of badConfigs) {
    const response = await handleOwnerAssistanceFollowupRequest({
      req: makeRequest({ body: PACKET, authorization: `Bearer ${SVC_TOKEN}` }),
      url: urlFor(),
      verifier,
      config,
      accept,
    })
    assert.equal(response.status, 503)
    assert.equal(response.body.error.code, 'not_ready')
  }
  assert.equal(verifyCount, 0)
  assert.equal(acceptCalls.length, 0)

  const noVerifier = await handleOwnerAssistanceFollowupRequest({
    req: makeRequest({ body: PACKET, authorization: `Bearer ${SVC_TOKEN}` }),
    url: urlFor(),
    verifier: null,
    config: CONFIG,
    accept,
  })
  assert.equal(noVerifier.status, 503)

  const noAccept = await handleOwnerAssistanceFollowupRequest({
    req: makeRequest({ body: PACKET, authorization: `Bearer ${SVC_TOKEN}` }),
    url: urlFor(),
    verifier,
    config: CONFIG,
    accept: null,
  })
  assert.equal(noAccept.status, 503)
  assert.equal(verifyCount, 0)

  const legacyPath = await invoke({
    path: OWNER_ASSISTANCE_WAKE_PATH,
    packet: PACKET,
  })
  assert.equal(legacyPath.status, 404)
  assert.equal(legacyPath.body.error.code, 'not_found')
  assert.equal(legacyPath.verifyCalls.length, 0)

  const wrongMethod = await invoke({ method: 'GET', rawBody: undefined })
  assert.equal(wrongMethod.status, 404)
  assert.equal(wrongMethod.body.error.code, 'not_found')

  const withQuery = await invoke({ search: '?round=1' })
  assert.equal(withQuery.status, 400)
  assert.equal(withQuery.body.error.code, 'invalid_arguments')
})

test('CTR-OF-004: identity errors map to 401/403 before any packet acceptance', async () => {
  const acceptCalls = []
  const accept = async (...args) => { acceptCalls.push(args); return { ok: true, accepted: true } }

  const noHeader = await invoke({ authorization: '', accept })
  assert.equal(noHeader.status, 401)
  assert.equal(noHeader.body.error.code, 'unauthenticated')

  const verifierRejects = await invoke({ principal: null, accept })
  assert.equal(verifierRejects.status, 401)
  assert.equal(verifierRejects.body.error.code, 'unauthenticated')
  assert.deepEqual(verifierRejects.verifyCalls, [SVC_TOKEN])

  const noScope = await invoke({
    principal: svcPrincipal({ scopes: new Set(['workflow.read']) }),
    accept,
  })
  assert.equal(noScope.status, 403)
  assert.equal(noScope.body.error.code, 'forbidden')

  const wrongPrincipal = await invoke({
    principal: svcPrincipal({ principalId: '88888888-8888-4888-8888-888888888888' }),
    accept,
  })
  assert.equal(wrongPrincipal.status, 403)

  const wrongType = await invoke({
    principal: svcPrincipal({ principalType: 'agent' }),
    accept,
  })
  assert.equal(wrongType.status, 403)

  const wrongClient = await invoke({
    principal: svcPrincipal({ clientId: 'another-client' }),
    accept,
  })
  assert.equal(wrongClient.status, 403)

  const humanPrincipal = await invoke({
    principal: svcPrincipal({ principalType: 'human' }),
    accept,
  })
  assert.equal(humanPrincipal.status, 403)
  assert.equal(acceptCalls.length, 0)
})

test('CTR-OF-004: malformed or non-closed packets are rejected as 400 without acceptance', async () => {
  const acceptCalls = []
  const accept = async (...args) => { acceptCalls.push(args); return { ok: true, accepted: true } }

  const badPackets = [
    { ...PACKET, extra: 'no' },
    (() => { const { reason, ...missing } = PACKET; return missing })(),
    { ...PACKET, phase: 'GOVERNANCE_CHILD_REVIEW' },
    { ...PACKET, assistanceCaseId: 'not-a-uuid' },
    { ...PACKET, round: 0 },
    { ...PACKET, round: 4 },
    { ...PACKET, round: 2.5 },
    { ...PACKET, reason: 'UNKNOWN' },
    '[]',
    '',
    'not-json',
  ]
  for (const packet of badPackets) {
    const response = await invoke({ packet, accept })
    assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(packet)}`)
    assert.equal(response.body.error.code, 'invalid_arguments')
  }
  assert.equal(acceptCalls.length, 0)
})

test('CTR-OF-004: empty/partial acceptance receipts and acceptance failures never return 200', async () => {
  const emptyReceipt = await invoke({ accept: async () => ({ ok: true }) })
  assert.equal(emptyReceipt.status, 503)
  assert.equal(emptyReceipt.body.error.code, 'unavailable')

  const emptyObject = await invoke({ accept: async () => ({}) })
  assert.equal(emptyObject.status, 503)

  const inconsistentKey = await invoke({
    accept: async () => ({ ok: true, accepted: true, requestId: 'wfassist-followup-wrong' }),
  })
  assert.equal(inconsistentKey.status, 503)

  const inconsistentDigest = await invoke({
    accept: async () => ({ ok: true, accepted: true, requestDigest: 'a'.repeat(64) }),
  })
  assert.equal(inconsistentDigest.status, 503)

  const storageFailure = await invoke({
    accept: async () => ({ ok: false, code: 'storage_error' }),
  })
  assert.equal(storageFailure.status, 503)
  assert.equal(storageFailure.body.error.code, 'storage_error')

  const thrownFailure = await invoke({
    accept: async () => { throw Object.assign(new Error('disk unavailable'), { code: 'storage_error' }) },
  })
  assert.equal(thrownFailure.status, 503)
  assert.equal(thrownFailure.body.error.code, 'storage_error')

  const conflict = await invoke({
    accept: async () => ({ ok: false, conflict: true }),
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'owner_followup_conflict')
})

test('CTR-OF-004: trusted config and principal match are exact and closed', () => {
  assert.equal(resolveOwnerFollowupTrustedConfig(CONFIG).ok, true)
  assert.equal(resolveOwnerFollowupTrustedConfig({
    ...CONFIG,
    servicePrincipalId: SVC_PRINCIPAL.toUpperCase(),
  }).config.servicePrincipalId, SVC_PRINCIPAL)
  assert.equal(resolveOwnerFollowupTrustedConfig({ ...CONFIG, restrictedOwnerChannel: { enabled: true } }).ok, true)
  assert.equal(resolveOwnerFollowupTrustedConfig({ ...CONFIG, restrictedOwnerChannel: {} }).ok, false)

  const trusted = resolveOwnerFollowupTrustedConfig(CONFIG).config
  assert.equal(authorizeOwnerFollowupPrincipal(svcPrincipal(), trusted).ok, true)
  // Production verifiers return a Set; array-shaped scopes use the same
  // normalization and still require workflow.execute.
  assert.equal(authorizeOwnerFollowupPrincipal(svcPrincipal({ scopes: ['workflow.execute'] }), trusted).ok, true)
  assert.equal(authorizeOwnerFollowupPrincipal({ ...svcPrincipal(), scopes: null }, trusted).status, 403)
  assert.equal(authorizeOwnerFollowupPrincipal(null, trusted).status, 403)
})

test('CTR-OF-004: initial wake guidance reads case/cohort, handles managed vs legacy, and drops transfer-to-human instruction', () => {
  const message = buildOwnerAssistanceInitialWakeMessage({
    workflowInstanceId: WORKFLOW_ID,
    nodeVisitId: VISIT_ID,
    assistanceCaseId: CASE_ID,
    reason: 'ATTEMPTS_EXHAUSTED',
  })
  assert.match(message, /^\[WORKFLOW_OWNER_ASSISTANCE\]/)
  assert.match(message, new RegExp(CASE_ID))
  assert.match(message, /ATTEMPTS_EXHAUSTED/)
  assert.match(message, /decisionCohort/)
  assert.match(message, /workflow_assistance_read detail/)
  assert.match(message, /owner_inbox/)
  assert.match(message, /MANAGED case/)
  assert.match(message, /decision_routing/)
  assert.match(message, /custody/)
  assert.match(message, /LEGACY case/)
  assert.match(message, /original permissions and path/)
  assert.match(message, /governance binding/)
  assert.match(message, /actual troubleshooting result/)
  assert.match(message, /create_and_bind_governance_child/)
  assert.match(message, /Unresolved ambiguity stops before mutation/)
  assert.match(message, /UNKNOWN with no replacement or new-key call/)
  assert.match(message, /workflow_assistance_action resolve/)
  assert.doesNotMatch(message, /escalate_to_human/)
  assert.doesNotMatch(message, /transfer to (a )?human/i)
})

test('CTR-OF-004: initial wake keeps wfassist-<case> inter_agent main delivery and governance review key is unchanged', async () => {
  const deliveries = []
  const router = {
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    deliver: async (req, control) => {
      deliveries.push({ req, control })
      return { sessionId: 'main' }
    },
  }
  const principalAccess = {
    handlers: {
      agent_resolve_principal: {
        resolve: async () => ({ ok: true, result: { agentId: OWNER_AGENT } }),
      },
    },
  }
  const result = await wakeDomainOwnerAssistanceInitial({
    router,
    principalAccess,
    pollerAgentId: POLLER,
    workflowInstanceId: WORKFLOW_ID,
    nodeVisitId: VISIT_ID,
    assistanceCaseId: CASE_ID,
    ownerPrincipalId: OWNER_PRINCIPAL,
    reason: 'ATTEMPTS_EXHAUSTED',
  })
  assert.equal(result.ok, true)
  assert.equal(result.ownerAgentId, OWNER_AGENT)
  assert.equal(result.requestId, `wfassist-${CASE_ID}`)
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].req.requestId, `wfassist-${CASE_ID}`)
  assert.equal(deliveries[0].req.agentId, OWNER_AGENT)
  assert.equal(deliveries[0].req.sessionMode, 'main')
  assert.deepEqual(deliveries[0].control.messageOrigin, {
    kind: 'inter_agent',
    sourceAgentId: POLLER,
    correlation: `workflow-assistance:${CASE_ID}`,
  })
  assert.doesNotMatch(deliveries[0].req.message, /escalate_to_human/)

  // GOVERNANCE_CHILD_REVIEW remains on its own deliverables and review key.
  const reviewDeliveries = []
  const reviewRouter = {
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    deliver: async (req) => { reviewDeliveries.push(req); return { sessionId: 'main' } },
  }
  const review = await wakeDomainOwnerAssistanceReview({
    router: reviewRouter,
    principalAccess,
    pollerAgentId: POLLER,
    phase: 'GOVERNANCE_CHILD_REVIEW',
    workflowInstanceId: WORKFLOW_ID,
    nodeVisitId: VISIT_ID,
    assistanceCaseId: CASE_ID,
    ownerPrincipalId: OWNER_PRINCIPAL,
    ownerBindingId: '99999999-9999-4999-8999-999999999999',
    reviewWakeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    bindingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    governanceChildInstanceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    childNodeVisitId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    childDefinitionVersionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    childTerminalEventId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    acceptanceTransitionId: '12345678-1234-4234-8234-123456789012',
    acceptanceContractDigest: 'a'.repeat(64),
  })
  assert.equal(review.ok, true)
  assert.equal(review.requestId,
    `wfassist-review-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb-ffffffff-ffff-4fff-8fff-ffffffffffff-${OWNER_PRINCIPAL}-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`)
  assert.match(reviewDeliveries[0].message, /^\[WORKFLOW_GOVERNANCE_CHILD_REVIEW\]/)
  assert.notEqual(review.requestId, `wfassist-${CASE_ID}`)
})

test('CTR-OF-004: wake reuse requires verified pending/settled record matching key, current Agent and main session', () => {
  const requestId = `wfassist-${CASE_ID}`
  const matchingRecord = {
    state: 'pending',
    handle: 'turn:1:a0:g1:s1',
    snapshot: {
      handle: 'turn:1:a0:g1:s1',
      agentId: OWNER_AGENT,
      sessionId: 'main',
      callerCorrelation: { requestId },
    },
  }
  assert.deepEqual(
    classifyOwnerAssistanceWakeReuse({ record: matchingRecord, requestId, ownerAgentId: OWNER_AGENT }),
    { action: 'reuse' },
  )
  assert.deepEqual(
    classifyOwnerAssistanceWakeReuse({
      record: { ...matchingRecord, state: 'settled' },
      requestId,
      ownerAgentId: OWNER_AGENT,
    }),
    { action: 'reuse' },
  )
  assert.deepEqual(
    classifyOwnerAssistanceWakeReuse({
      record: { state: 'never_existed' },
      requestId,
      ownerAgentId: OWNER_AGENT,
    }),
    { action: 'deliver' },
  )
  assert.deepEqual(
    classifyOwnerAssistanceWakeReuse({ record: undefined, requestId, ownerAgentId: OWNER_AGENT }),
    { action: 'deliver' },
  )

  const rejected = [
    [null, 'owner_wake_record_unverifiable'],
    [{ state: 'pending' }, 'owner_wake_record_unverifiable'],
    [{ ...matchingRecord, state: 'evicted' }, 'owner_wake_outcome_unknown'],
    [{ ...matchingRecord, state: 'restart_lost' }, 'owner_wake_outcome_unknown'],
    [{ ...matchingRecord, snapshot: { ...matchingRecord.snapshot, agentId: 'agt_other' } }, 'owner_wake_target_mismatch'],
    [{ ...matchingRecord, snapshot: { ...matchingRecord.snapshot, sessionId: 'other' } }, 'owner_wake_session_mismatch'],
    [{ ...matchingRecord, snapshot: { ...matchingRecord.snapshot, callerCorrelation: { requestId: 'wfassist-other' } } }, 'owner_wake_key_mismatch'],
    [{ ...matchingRecord, snapshot: { ...matchingRecord.snapshot, handle: 'turn:1:a0:g1:s2' } }, 'owner_wake_record_unverifiable'],
  ]
  for (const [record, code] of rejected) {
    const outcome = classifyOwnerAssistanceWakeReuse({ record, requestId, ownerAgentId: OWNER_AGENT })
    assert.equal(outcome.action, 'reject')
    assert.equal(outcome.code, code)
  }
})

test('CTR-OF-004: wrong-person or unverifiable wake records reject false confirmation and never replay/rename', async () => {
  const requestId = `wfassist-${CASE_ID}`
  const principalAccess = {
    handlers: {
      agent_resolve_principal: {
        resolve: async () => ({ ok: true, result: { agentId: OWNER_AGENT } }),
      },
    },
  }
  const baseArgs = {
    principalAccess,
    pollerAgentId: POLLER,
    workflowInstanceId: WORKFLOW_ID,
    nodeVisitId: VISIT_ID,
    assistanceCaseId: CASE_ID,
    ownerPrincipalId: OWNER_PRINCIPAL,
  }

  const wrongAgentRecord = {
    state: 'pending',
    handle: 'h1',
    snapshot: { handle: 'h1', agentId: 'agt_someone-else', sessionId: 'main', callerCorrelation: { requestId } },
  }
  let deliveries = 0
  const wrongAgentRouter = {
    resolveCallerCorrelation: () => wrongAgentRecord,
    deliver: async () => { deliveries += 1 },
  }
  const wrong = await wakeDomainOwnerAssistanceInitial({ ...baseArgs, router: wrongAgentRouter })
  assert.equal(wrong.ok, false)
  assert.equal(wrong.code, 'owner_wake_target_mismatch')
  assert.equal(deliveries, 0)

  const unverifiableRouter = {
    resolveCallerCorrelation: () => ({ state: 'settled' }),
    deliver: async () => { deliveries += 1 },
  }
  const unverifiable = await wakeDomainOwnerAssistanceInitial({ ...baseArgs, router: unverifiableRouter })
  assert.equal(unverifiable.ok, false)
  assert.equal(unverifiable.code, 'owner_wake_record_unverifiable')
  assert.equal(deliveries, 0)

  const noReadbackRouter = {
    deliver: async () => { deliveries += 1 },
  }
  const noReadback = await wakeDomainOwnerAssistanceInitial({ ...baseArgs, router: noReadbackRouter })
  assert.equal(noReadback.ok, false)
  assert.equal(noReadback.code, 'owner_wake_reconciliation_unavailable')
  assert.equal(deliveries, 0)

  const resolutionFailure = await wakeDomainOwnerAssistanceInitial({
    ...baseArgs,
    router: wrongAgentRouter,
    principalAccess: {
      handlers: {
        agent_resolve_principal: {
          resolve: async () => ({ ok: false, error: { code: 'principal_disabled' } }),
        },
      },
    },
  })
  assert.deepEqual(resolutionFailure, { ok: false, code: 'principal_disabled', detail: undefined })
})

test('CTR-OF-004: delivery anomaly reuses only a verified matching pending/settled record', async () => {
  const requestId = `wfassist-${CASE_ID}`
  const principalAccess = {
    handlers: {
      agent_resolve_principal: {
        resolve: async () => ({ ok: true, result: { agentId: OWNER_AGENT } }),
      },
    },
  }
  const baseArgs = {
    principalAccess,
    pollerAgentId: POLLER,
    workflowInstanceId: WORKFLOW_ID,
    nodeVisitId: VISIT_ID,
    assistanceCaseId: CASE_ID,
    ownerPrincipalId: OWNER_PRINCIPAL,
  }

  const matchingRecord = {
    state: 'pending',
    handle: 'h1',
    snapshot: { handle: 'h1', agentId: OWNER_AGENT, sessionId: 'main', callerCorrelation: { requestId } },
  }
  let reads = 0
  const matchingRouter = {
    resolveCallerCorrelation: () => (++reads === 1 ? { state: 'never_existed' } : matchingRecord),
    deliver: async () => { throw Object.assign(new Error('lost receipt'), { status: 'outcome_unknown' }) },
  }
  const reused = await wakeDomainOwnerAssistanceInitial({ ...baseArgs, router: matchingRouter })
  assert.deepEqual(reused, { ok: true, ownerAgentId: OWNER_AGENT, requestId, reused: true })
  assert.equal(reads, 2)

  let wrongReads = 0
  const wrongAgentRouter = {
    resolveCallerCorrelation: () => (++wrongReads === 1
      ? { state: 'never_existed' }
      : {
          state: 'settled',
          handle: 'h2',
          snapshot: { handle: 'h2', agentId: 'agt_other', sessionId: 'main', callerCorrelation: { requestId } },
        }),
    deliver: async () => { throw Object.assign(new Error('lost receipt'), { status: 'outcome_unknown' }) },
  }
  const wrong = await wakeDomainOwnerAssistanceInitial({ ...baseArgs, router: wrongAgentRouter })
  assert.equal(wrong.ok, false)
  assert.equal(wrong.code, 'owner_wake_target_mismatch')

  let unknownReads = 0
  const unknownRouter = {
    resolveCallerCorrelation: () => (++unknownReads === 1 ? { state: 'never_existed' } : { state: 'never_existed' }),
    deliver: async () => { throw Object.assign(new Error('lost receipt'), { status: 'outcome_unknown' }) },
  }
  const failed = await wakeDomainOwnerAssistanceInitial({ ...baseArgs, router: unknownRouter })
  assert.deepEqual(failed, { ok: false, code: 'outcome_unknown', detail: 'lost receipt' })
})

test('phase3 unified OWNER_FOLLOWUP delivery resolves live principal and delivers to main session idempotently', async () => {
  const digest = ownerFollowupRequestDigest(PACKET)
  const deliveries = []
  let storedRecord = { state: 'never_existed' }
  const router = {
    resolveCallerCorrelation: ({ requestId }) => {
      assert.equal(requestId, EXPECTED_KEY)
      return storedRecord
    },
    deliver: async (req, control) => {
      deliveries.push({ req, control })
      storedRecord = {
        state: 'pending',
        handle: 'turn:1:a0:g1:s1',
        snapshot: {
          handle: 'turn:1:a0:g1:s1',
          agentId: req.agentId,
          sessionId: req.sessionMode,
          callerCorrelation: { requestId: req.requestId },
        },
      }
      return { sessionId: 'main' }
    },
  }
  const principalAccess = {
    handlers: {
      agent_resolve_principal: {
        resolve: async ({ principalId }, ctx) => {
          assert.equal(principalId, OWNER_PRINCIPAL)
          assert.equal(ctx.callerAgentId, POLLER)
          return { ok: true, result: { agentId: OWNER_AGENT, enabled: true } }
        },
      },
    },
  }

  const first = await deliverOwnerAssistanceFollowup({
    router,
    principalAccess,
    pollerAgentId: POLLER,
    packet: PACKET,
    requestId: EXPECTED_KEY,
    requestDigest: digest,
  })
  assert.deepEqual(first, {
    ok: true,
    accepted: true,
    requestId: EXPECTED_KEY,
    requestDigest: digest,
    ownerAgentId: OWNER_AGENT,
  })
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].req.requestId, EXPECTED_KEY)
  assert.equal(deliveries[0].req.agentId, OWNER_AGENT)
  assert.equal(deliveries[0].req.sessionMode, 'main')
  assert.match(deliveries[0].req.message, /^\[WORKFLOW_OWNER_FOLLOWUP\]/)
  assert.match(deliveries[0].req.message, /follow-up round 1, reason: RECHECK/)
  assert.doesNotMatch(deliveries[0].req.message, /escalate_to_human/)
  assert.deepEqual(deliveries[0].control.messageOrigin, {
    kind: 'inter_agent',
    sourceAgentId: POLLER,
    correlation: `workflow-assistance:${CASE_ID}`,
  })

  // Retry with the same key reuses the existing Router record without re-delivering.
  const second = await deliverOwnerAssistanceFollowup({
    router,
    principalAccess,
    pollerAgentId: POLLER,
    packet: PACKET,
    requestId: EXPECTED_KEY,
    requestDigest: digest,
  })
  assert.deepEqual(second, {
    ok: true,
    accepted: true,
    requestId: EXPECTED_KEY,
    requestDigest: digest,
    ownerAgentId: OWNER_AGENT,
    reused: true,
  })
  assert.equal(deliveries.length, 1)

  const message = buildOwnerAssistanceFollowupMessage(PACKET)
  assert.match(message, /workflow_assistance_read detail/)
  assert.match(message, /owner_inbox/)
})

test('phase3 unified OWNER_FOLLOWUP delivery is fail-closed on disabled owner, self-delegation, and delivery failure', async () => {
  const digest = ownerFollowupRequestDigest(PACKET)
  let deliveries = 0
  const router = {
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    deliver: async () => { deliveries += 1; return { sessionId: 'main' } },
  }
  const makePrincipalAccess = (result) => ({
    handlers: {
      agent_resolve_principal: {
        resolve: async () => result,
      },
    },
  })

  const disabled = await deliverOwnerAssistanceFollowup({
    router,
    principalAccess: makePrincipalAccess({ ok: true, result: { agentId: OWNER_AGENT, enabled: false } }),
    pollerAgentId: POLLER,
    packet: PACKET,
    requestId: EXPECTED_KEY,
    requestDigest: digest,
  })
  assert.equal(disabled.ok, false)
  assert.equal(disabled.status, 403)
  assert.equal(disabled.code, 'owner_principal_disabled')

  const selfDelegated = await deliverOwnerAssistanceFollowup({
    router,
    principalAccess: makePrincipalAccess({ ok: true, result: { agentId: POLLER, enabled: true } }),
    pollerAgentId: POLLER,
    packet: PACKET,
    requestId: EXPECTED_KEY,
    requestDigest: digest,
  })
  assert.equal(selfDelegated.ok, false)
  assert.equal(selfDelegated.status, 403)
  assert.equal(selfDelegated.code, 'owner_channel_invalid')

  const unresolved = await deliverOwnerAssistanceFollowup({
    router,
    principalAccess: makePrincipalAccess({ ok: false, error: { code: 'principal_not_found' } }),
    pollerAgentId: POLLER,
    packet: PACKET,
    requestId: EXPECTED_KEY,
    requestDigest: digest,
  })
  assert.equal(unresolved.ok, false)
  assert.equal(unresolved.status, 503)
  assert.equal(unresolved.code, 'principal_not_found')
  assert.equal(deliveries, 0)

  const failingRouter = {
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    deliver: async () => { throw Object.assign(new Error('router down'), { code: 'router_down' }) },
  }
  const failedDelivery = await deliverOwnerAssistanceFollowup({
    router: failingRouter,
    principalAccess: makePrincipalAccess({ ok: true, result: { agentId: OWNER_AGENT, enabled: true } }),
    pollerAgentId: POLLER,
    packet: PACKET,
    requestId: EXPECTED_KEY,
    requestDigest: digest,
  })
  assert.equal(failedDelivery.ok, false)
  assert.equal(failedDelivery.status, 503)
  assert.equal(failedDelivery.code, 'router_down')
})
