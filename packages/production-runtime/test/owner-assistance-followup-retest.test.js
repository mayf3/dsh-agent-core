import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  RETEST_RECEIPT_KIND,
  createOwnerFollowupIndependentRetestGate,
  evaluateOwnerFollowupOriginalTaskCompletion,
  evaluateOwnerFollowupRecoveryGate,
  normalizeRetestCoordinates,
  normalizeRetestInstallerBinding,
  revalidateOwnerFollowupRetestEvidenceForUse,
  verifyOwnerFollowupIndependentRetest,
} from '../src/workflow/owner-assistance-followup-retest.js'

const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111'
const VISIT_ID = '22222222-2222-4222-8222-222222222222'
const CASE_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_CASE_ID = '66666666-6666-4666-8666-666666666666'
const OWNER_PRINCIPAL = '44444444-4444-4444-8444-444444444444'
const NOW = Date.parse('2026-12-17T00:00:00.000Z')
const CHECKED_AT = new Date(NOW - 1_000).toISOString()
const EXPIRES_AT = new Date(NOW + 60_000).toISOString()
const REQUEST_COMMAND_ID = 'request-command-1'

function makeContext(overrides = {}) {
  return {
    path: 'technical_auto_resolve',
    workflowInstanceId: WORKFLOW_ID,
    nodeVisitId: VISIT_ID,
    assistanceCaseId: CASE_ID,
    ownerPrincipalId: OWNER_PRINCIPAL,
    round: 1,
    requestCommandId: REQUEST_COMMAND_ID,
    decisionCohort: 'MANAGED',
    expectedWorkflowStateVersion: 5,
    decisionRevision: 2,
    decisionRevisionAbsent: false,
    ...overrides,
  }
}

const originalExecution = (overrides = {}) => ({
  originalOperationRef: 'operation-1',
  attemptRef: 'attempt-1',
  termination: 'TERMINATED',
  ...overrides,
})

function makeBinding(overrides = {}) {
  return {
    proposerId: 'proposer-agent-1',
    verifierId: 'verifier-service-1',
    source: 'independent-retest-source',
    authorizedRole: 'independent-verifier',
    trustedOriginalExecution: originalExecution(),
    ...overrides,
  }
}

function makeReceipt(overrides = {}) {
  const base = {
    kind: RETEST_RECEIPT_KIND,
    version: 1,
    receiptRef: 'retest-receipt-1',
    verifier: {
      verifierId: 'verifier-service-1',
      source: 'independent-retest-source',
      authorizedRole: 'independent-verifier',
    },
    coordinates: {
      workflowInstanceId: WORKFLOW_ID,
      nodeVisitId: VISIT_ID,
      assistanceCaseId: CASE_ID,
      ownerPrincipalId: OWNER_PRINCIPAL,
      round: 1,
      requestCommandId: REQUEST_COMMAND_ID,
      decisionCohort: 'MANAGED',
      expectedWorkflowStateVersion: 5,
      decisionRevision: 2,
      decisionRevisionAbsent: false,
    },
    originalExecution: {
      originalOperationRef: 'operation-1',
      attemptRef: 'attempt-1',
      termination: 'TERMINATED',
    },
    blockerCleared: true,
    effectFact: { kind: 'NO_EFFECT', independent: true, evidenceRef: 'effect-fact-1' },
    businessEffectReplayed: false,
    checkedAt: CHECKED_AT,
    expiresAt: EXPIRES_AT,
  }
  return { ...base, ...overrides }
}

const wecV5 = (overrides = {}) => ({
  version: 5,
  attemptRef: 'attempt-1',
  state: 'settled',
  termination: 'TERMINATED',
  ...overrides,
})

const svcRecovery = (overrides = {}) => ({
  recovered: true,
  evidenceRef: 'svc-recovery-1',
  assistanceCaseId: CASE_ID,
  workflowInstanceId: WORKFLOW_ID,
  nodeVisitId: VISIT_ID,
  ownerPrincipalId: OWNER_PRINCIPAL,
  requestCommandId: REQUEST_COMMAND_ID,
  ...overrides,
})

const recoveryExpected = {
  assistanceCaseId: CASE_ID,
  workflowInstanceId: WORKFLOW_ID,
  ownerPrincipalId: OWNER_PRINCIPAL,
  nodeVisitId: VISIT_ID,
  requestCommandId: REQUEST_COMMAND_ID,
}

