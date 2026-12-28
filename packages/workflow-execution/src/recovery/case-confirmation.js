import { UUID_RE } from '../attempt-identity.js'
import { isTarget } from './admission-evidence.js'

// The service returns requestCommandId and decisionCohort only in the
// current Domain Owner's projection. Visibility as requester is insufficient.
export function originalPending(detail, payload, receipt) {
  const facts = detail?.request?.supportingPayload
  const uuid = x => typeof x === 'string' && UUID_RE.test(x)
  return detail?.assistanceCaseId === receipt.assistanceCaseId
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
  let command, requester
  return async afterLookup => notify(async agentId => {
    if (!isTarget(agentId)) return false
    const view = await read(agentId, receipt.assistanceCaseId)
    const detail = view?.result
    if (view?.ok !== true || !originalPending(detail, payload, receipt)) return false
    if (command !== undefined && (command !== detail.requestCommandId || requester !== detail.requestedByPrincipalId)) return false
    const actor = await resolve(detail.requestedByPrincipalId)
    if (actor?.ok !== true || actor.result?.agentId !== poller
      || actor.result?.principalId !== detail.requestedByPrincipalId) return false
    command = detail.requestCommandId
    requester = detail.requestedByPrincipalId
    return afterLookup(agentId)
  })
}
