import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildOwnerAssistanceInitialWakeMessage,
  classifyOwnerAssistanceWakeReuse,
  wakeDomainOwnerAssistanceInitial,
} from '../../src/workflow/owner-assistance-followup.js'
import { wakeDomainOwnerAssistanceReview } from '../../src/workflow/owner-assistance-review-wake.js'

const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111'
const VISIT_ID = '22222222-2222-4222-8222-222222222222'
const CASE_ID = '33333333-3333-4333-8333-333333333333'
const OWNER_PRINCIPAL = '44444444-4444-4444-8444-444444444444'
const POLLER = 'agt_workflow-poller'
const OWNER_AGENT = 'agt_domain-owner'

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
  assert.match(message, /ownerFollowupGap/)
  assert.match(message, /PERSONAL_DECISION/)
  assert.match(message, /decisionRevision and questionDraftDigest/)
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
      return { accepted: true, sessionId: 'main', messageId: 'm-1' }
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