const completionInput = () => ({
  authoritativeEvent: { verified: true, eventRef: 'business-event-1', targetRef: 'target-1' },
  targetAccess: { allowed: true, targetRef: 'target-1' },
  deliveryReceipt: {
    independent: true, accepted: true, delivered: true,
    receiptRef: 'delivery-receipt-1', targetRef: 'target-1',
  },
})

test('CTR-OF-008 valid independent retest verifies field-by-field and gate re-checks before use', async () => {
  const verified = verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt(),
    nowMs: NOW,
  })
  assert.equal(verified.ok, true)
  assert.equal(verified.verified, true)
  assert.equal(verified.evidence.receiptRef, 'retest-receipt-1')
  assert.equal(verified.evidence.businessEffectReplayed, false)
  assert.equal(verified.evidence.effectFact.kind, 'NO_EFFECT')

  // Boundary: checkedAt == now is fresh; explicit revision-absent marker works.
  const zeroContext = makeContext({ decisionRevision: null, decisionRevisionAbsent: true })
  const zeroReceipt = makeReceipt({
    coordinates: {
      workflowInstanceId: WORKFLOW_ID,
      nodeVisitId: VISIT_ID,
      assistanceCaseId: CASE_ID,
      ownerPrincipalId: OWNER_PRINCIPAL,
      round: 1,
      requestCommandId: REQUEST_COMMAND_ID,
      decisionCohort: 'MANAGED',
      expectedWorkflowStateVersion: 5,
      decisionRevision: null,
      decisionRevisionAbsent: true,
    },
    checkedAt: new Date(NOW).toISOString(),
    expiresAt: EXPIRES_AT,
  })
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: zeroContext,
    installerBinding: makeBinding(),
    receipt: zeroReceipt,
    nowMs: NOW,
  }).ok, true)

  let receiptCalls = 0
  const gate = createOwnerFollowupIndependentRetestGate({
    installerBinding: makeBinding(),
    obtainReceipt: () => {
      receiptCalls += 1
      return { receipt: makeReceipt() }
    },
    clock: () => NOW,
  })
  const gated = await gate.verify(makeContext())
  assert.equal(gated.ok, true)
  assert.equal(gated.verified, true)
  assert.equal(receiptCalls, 1)
  assert.equal((await gate.revalidate(makeContext(), gated.evidence)).ok, true)

  const rechecked = revalidateOwnerFollowupRetestEvidenceForUse({
    evidence: gated.evidence,
    context: makeContext(),
    installerBinding: makeBinding(),
    nowMs: NOW,
  })
  assert.equal(rechecked.ok, true)
  assert.equal(revalidateOwnerFollowupRetestEvidenceForUse({
    evidence: gated.evidence,
    context: makeContext(),
    installerBinding: makeBinding(),
    nowMs: NOW + 60_000,
  }).code, 'retest_receipt_expired')
})

test('CTR-OF-008 missing configuration, absent revision marker and non-separated verifier fail closed', async () => {
  assert.equal(normalizeRetestInstallerBinding(undefined).code, 'independent_retest_unconfigured')
  assert.equal(normalizeRetestInstallerBinding(makeBinding({ source: undefined })).code, 'independent_retest_unconfigured')
  assert.equal(normalizeRetestInstallerBinding(makeBinding({ authorizedRole: undefined })).code, 'independent_retest_unconfigured')
  assert.equal(normalizeRetestInstallerBinding(makeBinding({ verifierId: undefined })).code, 'independent_retest_unconfigured')
  assert.equal(normalizeRetestInstallerBinding(makeBinding({ proposerId: undefined })).code, 'independent_retest_unconfigured')

  const unmarked = normalizeRetestCoordinates(makeContext({ decisionRevision: null }))
  assert.equal(unmarked.code, 'retest_revision_marker_missing')

  const sameIdentity = normalizeRetestInstallerBinding(makeBinding({ verifierId: 'proposer-agent-1' }))
  assert.equal(sameIdentity.code, 'retest_verifier_not_separated')
  const proposerReceipt = makeReceipt({
    verifier: {
      verifierId: 'proposer-agent-1',
      source: 'independent-retest-source',
      authorizedRole: 'independent-verifier',
    },
  })
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: proposerReceipt,
    nowMs: NOW,
  }).code, 'retest_verifier_not_separated')

  const noReceiptSeam = createOwnerFollowupIndependentRetestGate({ installerBinding: makeBinding() })
  assert.equal((await noReceiptSeam.verify(makeContext())).code, 'independent_retest_unconfigured')

  const noTrustedRecord = makeBinding()
  delete noTrustedRecord.trustedOriginalExecution
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: { ...makeContext(), trustedOriginalExecution: originalExecution() },
    installerBinding: noTrustedRecord,
    receipt: makeReceipt(),
    nowMs: NOW,
  }).code, 'original_execution_record_missing')
})

