import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  evaluateOwnerFollowupAutoEscalate,
  evaluateOwnerFollowupClassify,
  evaluateOwnerFollowupCustodyAction,
  evaluateOwnerFollowupHandoff,
  evaluateOwnerFollowupHumanDecisionReadback,
  evaluateOwnerFollowupNormalResolveLegality,
  evaluateOwnerFollowupPreResolve,
  evaluateOwnerFollowupReplayGate,
  evaluateOwnerFollowupRouting,
  isDecisionRoutingNotFound,
  isForbiddenAutoEscalationTrigger,
  normalizeOwnerFollowupCohort,
  parseOwnerFollowupCohort,
  parseOwnerFollowupGap,
} from '../src/workflow/owner-assistance-followup-disposition.js'

const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111'
const VISIT_ID = '22222222-2222-4222-8222-222222222222'
const CASE_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_CASE_ID = '66666666-6666-4666-8666-666666666666'
const OWNER_PRINCIPAL = '44444444-4444-4444-8444-444444444444'
const OTHER_OWNER = '99999999-9999-4999-8999-999999999999'
const DESIGNATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const NOW = Date.parse('2026-12-17T00:00:00.000Z')
const DEADLINE = new Date(NOW + 15 * 60_000).toISOString()
const REQUEST_COMMAND_ID = 'request-command-1'
const QUESTION_DRAFT = {
  prompt: 'Which path should the case take?',
  options: [{ optionId: 'opt-a', label: 'Path A', consequence: 'Apply path A' }],
  recipientDesignationRef: DESIGNATION_ID,
}

function makeDetail(overrides = {}) {
  const base = {
    assistanceCaseId: CASE_ID,
    workflowInstanceId: WORKFLOW_ID,
    nodeVisitId: VISIT_ID,
    requestCommandId: REQUEST_COMMAND_ID,
    decisionCohort: 'MANAGED',
    decisionRevision: 2,
    workflowStateVersion: 5,
    status: 'OWNER_PENDING',
    currentAccess: 'owner',
    ownerFollowup: { ownerPrincipalId: OWNER_PRINCIPAL, round: 1, deadlineAt: DEADLINE },
  }
  const merged = { ...base, ...overrides }
  if (overrides.ownerFollowup !== undefined) {
    merged.ownerFollowup = { ...base.ownerFollowup, ...overrides.ownerFollowup }
  }
  return merged
}

const disposition = (overrides = {}) => ({
  assistanceCaseId: CASE_ID,
  requestCommandId: REQUEST_COMMAND_ID,
  ...overrides,
})

const technicalRouting = (overrides = {}) => ({
  assistanceCaseId: CASE_ID,
  workflowStateVersion: 5,
  decisionRevision: 2,
  classification: 'TECHNICAL',
  disposition: disposition(),
  ...overrides,
})

const personalRouting = (overrides = {}) => ({
  assistanceCaseId: CASE_ID,
  workflowStateVersion: 5,
  decisionRevision: 2,
  classification: 'PERSONAL_DECISION',
  disposition: disposition(),
  questionDraft: QUESTION_DRAFT,
  recipientDesignation: { designationRef: DESIGNATION_ID, active: true },
  ...overrides,
})

const acceptedCustody = (overrides = {}) => ({
  assistanceCaseId: CASE_ID,
  custodyAssistanceCaseId: CASE_ID,
  decisionRevision: 2,
  custodyState: 'ACCEPTED',
  holderPrincipalId: OWNER_PRINCIPAL,
  receiptRef: 'custody-receipt-1',
  ...overrides,
})

const preResolve = (options = {}) => evaluateOwnerFollowupPreResolve({
  detail: makeDetail(),
  nowMs: NOW,
  retestGate: () => true,
  ...options,
})

const escalate = (options = {}) => evaluateOwnerFollowupAutoEscalate({
  detail: makeDetail(),
  nowMs: NOW,
  ...options,
})

