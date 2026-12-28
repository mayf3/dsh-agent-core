import { UUID_RE } from '../attempt-identity.js'
import { isTarget } from './admission-evidence.js'

// Accepted Svc AssistanceCaseView. An extension could change the
// meaning of access or closure. Defer confirmation until it is understood.
const fields = new Set([
  'ownerObligation', 'ownerFollowup', 'ownerFollowupGap', 'governanceBinding',
  'governanceTerminalProof', 'prerequisiteReadiness', 'requestCommandId', 'decisionCohort',
  'assistanceCaseId', 'workflowInstanceId', 'nodeVisitId', 'status', 'domainId', 'definitionKey',
  'node', 'requestedByPrincipalId', 'request', 'workflowStateVersion', 'currentNodeVisitId', 'createdAt',
  'escalatedByPrincipalId', 'escalation', 'resolvedByPrincipalId', 'resolution', 'escalatedAt', 'resolvedAt', 'voidedAt',
])
const closure = ['escalatedByPrincipalId', 'escalation', 'resolvedByPrincipalId', 'resolution',
  'escalatedAt', 'resolvedAt', 'voidedAt']

// The service returns requestCommandId and decisionCohort only in the
// current Domain Owner's projection. Visibility as requester is insufficient.
export function originalPending(detail, payload, receipt) {
  const facts = detail?.request?.supportingPayload
  const uuid = x => typeof x === 'string' && UUID_RE.test(x)
  return detail?.assistanceCaseId === receipt.assistanceCaseId
    && Object.keys(detail).every(k => fields.has(k)) && closure.every(k => detail[k] === null)
    && detail.ownerFollowupGap === undefined
    && (detail.ownerFollowup === undefined || detail.ownerFollowup?.ownerPrincipalId === receipt.ownerPrincipalId)
    && detail.workflowInstanceId === payload.workflowInstanceId
    && detail.nodeVisitId === payload.nodeVisitId && detail.currentNodeVisitId === payload.nodeVisitId
    && detail.status === 'OWNER_PENDING' && detail.workflowStateVersion === receipt.workflowStateVersion
    && uuid(detail.requestCommandId) && uuid(detail.requestedByPrincipalId)
    && ['LEGACY', 'MANAGED', 'UNKNOWN'].includes(detail.decisionCohort)
    && facts?.source === 'execution_policy' && facts.reason === 'ATTEMPTS_EXHAUSTED'
    && facts.attemptCount === payload.attemptCount && facts.lastAttemptId === payload.lastAttemptId
    && facts.dispatchIntentId === payload.dispatchIntentId
}

// This closure has no capability to open a case. Its only dispatch is
// through the same Router correlation gate as the first notification.
export function bindCaseConfirmation({ payload, receipt, read, resolve, poller, notify }) {
  let pinned
  async function inspect(agentId) {
    if (!isTarget(agentId)) return
    const view = await read(agentId, receipt.assistanceCaseId)
    const detail = view?.result
    if (view?.ok !== true || !originalPending(detail, payload, receipt)) return
    if (pinned && (agentId !== pinned.agentId || detail.requestCommandId !== pinned.command
      || detail.requestedByPrincipalId !== pinned.requester || detail.decisionCohort !== pinned.cohort)) return
    return detail
  }
  const confirm = async agentId => !!pinned && !!await inspect(agentId)
  async function resume(afterLookup) {
    return notify(async agentId => {
      const detail = await inspect(agentId)
      if (!detail) return false
      const actor = await resolve(detail.requestedByPrincipalId)
      if (actor?.ok !== true || actor.result?.agentId !== poller
        || actor.result?.principalId !== detail.requestedByPrincipalId) return false
      pinned ??= { agentId, command: detail.requestCommandId, requester: detail.requestedByPrincipalId,
        cohort: detail.decisionCohort }
      // Authority can change during the poller and Visit lookups without
      // changing the instance version. Read the Owner view last.
      return await afterLookup(agentId) === true && confirm(agentId)
    })
  }
  return Object.freeze({ resume, confirm })
}