test('CTR-OF-008 expired, future and invalid receipts are rejected, including expiry before use', async () => {
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ expiresAt: new Date(NOW).toISOString() }),
    nowMs: NOW,
  }).code, 'retest_receipt_expired')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ checkedAt: new Date(NOW + 1).toISOString() }),
    nowMs: NOW,
  }).code, 'retest_receipt_not_yet_valid')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ checkedAt: 'yesterday' }),
    nowMs: NOW,
  }).code, 'retest_receipt_time_invalid')

  let now = NOW
  const gate = createOwnerFollowupIndependentRetestGate({
    installerBinding: makeBinding(),
    obtainReceipt: () => {
      // Simulate time crossing the receipt expiry before the host uses it.
      now = NOW + 60_000
      return makeReceipt()
    },
    clock: () => now,
  })
  const expired = await gate.verify(makeContext())
  assert.equal(expired.ok, false)
  assert.equal(expired.code, 'retest_receipt_expired')
})

test('CTR-OF-008 wrong case, version, round or revision coordinates are rejected', () => {
  const wrongCase = makeReceipt({
    coordinates: { ...makeReceipt().coordinates, assistanceCaseId: OTHER_CASE_ID },
  })
  const caseResult = verifyOwnerFollowupIndependentRetest({
    context: makeContext(), installerBinding: makeBinding(), receipt: wrongCase, nowMs: NOW,
  })
  assert.equal(caseResult.code, 'retest_coordinate_mismatch')
  assert.equal(caseResult.field, 'assistanceCaseId')

  const wrongVersion = makeReceipt({
    coordinates: { ...makeReceipt().coordinates, expectedWorkflowStateVersion: 4 },
  })
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(), installerBinding: makeBinding(), receipt: wrongVersion, nowMs: NOW,
  }).field, 'expectedWorkflowStateVersion')

  const wrongRevision = makeReceipt({
    coordinates: { ...makeReceipt().coordinates, decisionRevision: 3 },
  })
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(), installerBinding: makeBinding(), receipt: wrongRevision, nowMs: NOW,
  }).field, 'decisionRevision')

  const wrongRound = makeReceipt({
    coordinates: { ...makeReceipt().coordinates, round: 2 },
  })
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(), installerBinding: makeBinding(), receipt: wrongRound, nowMs: NOW,
  }).field, 'round')
})

test('CTR-OF-008 self-reported, foreign-source or mismatched original-execution receipts are rejected', () => {
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ selfReported: true }),
    nowMs: NOW,
  }).code, 'retest_receipt_self_reported')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ receiptRef: 'not a bounded ref' }),
    nowMs: NOW,
  }).code, 'retest_receipt_unverifiable')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ kind: 'self-reported-receipt' }),
    nowMs: NOW,
  }).code, 'retest_receipt_unverifiable')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({
      verifier: {
        verifierId: 'verifier-service-1',
        source: 'untrusted-source',
        authorizedRole: 'independent-verifier',
      },
    }),
    nowMs: NOW,
  }).code, 'retest_source_unverified')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({
      verifier: {
        verifierId: 'verifier-service-1',
        source: 'independent-retest-source',
        authorizedRole: 'proposer-role',
      },
    }),
    nowMs: NOW,
  }).code, 'retest_role_unauthorized')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ originalExecution: originalExecution({ originalOperationRef: 'arbitrary-op' }) }),
    nowMs: NOW,
  }).code, 'retest_original_execution_mismatch')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt(),
    trustedOriginalExecution: originalExecution({ attemptRef: 'attempt-2' }),
    nowMs: NOW,
  }).code, 'retest_original_execution_mismatch')
})