test('MANAGED routing: only explicit decision_routing_not_found is a not-routed read', () => {
  const notFound = evaluateOwnerFollowupRouting({
    detail: makeDetail(),
    cohort: 'MANAGED',
    routingRead: { ok: false, error: { code: 'decision_routing_not_found' } },
  })
  assert.equal(notFound.ok, true)
  assert.equal(notFound.applicable, true)
  assert.equal(notFound.routed, false)
  assert.equal(notFound.notFound, true)
  assert.equal(notFound.code, 'decision_routing_not_found')
  assert.equal(notFound.cohort, 'MANAGED')

  const otherError = evaluateOwnerFollowupRouting({
    detail: makeDetail(),
    cohort: 'MANAGED',
    routingRead: { ok: false, code: 'decision_routing_timeout' },
  })
  assert.equal(otherError.ok, false)
  assert.equal(otherError.code, 'decision_routing_timeout')

  const mixedRead = evaluateOwnerFollowupRouting({
    detail: makeDetail(),
    cohort: 'MANAGED',
    routingRead: { ok: false, code: 'decision_routing_not_found', classification: 'TECHNICAL' },
  })
  assert.equal(mixedRead.ok, false)

  const routed = evaluateOwnerFollowupRouting({
    detail: makeDetail(),
    cohort: 'MANAGED',
    routingRead: { ok: true, result: technicalRouting() },
  })
  assert.equal(routed.ok, true)
  assert.equal(routed.routed, true)
  assert.equal(routed.routing.classification, 'TECHNICAL')

  assert.equal(isDecisionRoutingNotFound('decision_routing_not_found'), true)
  assert.equal(isDecisionRoutingNotFound({ code: 'decision_routing_timeout' }), false)
})

test('LEGACY/UNKNOWN boundaries: missing or opaque cohort is never explicit UNKNOWN', () => {
  assert.deepEqual(
    evaluateOwnerFollowupRouting({ detail: makeDetail({ decisionCohort: 'LEGACY' }) }),
    { ok: true, cohort: 'LEGACY', applicable: false, routed: false },
  )
  assert.deepEqual(
    evaluateOwnerFollowupRouting({ detail: makeDetail({ decisionCohort: 'UNKNOWN' }) }),
    { ok: true, cohort: 'UNKNOWN', applicable: false, routed: false },
  )

  const missing = makeDetail()
  delete missing.decisionCohort
  const missingResult = evaluateOwnerFollowupRouting({
    detail: missing,
    routingRead: { ok: false, code: 'decision_routing_not_found' },
  })
  assert.equal(missingResult.ok, false)
  assert.equal(missingResult.code, 'cohort_missing')

  const opaque = evaluateOwnerFollowupRouting({
    detail: makeDetail({ decisionCohort: 'm5-cohort-managed' }),
    routingRead: { ok: false, code: 'decision_routing_not_found' },
  })
  assert.equal(opaque.ok, false)
  assert.equal(opaque.code, 'cohort_unrecognized')

  assert.equal(parseOwnerFollowupCohort({}).code, 'cohort_missing')
  assert.equal(parseOwnerFollowupCohort({ decisionCohort: '' }).code, 'cohort_missing')
  assert.equal(normalizeOwnerFollowupCohort(null).code, 'cohort_missing')
  const explicit = normalizeOwnerFollowupCohort({ cohort: ' unknown ' })
  assert.equal(explicit.ok, true)
  assert.equal(explicit.cohort, 'UNKNOWN')
  const ambiguous = normalizeOwnerFollowupCohort({ cohort: 'MANAGED', kind: 'LEGACY' })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.code, 'cohort_ambiguous')
})

