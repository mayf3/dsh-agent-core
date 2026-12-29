// CTR-OF-007 / paired ADH-007. Only the top-level work-order reference
// has this meaning. Never pass it on as evidence about business execution.
import { isCanonicalUuid } from '../owner-assistance-followup-contract.js'

export function workOrderDisposition(classification, disposition, detail) {
  if (!disposition || typeof disposition !== 'object' || Array.isArray(disposition)
    || !Object.hasOwn(disposition, 'originalOperationRef')) return disposition
  const { originalOperationRef, ...rest } = disposition
  const kind = classification === 'TECHNICAL' ? ['TECHNICAL', 'REPAIR'].includes(rest.kind)
    : classification === 'EFFECT_UNKNOWN' && rest.kind === classification
  if (!kind || !isCanonicalUuid(detail?.requestCommandId) || originalOperationRef !== detail.requestCommandId
    || !isCanonicalUuid(detail.assistanceCaseId)
    || rest.sourceAuthorityRef !== 'case:' + detail.assistanceCaseId || !isCanonicalUuid(rest.responsiblePrincipalId)) {
    return disposition // Normal proof-impersonation guard must reject it.
  }
  // Svc names the case and command via these two refs, not duplicate IDs.
  // Fill absent aliases on the internal view only. Never repair a conflict.
  for (const key of ['assistanceCaseId', 'requestCommandId']) {
    if (classification === 'TECHNICAL' && !Object.hasOwn(rest, key)) rest[key] = detail[key]
    if (rest[key] !== detail[key]) return disposition
  }
  return rest
}

// Validate the native offer before projecting anything. A receipt is only
// available after the actual named recipient accepts the current revision.
export function pendingTechnicalOffer(row, detail) {
  const owner = detail.ownerFollowup?.ownerPrincipalId
  const projected = workOrderDisposition(row.classification, row.disposition, detail)
  return row.classification === 'TECHNICAL' && row.custodyState === 'PENDING_HANDOFF'
    && detail.decisionCohort === 'MANAGED' && detail.status === 'OWNER_PENDING'
    && isCanonicalUuid(owner) && row.disposition?.responsiblePrincipalId === owner
    && projected !== row.disposition && isCanonicalUuid(row.domainId) && row.domainId === detail.domainId
    && row.workflowInstanceId === detail.workflowInstanceId && row.nodeVisitId === detail.nodeVisitId
    && row.nodeVisitId === detail.currentNodeVisitId && row.assistanceCaseId === detail.assistanceCaseId
    && Number.isSafeInteger(row.decisionRevision) && row.decisionRevision > 0
    && row.custodyResponsiblePrincipalId === null && row.custodyReceiptRef === null
    && row.questionDraft === null && row.questionDraftDigest === null
    && !['error','ok','custody','routing','decisionRouting'].some(key => Object.hasOwn(row, key))
    && Array.isArray(row.evidenceRefs) && row.evidenceRefs.length > 0
    && row.evidenceRefs.every(e => e !== null && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length)
    ? projected : undefined
}