test('CTR-OF-008 blocker, effect fact and no-replay declaration are mandatory', () => {
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ blockerCleared: false }),
    nowMs: NOW,
  }).code, 'retest_blocker_not_cleared')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ effectFact: { kind: 'NO_EFFECT', independent: false, evidenceRef: 'x' } }),
    nowMs: NOW,
  }).code, 'independent_effect_fact_required')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ effectFact: { kind: 'NO_EFFECT', independent: true } }),
    nowMs: NOW,
  }).code, 'effect_fact_evidence_missing')

  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({ businessEffectReplayed: true }),
    nowMs: NOW,
  }).code, 'retest_business_effect_replayed')

  const noDeclaration = makeReceipt()
  delete noDeclaration.businessEffectReplayed
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: noDeclaration,
    nowMs: NOW,
  }).code, 'retest_replay_declaration_missing')

  // RECONCILED is an accepted independent effect fact alongside NO_EFFECT.
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding(),
    receipt: makeReceipt({
      effectFact: { kind: 'RECONCILED', independent: true, evidenceRef: 'reconcile-1' },
    }),
    nowMs: NOW,
  }).ok, true)
})

test('CTR-OF-008 evicted, never_existed, lost or pending original attempts are never settled', () => {
  for (const termination of ['EVICTED', 'NEVER_EXISTED', 'LOST', 'PENDING', 'NO_RECORD', 'UNKNOWN']) {
    const result = verifyOwnerFollowupIndependentRetest({
      context: makeContext(),
      installerBinding: makeBinding({ trustedOriginalExecution: originalExecution({ termination }) }),
      receipt: makeReceipt({ originalExecution: originalExecution({ termination }) }),
      nowMs: NOW,
    })
    assert.equal(result.ok, false, `${termination} must be rejected`)
    assert.equal(result.code, 'original_attempt_not_terminated')
  }
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding({ trustedOriginalExecution: originalExecution({ evicted: true }) }),
    receipt: makeReceipt(),
    nowMs: NOW,
  }).code, 'original_attempt_not_terminated')
  assert.equal(verifyOwnerFollowupIndependentRetest({
    context: makeContext(),
    installerBinding: makeBinding({ trustedOriginalExecution: originalExecution({ settled: false }) }),
    receipt: makeReceipt(),
    nowMs: NOW,
  }).code, 'original_attempt_not_terminated')
})

test('CTR-OF-008 recovery gate requires exact WEC V5 termination and Svc recovery evidence', () => {
  const recovered = evaluateOwnerFollowupRecoveryGate({
    originalExecution: originalExecution(),
    wecV5: wecV5(),
    svcRecovery: svcRecovery(),
    expected: recoveryExpected,
    completion: completionInput(),
  })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.mode, 'ORIGINAL_CHANNEL_RECOVERY')
  assert.equal(recovered.authoritativeResolveScope, 'ASSISTANCE_BLOCK_ONLY')
  assert.equal(recovered.advanceAllowed, true)
  assert.equal(recovered.originalTaskComplete, true)
  assert.equal(recovered.wecV5.attemptRef, 'attempt-1')

  const withoutDelivery = evaluateOwnerFollowupRecoveryGate({
    originalExecution: originalExecution(),
    wecV5: wecV5(),
    svcRecovery: svcRecovery(),
    expected: recoveryExpected,
  })
  assert.equal(withoutDelivery.ok, true)
  assert.equal(withoutDelivery.originalTaskComplete, false)
  assert.equal(withoutDelivery.completion.completed, false)
  assert.equal(withoutDelivery.completion.code, 'authoritative_business_event_required')

  assert.equal(evaluateOwnerFollowupRecoveryGate({
    originalExecution: originalExecution(),
    wecV5: wecV5({ version: 4 }),
    svcRecovery: svcRecovery(),
    expected: recoveryExpected,
  }).code, 'wec_version_unsupported')

  assert.equal(evaluateOwnerFollowupRecoveryGate({
    originalExecution: originalExecution(),
    wecV5: wecV5({ attemptRef: 'attempt-2' }),
    svcRecovery: svcRecovery(),
    expected: recoveryExpected,
  }).code, 'wec_attempt_mismatch')

  assert.equal(evaluateOwnerFollowupRecoveryGate({
    originalExecution: originalExecution(),
    wecV5: wecV5({ termination: 'FAILED' }),
    svcRecovery: svcRecovery(),
    expected: recoveryExpected,
  }).code, 'wec_termination_mismatch')

  assert.equal(evaluateOwnerFollowupRecoveryGate({
    originalExecution: originalExecution(),
    wecV5: wecV5(),
    svcRecovery: svcRecovery({ recovered: false }),
    expected: recoveryExpected,
  }).code, 'svc_recovery_not_verified')

  assert.equal(evaluateOwnerFollowupRecoveryGate({
    originalExecution: originalExecution(),
    wecV5: wecV5(),
    svcRecovery: svcRecovery({ assistanceCaseId: OTHER_CASE_ID }),
    expected: recoveryExpected,
  }).code, 'svc_recovery_binding_mismatch')
})