test('LEGACY/UNKNOWN never backfill birth or take managed actions and resolve on the normal path', async () => {
  const classifyPayload = { classification: 'TECHNICAL', disposition: disposition() }
  const legacyClassify = evaluateOwnerFollowupClassify({
    detail: makeDetail({ decisionCohort: 'LEGACY' }),
    payload: classifyPayload,
  })
  assert.equal(legacyClassify.ok, false)
  assert.equal(legacyClassify.code, 'legacy_no_managed_classification')
  const unknownClassify = evaluateOwnerFollowupClassify({
    detail: makeDetail({ decisionCohort: 'UNKNOWN' }),
    payload: classifyPayload,
  })
  assert.equal(unknownClassify.ok, false)
  assert.equal(unknownClassify.code, 'unknown_birth_no_managed_classification')

  const managedClassify = evaluateOwnerFollowupClassify({ detail: makeDetail(), payload: classifyPayload })
  assert.equal(managedClassify.ok, true)
  assert.equal(managedClassify.cohort, 'MANAGED')
  assert.equal(managedClassify.dispositionValidated, true)

  const mutation = evaluateOwnerFollowupClassify({
    detail: makeDetail(),
    payload: { ...classifyPayload, decisionCohort: 'MANAGED' },
  })
  assert.equal(mutation.ok, false)
  assert.equal(mutation.code, 'cohort_mutation_forbidden')
  const backfill = evaluateOwnerFollowupClassify({
    detail: makeDetail(),
    payload: { ...classifyPayload, backfill: true },
  })
  assert.equal(backfill.code, 'cohort_mutation_forbidden')

  const legacyCustody = evaluateOwnerFollowupCustodyAction({
    detail: makeDetail({ decisionCohort: 'LEGACY' }),
    payload: { decisionRevision: 2, custodyState: 'ACCEPTED' },
  })
  assert.equal(legacyCustody.code, 'legacy_no_managed_classification')
  const unknownCustody = evaluateOwnerFollowupCustodyAction({
    detail: makeDetail({ decisionCohort: 'UNKNOWN' }),
    payload: { decisionRevision: 2, custodyState: 'ACCEPTED' },
  })
  assert.equal(unknownCustody.code, 'unknown_birth_no_managed_classification')

  for (const cohort of ['LEGACY', 'UNKNOWN']) {
    const resolved = await preResolve({ detail: makeDetail({ decisionCohort: cohort }) })
    assert.equal(resolved.ok, true)
    assert.equal(resolved.cohort, cohort)
    assert.equal(resolved.path, 'normal_auto_resolve')
    assert.equal(resolved.retestVerified, true)
  }
})

test('MANAGED technical auto-resolve requires routed TECHNICAL disposition bound to current case and command', async () => {
  const notFound = await preResolve({
    routingRead: { ok: false, error: { code: 'decision_routing_not_found' } },
  })
  assert.equal(notFound.ok, false)
  assert.equal(notFound.code, 'managed_resolve_requires_routing')
  assert.equal(notFound.notFound, true)

  const nonTechnical = await preResolve({
    routing: {
      assistanceCaseId: CASE_ID,
      decisionRevision: 2,
      classification: 'PERSONAL_DECISION',
      disposition: disposition(),
    },
  })
  assert.equal(nonTechnical.ok, false)
  assert.equal(nonTechnical.code, 'managed_resolve_requires_technical_classification')

  const wrongCommand = await preResolve({
    routing: technicalRouting({ disposition: disposition({ requestCommandId: 'other-command' }) }),
  })
  assert.equal(wrongCommand.ok, false)
  assert.equal(wrongCommand.code, 'disposition_request_command_mismatch')

  const crossCase = await preResolve({
    routing: technicalRouting({ disposition: disposition({ assistanceCaseId: OTHER_CASE_ID }) }),
  })
  assert.equal(crossCase.ok, false)
  assert.equal(crossCase.code, 'cross_case_disposition')

  const staleRevision = await preResolve({ routing: technicalRouting({ decisionRevision: 1 }) })
  assert.equal(staleRevision.ok, false)
  assert.equal(staleRevision.code, 'decision_routing_revision_mismatch')
})

