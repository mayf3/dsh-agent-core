/** CTR-OF-003/007. The service independently checks all sources, authority,
 * recipient, question digest and effects in its transaction. This layer can
 * only stop a stale submission and verify a subsequent, same-case read. */
import { isDeepStrictEqual } from 'node:util'
import { checkOwnerVisibility } from '../owner-assistance-followup-contract.js'
import {
  evaluateOwnerFollowupHandoff, OWNER_FOLLOWUP_GAP_MISSING_EVIDENCE, parseOwnerFollowupGap,
  validateOwnerFollowupRecipientDesignation,
} from '../owner-assistance-followup-disposition.js'
import { fail, plainObject, safeErrorCode, sameUuid } from './suggestion.js'

const hasText = value => typeof value === 'string' && value.trim().length > 0

function coordinatesMatch(view, expected) {
  return sameUuid(view?.workflowInstanceId, expected.workflowInstanceId)
    && sameUuid(view.nodeVisitId, expected.nodeVisitId)
    && sameUuid(view.assistanceCaseId, expected.assistanceCaseId)
}

function completeEvidence(refs) {
  if (!Array.isArray(refs) || !refs.length) return false
  const seen = new Set()
  for (const ref of refs) {
    if (!hasText(ref?.sourceType) || !hasText(ref.id)) return false
    const key = JSON.stringify([ref.sourceType, ref.id])
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}

function missingEvidence(detail) {
  const reported = [detail.missingEvidence, detail.evidenceMissing, detail.missingEvidenceRefs]
  return reported.some(value => value != null && value !== false && value !== '' &&
    !(Array.isArray(value) && value.length === 0))
    || (Array.isArray(detail.evidenceRefs) && !detail.evidenceRefs.length)
}

// Do not fill a missing binding with the latest digest. The Owner may have
// inspected a different question. Absence and disagreement both stop here.
export function verifySubmission(escalation, detail, read, nowMs) {
  const route = read?.result
  if (read?.ok !== true || !coordinatesMatch(route, detail)
    || (detail.domainId !== undefined && !sameUuid(route.domainId, detail.domainId))
    || route.classification !== 'PERSONAL_DECISION'
    || route.disposition?.kind !== route.classification
    || !sameUuid(route.disposition.responsiblePrincipalId, route.questionDraft?.recipientDesignationRef)) {
    return fail('decision_routing_binding_mismatch')
  }
  const designation = validateOwnerFollowupRecipientDesignation({
    questionDraft: route.questionDraft, detail, routing: route, nowMs,
  })
  if (!designation.ok) return fail(designation.code)
  const { decisionRevision, questionDraftDigest } = route
  if (!Number.isSafeInteger(decisionRevision) || decisionRevision < 1
    || !hasText(questionDraftDigest) || !/^[a-f0-9]{64}$/.test(questionDraftDigest)
    || !isDeepStrictEqual(escalation.supportingPayload?.decisionRouting, {decisionRevision, questionDraftDigest})) {
    return fail('decision_routing_binding_mismatch')
  }
  if (!completeEvidence(route.evidenceRefs) || missingEvidence(detail)) {
    return fail('decision_evidence_missing')
  }
  return { ok: true }
}

const nextByGap = {
  SOURCE_UNVERIFIED: 'RECONCILE', DELIVERY_UNKNOWN: 'RECONCILE',
  NO_DISPOSITION: 'REVIEW_OR_BIND', AUTHORITY_MISSING: 'RESTORE_AUTHORITY',
}

// The service projects responsibility on the original case. Never mint a
// separate obligation or infer acceptance from a gap or a previous Owner.
export async function ownerReturn({ io, packet, reason, bounded, read, clock }) {
  const absent = { unclosed: true, handoffRequired: true }
  const fresh = await read()
  if (!fresh.ok) return absent
  const { detail } = fresh
  const inbox = await bounded(() => io.readOwnerInbox({ assistanceCaseId: packet.assistanceCaseId }))
  const items = inbox.value?.result?.items
  if (!inbox.ok || inbox.value?.ok !== true || !Array.isArray(items)) return absent
  const matches = items.filter(item => sameUuid(item?.assistanceCaseId, packet.assistanceCaseId))
  const [item] = matches
  const followup = detail.ownerFollowup
  if (matches.length !== 1 || !coordinatesMatch(item, detail)
    || !sameUuid(item.currentNodeVisitId, detail.nodeVisitId)
    || !checkOwnerVisibility(item).ok
    || (detail.domainId !== undefined && !sameUuid(item.domainId, detail.domainId))
    || item.status !== 'OWNER_PENDING' || item.workflowStateVersion !== detail.workflowStateVersion
    || !isDeepStrictEqual(item.ownerFollowup, followup)
    || !isDeepStrictEqual(item.ownerFollowupGap, detail.ownerFollowupGap)) return absent
  const parsed = parseOwnerFollowupGap(detail.ownerFollowupGap)
  const gap = parsed.ok && parsed.present ? parsed.gap : null
  const prior = evaluateOwnerFollowupHandoff({ detail, gap, nowMs: clock() })
  const verified = gap !== null && nextByGap[gap.kind] === gap.nextAction
    && (prior.ok || (prior.code === 'owner_followup_handoff_unclosed'
      && isDeepStrictEqual(prior.missing, ['caseObligation'])))
  const reference = prior.knownPriorOperationRef ?? prior.binding?.knownPriorOperationRef ?? detail.knownPriorOperationRef
  const knownPriorOperationRef = hasText(reference) && reference.length <= 256 ? reference : null
  const handoff = {
    closed: false, assistanceCaseId: packet.assistanceCaseId, ownerPrincipalId: packet.ownerPrincipalId,
    workflowInstanceId: packet.workflowInstanceId, nodeVisitId: packet.nodeVisitId,
    requestCommandId: detail.requestCommandId, deadlineAt: followup.deadlineAt,
    nextCheckAt: followup.nextCheckAt,
    knownPriorOperationRef,
    missingEvidence: verified ? OWNER_FOLLOWUP_GAP_MISSING_EVIDENCE[gap.kind] : reason,
    nextAction: verified ? gap.nextAction : null,
  }
  return { unclosed: !verified, handoffRequired: true, handoff }
}

// An explicit business refusal differs from a transport failure. In particular
// an unrecognized error or interrupted request cannot safely release intent.
const refusals = new Set([
  'decision_routing_guard_failed', 't3_escalation_locked', 'managed_routing_not_applicable',
  'assistance_status_conflict', 'workflow_state_version_conflict',
  'not_domain_owner', 'assistance_case_not_found_or_not_visible', 'invalid_assistance_payload',
])

export async function decisionResult({ call, outcome, packet, io, bounded, sug, detail }) {
  const unknown = { kind: 'unknown', code: 'unverified_human_readback' }
  if (outcome.kind === 'rejected') {
    const status = call.value.error?.status
    return refusals.has(outcome.code) && Number.isInteger(status) && status >= 400 && status < 500
      ? outcome : unknown
  }
  if (outcome.kind !== 'committed') return outcome
  const ack = outcome.result
  if (ack.status !== 'HUMAN_REQUIRED' || !coordinatesMatch(ack, packet)
    || !Number.isSafeInteger(ack.workflowStateVersion)
    || ack.workflowStateVersion <= sug.basis.workflowStateVersion) return unknown
  const read = await bounded(() => io.readDetail({ assistanceCaseId: packet.assistanceCaseId }))
  const d = read.value?.result
  if (!read.ok || read.value?.ok !== true || !coordinatesMatch(d, packet)
    || !checkOwnerVisibility(d).ok
    || (detail.domainId !== undefined && !sameUuid(d.domainId, detail.domainId))
    || (d.ownerFollowup != null && !sameUuid(d.ownerFollowup.ownerPrincipalId, packet.ownerPrincipalId))
    || (d.decisionRevision != null && d.decisionRevision !== sug.payload.escalation.supportingPayload.decisionRouting.decisionRevision)
    || d.status !== 'HUMAN_REQUIRED' || d.workflowStateVersion !== ack.workflowStateVersion
    || d.decisionCohort !== 'MANAGED' || d.requestCommandId !== sug.basis.requestCommandId
    || !sameUuid(d.currentNodeVisitId, packet.nodeVisitId)
    || !sameUuid(d.escalatedByPrincipalId, packet.ownerPrincipalId)
    || !isDeepStrictEqual(d.escalation?.supportingPayload?.decisionRouting,
      sug.payload.escalation.supportingPayload.decisionRouting)) return unknown
  return outcome
}

export function classifyWriteResponse(call, caseId) {
  if (!call.ok) return { kind: 'unknown', code: call.code }
  const value = call.value
  if (!plainObject(value)) return { kind: 'unknown', code: 'unverifiable_write_receipt' }
  if (value.ok === false) return { kind: 'rejected', code: safeErrorCode(value.error?.code) }
  if (value.ok !== true) return { kind: 'unknown', code: 'unverifiable_write_receipt' }
  const result = value.result
  if (!plainObject(result) || Object.keys(result).length === 0) {
    return { kind: 'unknown', code: 'unverifiable_write_receipt' }
  }
  if (result.assistanceCaseId !== undefined && !sameUuid(result.assistanceCaseId, caseId)) {
    return { kind: 'cross_case', code: 'cross_case_result' }
  }
  return { kind: 'committed', result }
}