test('CTR-OF-008 WEC evicted and never_existed are explicitly forbidden as settled', () => {
  for (const state of ['evicted', 'never_existed', 'EVICTED', 'NEVER_EXISTED', 'pending', 'unknown']) {
    const result = evaluateOwnerFollowupRecoveryGate({
      originalExecution: originalExecution(),
      wecV5: wecV5({ state }),
      svcRecovery: svcRecovery(),
      expected: recoveryExpected,
    })
    assert.equal(result.ok, false, `${state} must not satisfy settlement`)
    assert.equal(result.code, 'wec_attempt_not_settled')
  }
  assert.equal(evaluateOwnerFollowupRecoveryGate({
    originalExecution: originalExecution({ termination: 'EVICTED' }),
    wecV5: wecV5({ termination: 'EVICTED' }),
    svcRecovery: svcRecovery(),
    expected: recoveryExpected,
  }).ok, false)
})

test('CTR-OF-008 existing original effect reconciles only and forbids re-creating the effect', () => {
  const reconciled = evaluateOwnerFollowupRecoveryGate({
    originalExecution: originalExecution(),
    effect: { exists: true, state: 'APPLIED' },
    wecV5: wecV5(),
    svcRecovery: svcRecovery(),
    expected: recoveryExpected,
  })
  assert.equal(reconciled.ok, true)
  assert.equal(reconciled.mode, 'RECONCILE_ONLY')
  assert.equal(reconciled.advanceAllowed, false)
  assert.equal(reconciled.replayAllowed, false)
  assert.equal(reconciled.replayForbidden, true)
  assert.equal(reconciled.originalEffectReplayForbidden, true)
  assert.equal(reconciled.authoritativeResolveScope, 'ASSISTANCE_BLOCK_ONLY')

  const unknown = evaluateOwnerFollowupRecoveryGate({
    originalExecution: originalExecution(),
    effect: { state: 'EFFECT_UNKNOWN' },
    wecV5: wecV5(),
    svcRecovery: svcRecovery(),
    expected: recoveryExpected,
  })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, 'original_effect_unknown_reconcile_required')
  assert.equal(unknown.replayForbidden, true)
})

test('CTR-OF-008 original task completion requires authoritative event, target access and independent delivery receipt', () => {
  const complete = evaluateOwnerFollowupOriginalTaskCompletion(completionInput())
  assert.equal(complete.ok, true)
  assert.equal(complete.completed, true)
  assert.equal(complete.substitutesAccepted, false)

  const missingReceipt = evaluateOwnerFollowupOriginalTaskCompletion({
    authoritativeEvent: completionInput().authoritativeEvent,
    targetAccess: completionInput().targetAccess,
  })
  assert.equal(missingReceipt.completed, false)
  assert.equal(missingReceipt.code, 'independent_delivery_receipt_required')

  const selfReported = evaluateOwnerFollowupOriginalTaskCompletion({
    ...completionInput(),
    deliveryReceipt: { ...completionInput().deliveryReceipt, independent: false },
  })
  assert.equal(selfReported.completed, false)
  assert.equal(selfReported.code, 'independent_delivery_receipt_required')

  const wrongTarget = evaluateOwnerFollowupOriginalTaskCompletion({
    ...completionInput(),
    deliveryReceipt: { ...completionInput().deliveryReceipt, targetRef: 'other-target' },
  })
  assert.equal(wrongTarget.completed, false)
  assert.equal(wrongTarget.code, 'delivery_receipt_target_mismatch')

  for (const substitute of [
    { wake: true },
    { classification: 'TECHNICAL' },
    { custody: 'ACCEPTED' },
    { resolve: { ok: true } },
    { recoveryDispatchable: true },
  ]) {
    const result = evaluateOwnerFollowupOriginalTaskCompletion(substitute)
    assert.equal(result.completed, false)
    assert.equal(result.code, 'authoritative_business_event_required')
  }
})