test('MANAGED technical auto-resolve requires ACCEPTED custody held by current Owner with receipt and retest', async () => {
  let retestCalls = 0
  const retest = async () => {
    retestCalls += 1
    return { ok: true, verified: true }
  }
  const resolved = await preResolve({
    detail: makeDetail({ custody: acceptedCustody() }),
    routing: technicalRouting(),
    retestGate: retest,
  })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.path, 'technical_auto_resolve')
  assert.equal(resolved.classification, 'TECHNICAL')
  assert.equal(resolved.retestVerified, true)
  assert.equal(resolved.humanRequested, false)
  assert.equal(resolved.createsGenericGovernance, false)
  assert.deepEqual(resolved.custody, {
    assistanceCaseId: CASE_ID,
    decisionRevision: 2,
    custodyState: 'ACCEPTED',
    holderPrincipalId: OWNER_PRINCIPAL,
    receiptRef: 'custody-receipt-1',
  })
  assert.equal(retestCalls, 1)

  const waiting = await preResolve({
    detail: makeDetail({ custody: acceptedCustody({ custodyState: 'WAITING' }) }),
    routing: technicalRouting(),
    retestGate: retest,
  })
  assert.equal(waiting.ok, false)
  assert.equal(waiting.code, 'custody_not_accepted')
  assert.equal(retestCalls, 1)

  const noReceiptCustody = acceptedCustody()
  delete noReceiptCustody.receiptRef
  const noReceipt = await preResolve({
    detail: makeDetail({ custody: noReceiptCustody }),
    routing: technicalRouting(),
    retestGate: retest,
  })
  assert.equal(noReceipt.ok, false)
  assert.equal(noReceipt.code, 'custody_evidence_incomplete')

  const wrongHolder = await preResolve({
    detail: makeDetail({ custody: acceptedCustody({ holderPrincipalId: OTHER_OWNER }) }),
    routing: technicalRouting(),
    retestGate: retest,
  })
  assert.equal(wrongHolder.ok, false)
  assert.equal(wrongHolder.code, 'custody_actor_mismatch')

  const unconfigured = await preResolve({
    detail: makeDetail({ custody: acceptedCustody() }),
    routing: technicalRouting(),
    retestGate: undefined,
  })
  assert.equal(unconfigured.ok, false)
  assert.equal(unconfigured.code, 'independent_retest_gate_unconfigured')
  assert.equal(retestCalls, 1)
})

test('ownerFollowupGap parsing is closed locator data and rejects generic governance creation', () => {
  assert.deepEqual(parseOwnerFollowupGap(undefined), { ok: true, present: false })
  assert.deepEqual(parseOwnerFollowupGap(null), { ok: true, present: false })

  const valid = parseOwnerFollowupGap({
    kind: 'DELIVERY_UNKNOWN',
    nextAction: 'RECONCILE',
    assistanceCaseId: CASE_ID,
    ownerPrincipalId: OWNER_PRINCIPAL,
    deadlineAt: DEADLINE,
  })
  assert.equal(valid.ok, true)
  assert.equal(valid.present, true)
  assert.equal(valid.gap.kind, 'DELIVERY_UNKNOWN')

  assert.equal(parseOwnerFollowupGap('DELIVERY_UNKNOWN').code, 'owner_followup_gap_invalid')
  assert.equal(parseOwnerFollowupGap({ kind: 'NO_SUCH_KIND', nextAction: 'RECONCILE' }).code, 'owner_followup_gap_kind_invalid')
  assert.equal(parseOwnerFollowupGap({ kind: 'NO_DISPOSITION', nextAction: 'REPLAY' }).code, 'owner_followup_gap_next_action_invalid')
  assert.equal(parseOwnerFollowupGap({ kind: 'NO_DISPOSITION', nextAction: 'RECONCILE', assistanceCaseId: 'not-a-uuid' }).code, 'owner_followup_gap_invalid')
  assert.equal(parseOwnerFollowupGap({ kind: 'NO_DISPOSITION', nextAction: 'RECONCILE', deadlineAt: 'tomorrow' }).code, 'owner_followup_gap_invalid')
  assert.equal(parseOwnerFollowupGap({ kind: 'NO_DISPOSITION', nextAction: 'RECONCILE', newGovernanceSystem: 'x' }).code, 'generic_governance_forbidden')
  assert.equal(parseOwnerFollowupGap({ kind: 'NO_DISPOSITION', nextAction: 'RECONCILE', nested: { governanceSystemId: 'x' } }).code, 'generic_governance_forbidden')

  const original = { kind: 'NO_DISPOSITION', nextAction: 'REVIEW_OR_BIND' }
  const parsed = parseOwnerFollowupGap(original)
  parsed.gap.kind = 'DELIVERY_UNKNOWN'
  assert.equal(original.kind, 'NO_DISPOSITION')
})

