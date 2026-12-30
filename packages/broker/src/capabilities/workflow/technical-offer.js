// CTR-OF-001/002/007. A request to prepare the current Owner's proposal
// is neither a custody receipt nor evidence about any business execution.
import { isDeepStrictEqual } from 'node:util'
import { TRANSPORT_ERRORS } from '../../transport/errors.js'
import { decisionRoutingErrorList } from './assistance-followup.js'
import { authErrors } from './definition-authoring.js'

const uuid = value => typeof value === 'string'
  && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
  && !/^(0{8}(-0+){4}|f{8}(-f+){4})$/.test(value)
const object = value => !!value && typeof value === 'object' && !Array.isArray(value)
const nonblank = value => typeof value === 'string' && value.trim().length > 0
const refusal = (code, detail) => ({ ok: false, error: { code, detail } })
const missing = () => refusal('custody_evidence_incomplete',
  'Reconcile the original command, current assignment and evidence in owner_inbox. No offer was sent.')
const conflict = () => refusal('custody_conflict',
  'Check the current revision, holder and original receipt. Do not submit a replacement on an unknown outcome.')

// Read failures are not evidence against a claim. Preserve only declared
// error codes and a well-formed numeric status, never upstream free text.
const errors = new Set([...decisionRoutingErrorList, 'assistance_case_not_found_or_not_visible',
  ...[...TRANSPORT_ERRORS, ...authErrors].map(row => row.code)])
function failedRead(reply) {
  const { code, status } = reply?.error ?? {}
  const error = { code: errors.has(code) ? code : 'unavailable' }
  if (Number.isInteger(status) && status >= 400 && status <= 599) error.status = status
  return { ok: false, error }
}

function assignedTo(reply, d, target) {
  const detail = reply?.result?.detail
  const { instance: i, current_visit: v } = detail ?? {}
  return uuid(target) && reply.result?.visibility === 'full'
    && i?.workflow_instance_id === d.workflowInstanceId && i.domain_id === d.domainId
    && i.workflow_state_version === d.workflowStateVersion && i.domain_enabled === true
    && i.cancelled === false && i.archived_at === null && i.is_terminal === false
    && detail.current_node_visit_id === d.nodeVisitId && v?.node_visit_id === d.nodeVisitId
    && v.workflow_instance_id === d.workflowInstanceId && v.assignee_principal_id === target
}

function validBasis(d, a) {
  return d?.assistanceCaseId === a.assistanceCaseId && d.decisionCohort === 'MANAGED'
    && d.status === 'OWNER_PENDING' && d.nodeVisitId === d.currentNodeVisitId
    && d.workflowStateVersion === a.expectedWorkflowStateVersion
    && [d.workflowInstanceId, d.domainId, d.nodeVisitId, d.requestCommandId, d.requestedByPrincipalId].every(uuid)
    && !d.governanceBinding && !d.ownerObligation && !d.governanceTerminalProof
    && (d.ownerFollowupGap === undefined || (d.ownerFollowupGap?.kind === 'NO_DISPOSITION'
      && d.ownerFollowupGap.nextAction === 'REVIEW_OR_BIND'))
}

function latestAgrees(reply, d, args, explicitOwner) {
  const previous = args.expectedDecisionRevision
  if (reply?.ok === false) {
    return previous === 0 && reply.error?.code === 'decision_routing_not_found' && reply.result === undefined
  }
  const r = reply?.result
  if (reply?.ok !== true || !object(r) || r.classification !== 'TECHNICAL'
    || r.questionDraft !== null || r.questionDraftDigest !== null
    || !Number.isSafeInteger(r.decisionRevision) || r.decisionRevision < 1
    || ['domainId', 'workflowInstanceId', 'nodeVisitId', 'assistanceCaseId'].some(k => r[k] !== d[k])) return false
  // A match permits the service to check the original caller/key/body. The
  // GET alone never certifies a previous PUT, including after a lost reply.
  if (r.decisionRevision === previous + 1) {
    return isDeepStrictEqual(r.disposition, args.disposition)
      && isDeepStrictEqual(r.evidenceRefs, args.evidenceRefs)
  }
  if (r.decisionRevision !== previous || r.custodyState !== 'PENDING_HANDOFF'
    || r.custodyResponsiblePrincipalId !== null || r.custodyReceiptRef !== null
    || !object(r.disposition)) return false
  // A shorthand intent cannot displace a named offer. An explicit new
  // Owner self-offer may renew a fully bound, still unaccepted revision.
  const prior = r.disposition
  if (Object.keys(prior).length === 2 && nonblank(prior.reason)
    && (nonblank(prior.status) || nonblank(prior.type))) return true
  return explicitOwner && uuid(prior.responsiblePrincipalId)
    && ['TECHNICAL', 'REPAIR'].includes(prior.kind)
    && prior.originalOperationRef === d.requestCommandId
    && [d.assistanceCaseId, 'case:' + d.assistanceCaseId].includes(prior.sourceAuthorityRef)
    && prior.releaseConditionRef === args.disposition.releaseConditionRef
    && Object.keys(prior).every(key => Object.hasOwn(args.disposition, key))
}