test('replay gate forbids ordinary replay for gap, evicted and unreconciled original execution facts', () => {
  const gapDetail = makeDetail({ ownerFollowupGap: { kind: 'DELIVERY_UNKNOWN', nextAction: 'RECONCILE' } })
  const gapReplay = evaluateOwnerFollowupReplayGate(gapDetail)
  assert.equal(gapReplay.ok, false)
  assert.equal(gapReplay.code, 'normal_replay_forbidden')
  assert.equal(gapReplay.blocker, 'delivery_unknown')

  const evicted = evaluateOwnerFollowupReplayGate(makeDetail({ originalExecution: { state: 'EVICTED' } }))
  assert.equal(evicted.ok, false)
  assert.equal(evicted.code, 'normal_replay_forbidden')
  assert.equal(evicted.blocker, 'original_execution_evicted')

  const unreconciled = evaluateOwnerFollowupReplayGate(
    makeDetail({ originalExecution: { state: 'UNKNOWN', unreconciled: true } }),
  )
  assert.equal(unreconciled.ok, false)
  assert.equal(unreconciled.code, 'normal_replay_forbidden')
  assert.ok(unreconciled.blockers.includes('original_effect_unknown'))
  assert.ok(unreconciled.blockers.includes('original_execution_unreconciled'))

  const legal = evaluateOwnerFollowupReplayGate(makeDetail({ knownPriorOperationRef: 'operation-prior-1' }))
  assert.equal(legal.ok, true)
  assert.equal(legal.knownPriorOperationRef, 'operation-prior-1')

  const gapLegality = evaluateOwnerFollowupNormalResolveLegality({ detail: gapDetail, nowMs: NOW })
  assert.equal(gapLegality.ok, false)
  assert.equal(gapLegality.handoffRequired, true)
  assert.equal(gapLegality.unclosed, true)

  const evictedLegality = evaluateOwnerFollowupNormalResolveLegality({
    detail: makeDetail({ originalExecution: { state: 'EVICTED' } }),
    nowMs: NOW,
  })
  assert.equal(evictedLegality.ok, false)
  assert.equal(evictedLegality.code, 'normal_replay_forbidden')
  assert.equal(evictedLegality.blocker, 'original_execution_evicted')
})

test('deadline/gap handoff binds existing Svc case obligation and never closes on missing facts', () => {
  const completeGapDetail = makeDetail({
    ownerFollowupGap: { kind: 'DELIVERY_UNKNOWN', nextAction: 'RECONCILE', assistanceCaseId: CASE_ID },
    caseObligation: {
      obligationId: 'obligation-1',
      assistanceCaseId: CASE_ID,
      workflowInstanceId: WORKFLOW_ID,
      ownerPrincipalId: OWNER_PRINCIPAL,
      nodeVisitId: VISIT_ID,
    },
  })
  const closed = evaluateOwnerFollowupHandoff({ detail: completeGapDetail, nowMs: NOW })
  assert.equal(closed.ok, true)
  assert.equal(closed.handoffRequired, true)
  assert.equal(closed.closed, true)
  assert.equal(closed.unclosed, false)
  assert.equal(closed.createsGenericGovernance, false)
  assert.equal(closed.binding.nextLegalCheck.action, 'RECONCILE')
  assert.equal(closed.binding.nextLegalCheck.target, 'svc_case_obligation')
  assert.equal(closed.binding.caseObligation.target, 'svc_case_obligation')
  assert.equal(closed.binding.caseObligation.ref, 'obligation-1')
  assert.equal(closed.binding.existingPath, 'owner_inbox_and_original_governance')
  assert.deepEqual(closed.binding.missingEvidence, ['delivery_outcome', 'delivery_unknown'])

  const noObligation = evaluateOwnerFollowupHandoff({
    detail: makeDetail({ ownerFollowupGap: { kind: 'NO_DISPOSITION', nextAction: 'RECONCILE' } }),
    nowMs: NOW,
  })
  assert.equal(noObligation.ok, false)
  assert.equal(noObligation.code, 'owner_followup_handoff_unclosed')
  assert.equal(noObligation.unclosed, true)
  assert.equal(noObligation.createsGenericGovernance, false)
  assert.ok(noObligation.missing.includes('caseObligation'))

  const mismatched = evaluateOwnerFollowupHandoff({
    detail: makeDetail({
      ownerFollowupGap: { kind: 'NO_DISPOSITION', nextAction: 'RECONCILE' },
      caseObligation: { obligationId: 'obligation-1', assistanceCaseId: OTHER_CASE_ID },
    }),
    nowMs: NOW,
  })
  assert.equal(mismatched.ok, false)
  assert.equal(mismatched.code, 'handoff_obligation_case_mismatch')
  assert.equal(mismatched.unclosed, true)
  assert.ok(mismatched.missing.includes('caseObligation'))

  const deadlinePassed = evaluateOwnerFollowupHandoff({
    detail: makeDetail({ ownerFollowup: { deadlineAt: new Date(NOW - 1_000).toISOString() } }),
    nowMs: NOW,
  })
  assert.equal(deadlinePassed.ok, false)
  assert.equal(deadlinePassed.code, 'owner_followup_handoff_unclosed')
  assert.equal(deadlinePassed.handoffRequired, true)
  assert.ok(deadlinePassed.missing.includes('ownerFollowupGap'))

  const noHandoffNeeded = evaluateOwnerFollowupHandoff({ detail: makeDetail(), nowMs: NOW })
  assert.equal(noHandoffNeeded.ok, true)
  assert.equal(noHandoffNeeded.handoffRequired, false)
  assert.equal(noHandoffNeeded.unclosed, false)

  const closedLegality = evaluateOwnerFollowupNormalResolveLegality({ detail: completeGapDetail, nowMs: NOW })
  assert.equal(closedLegality.ok, false)
  assert.equal(closedLegality.code, 'owner_followup_handoff_required')
  assert.equal(closedLegality.handoffRequired, true)
  assert.equal(closedLegality.handoff.closed, true)
  assert.equal(closedLegality.unclosed, false)
})

test('MANAGED PERSONAL_DECISION auto-escalation gate requires current routing, draft, recipient and legal triggers', () => {
  const legacy = escalate({ detail: makeDetail({ decisionCohort: 'LEGACY' }) })
  assert.equal(legacy.ok, false)
  assert.equal(legacy.code, 'legacy_original_path')
  assert.equal(legacy.originalPath, true)

  const unknown = escalate({
    detail: makeDetail({
      decisionCohort: 'UNKNOWN',
      ownerFollowupGap: { kind: 'AUTHORITY_MISSING', nextAction: 'RESTORE_AUTHORITY' },
    }),
  })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, 'unknown_attribution_governance_required')
  assert.deepEqual(unknown.attributionGovernanceItem, {
    kind: 'ATTRIBUTION_CHECK',
    nextAction: 'RESTORE_AUTHORITY',
    assistanceCaseId: CASE_ID,
    ownerPrincipalId: OWNER_PRINCIPAL,
    createsGenericGovernance: false,
  })

  const allowed = escalate({
    routing: personalRouting(),
    escalation: {
      message: 'Owner must choose the business path',
      supportingPayload: { reason: 'owner_explicit_business_choice' },
    },
  })
  assert.equal(allowed.ok, true)
  assert.equal(allowed.cohort, 'MANAGED')
  assert.equal(allowed.classification, 'PERSONAL_DECISION')
  assert.deepEqual(allowed.questionDraft, QUESTION_DRAFT)
  assert.equal(allowed.recipientDesignationRef, DESIGNATION_ID)
  assert.equal(allowed.requiresServiceReverification, true)
  assert.deepEqual([...allowed.serviceReverificationFacts], ['authority', 'source', 'question', 'recipient'])
  assert.equal(allowed.humanRequested, false)
  assert.equal(allowed.createsGenericGovernance, false)

  const triggerOnly = escalate({
    routingRead: { ok: false, code: 'decision_routing_not_found' },
    escalation: { reason: 'TIMER' },
  })
  assert.equal(triggerOnly.ok, false)
  assert.equal(triggerOnly.code, 'auto_escalation_trigger_insufficient')

  const technicalWithEvictedTrigger = escalate({
    routing: technicalRouting(),
    escalation: { trigger: 'EVICTED' },
  })
  assert.equal(technicalWithEvictedTrigger.ok, false)
  assert.equal(technicalWithEvictedTrigger.code, 'auto_escalation_trigger_insufficient')

  const notRouted = escalate({
    routingRead: { ok: false, code: 'decision_routing_not_found' },
    escalation: { message: 'Please decide' },
  })
  assert.equal(notRouted.ok, false)
  assert.equal(notRouted.code, 'managed_personal_decision_required')

  const forbiddenArgument = escalate({
    routing: personalRouting(),
    escalation: { answer: 'yes' },
  })
  assert.equal(forbiddenArgument.ok, false)
  assert.equal(forbiddenArgument.code, 'forbidden_escalation_argument')

  const missingDraftRouting = personalRouting()
  delete missingDraftRouting.questionDraft
  const missingDraft = escalate({
    routing: missingDraftRouting,
    escalation: { message: 'Please decide' },
  })
  assert.equal(missingDraft.ok, false)
  assert.equal(missingDraft.code, 'question_draft_required')

  const expiredRecipient = escalate({
    routing: personalRouting({
      recipientDesignation: {
        designationRef: DESIGNATION_ID,
        active: true,
        expiresAt: new Date(NOW - 1_000).toISOString(),
      },
    }),
    escalation: { message: 'Please decide' },
  })
  assert.equal(expiredRecipient.ok, false)
  assert.equal(expiredRecipient.code, 'recipient_designation_inactive')

  assert.equal(isForbiddenAutoEscalationTrigger('deadline'), true)
  assert.equal(isForbiddenAutoEscalationTrigger('OWNER_REQUEST'), false)
})