export async function prepareTechnicalOffer(args, executeRead) {
  const lookup = async call => {
    try { return await executeRead(call) }
    catch { return refusal('transport_failure', 'The current source could not be read.') }
  }
  const { assistanceCaseId, expectedWorkflowStateVersion: version, expectedDecisionRevision: revision,
    disposition: proposed, evidenceRefs } = args
  if (!uuid(assistanceCaseId) || !Number.isSafeInteger(version) || version < 1
    || !Number.isSafeInteger(revision) || revision < 0 || !object(proposed)
    || !['TECHNICAL', 'REPAIR'].includes(proposed.kind)
    || !Array.isArray(evidenceRefs) || !evidenceRefs.length
    || !evidenceRefs.every(ref => object(ref) && nonblank(ref.sourceType) && nonblank(ref.id))) {
    return refusal('invalid_arguments', 'Supply verified top-level evidenceRefs, each with nonblank sourceType and id. For self-intake use exactly {kind:"REPAIR"} without other fields. Do not invent evidence.')
  }
  const selfOffer = proposed.kind === 'REPAIR' && Object.keys(proposed).length === 1
  const read = operation => lookup({ capabilityId: 'workflow_assistance_read', operation, args: { assistanceCaseId } })
  const detail = await read('detail')
  const d = detail?.result
  if (detail?.ok !== true) return failedRead(detail)
  if (!validBasis(d, args)) return missing()
  // Svc authenticates the same caller, supplies the current enabled Owner
  // and rechecks that caller's actual role in the publication transaction.
  const owner = await lookup({ capabilityId: 'workflow_domain_admin', operation: 'get_owner',
    args: { domainId: d.domainId } })
  const id = owner?.result?.ownerPrincipalId
  if (owner?.ok !== true) return failedRead(owner)
  if (owner.result?.domainId !== d.domainId || owner.result.ownerEnabled !== true
    || !uuid(id) || (d.ownerFollowup !== undefined && d.ownerFollowup?.ownerPrincipalId !== id)) return missing()
  const target = selfOffer ? id : proposed.responsiblePrincipalId
  if (target !== id) {
    if (!uuid(target)) return missing()
    const assignment = await lookup({ capabilityId: 'workflow_instance_detail', operation: 'read',
      args: { workflowInstanceId: d.workflowInstanceId } })
    if (assignment?.ok !== true) return failedRead(assignment)
    if (!assignedTo(assignment, d, target)) return missing()
  }
  const disposition = {
    kind: selfOffer ? 'TECHNICAL' : proposed.kind, responsiblePrincipalId: target,
    sourceAuthorityRef: 'case:' + assistanceCaseId, originalOperationRef: d.requestCommandId,
  }
  if (!selfOffer) {
    // Preserve a previously prepared native request byte-for-byte at the
    // field level. Never fix conflicting or partially supplied coordinates.
    const release = proposed.releaseConditionRef
    if (release !== undefined) {
      if (!nonblank(release) || release !== d.request?.supportingPayload?.releaseConditionRef) return missing()
      disposition.releaseConditionRef = release
    }
    if (!isDeepStrictEqual(proposed, disposition)) return missing()
  }
  const prepared = { ...args, disposition }
  const latest = await read('decision_routing')
  if (latest?.ok !== true && latest?.error?.code !== 'decision_routing_not_found') return failedRead(latest)
  if (!latestAgrees(latest, d, prepared, !selfOffer && target === id)) return conflict()
  return { ok: true, args: prepared }
}