test('authoritative HUMAN_REQUIRED readback records requested only from authoritative status or gate state', () => {
  const unavailable = evaluateOwnerFollowupHumanDecisionReadback({ ok: false, code: 'readback_failed' })
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.code, 'human_decision_readback_unavailable')
  assert.equal(unavailable.humanRequested, false)
  assert.deepEqual(
    { ...unavailable.stages },
    { requested: false, delivered: false, answered: false, resolved: false, completed: false },
  )

  const missing = evaluateOwnerFollowupHumanDecisionReadback(undefined)
  assert.equal(missing.ok, false)
  assert.equal(missing.humanRequested, false)

  const ackOnly = evaluateOwnerFollowupHumanDecisionReadback({
    ok: true,
    result: { status: 'ESCALATION_RECEIVED', escalationReceiptRef: 'receipt-1' },
  })
  assert.equal(ackOnly.ok, true)
  assert.equal(ackOnly.humanRequested, false)
  assert.deepEqual(
    { ...ackOnly.stages },
    { requested: false, delivered: false, answered: false, resolved: false, completed: false },
  )

  const required = evaluateOwnerFollowupHumanDecisionReadback({
    ok: true,
    result: { status: 'HUMAN_REQUIRED' },
  })
  assert.equal(required.ok, true)
  assert.equal(required.humanRequested, true)
  assert.equal(required.stages.requested, true)
  assert.equal(required.stages.delivered, false)
  assert.equal(required.stages.answered, false)
  assert.equal(required.stages.resolved, false)
  assert.equal(required.stages.completed, false)

  const viaGate = evaluateOwnerFollowupHumanDecisionReadback({
    status: 'OWNER_PENDING',
    humanGate: { state: 'HUMAN_REQUIRED' },
  })
  assert.equal(viaGate.ok, true)
  assert.equal(viaGate.humanRequested, true)
  assert.equal(viaGate.stages.requested, true)

  const laterStages = evaluateOwnerFollowupHumanDecisionReadback({
    ok: true,
    result: {
      status: 'HUMAN_ANSWERED',
      humanGate: { state: 'ANSWERED', deliveredAt: '2026-12-17T00:00:00.000Z', answerRef: 'answer-1' },
      resolutionState: 'RESOLVED',
      workflowState: 'COMPLETED',
    },
  })
  assert.equal(laterStages.ok, true)
  assert.equal(laterStages.humanRequested, false)
  assert.deepEqual(
    { ...laterStages.stages },
    { requested: false, delivered: true, answered: true, resolved: true, completed: true },
  )
})
