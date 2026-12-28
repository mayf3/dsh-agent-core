import { AGENT_ID_RE } from '../attempt-identity.js'

const identifier = value => typeof value === 'string' && value.trim().length > 0

// Only live admissions use this stricter check. The existing replay domain
// is unchanged. A malformed receipt leaves the write-ahead fence intact.
export function validateRunReceipt({ agentId, sessionId, reconciliationHandle, messageId, workflowStateVersionAtDispatch }) {
  if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)
    || !identifier(sessionId)
    || (reconciliationHandle !== undefined && !identifier(reconciliationHandle))
    || (messageId !== undefined && !identifier(messageId))) {
    throw new TypeError('workflow-execution: invalid run delivery identifiers')
  }
  if (workflowStateVersionAtDispatch !== undefined
    && (!Number.isSafeInteger(workflowStateVersionAtDispatch) || workflowStateVersionAtDispatch < 1)) {
    throw new TypeError('workflow-execution: workflowStateVersionAtDispatch must be a positive safe integer')
  }
}

// All call sites supply the identity that was observed before the read.
// Visibility proves movement only inside the original workflow. A moved
// visit may have another owner, while the original visit cannot change it.
function sameId(left, right) {
  return typeof left === 'string' && typeof right === 'string' && left.toLowerCase() === right.toLowerCase()
}

// Workflow provenance belongs to the durable request and is never
// constructed from model output or from a new due-page item.
export function provenanceFor({ workflowInstanceId, nodeVisitId, attemptId }) {
  return Object.freeze({ kind: 'workflow_execution', workflowInstanceId, nodeVisitId, attemptId })
}

export function originalDetail(body, identity) {
  const d = body?.detail
  if (!sameId(d?.instance?.workflow_instance_id, identity.workflowInstanceId)) return false
  if (body.visibility === 'historical_participant' && sameId(d.current_node_visit_id, identity.nodeVisitId)) return false
  const visit = d.current_visit
  if (visit === undefined || visit === null) return true
  if (typeof visit !== 'object' || Array.isArray(visit)) return false
  if (visit.workflow_instance_id !== undefined && !sameId(visit.workflow_instance_id, identity.workflowInstanceId)) return false
  if (visit.node_visit_id !== undefined && !sameId(visit.node_visit_id, d.current_node_visit_id)) return false
  if (sameId(d.current_node_visit_id, identity.nodeVisitId)
    && visit.assignee_principal_id !== undefined && !sameId(visit.assignee_principal_id, identity.ownerPrincipalId)) return false
  return true
}

// Public receipt retries return the current fact without appending. The
// admission callback uses the stricter fresh-write path and cannot silently
// succeed on a conflict. Local timestamps are not part of Router linkage.
export function priorDelivery(current, receipt) {
  if (current?.state !== 'ACTIVE' || !current.delivered) return
  const fields = ['requestId', 'agentId', 'sessionId', 'reconciliationHandle', 'messageId']
  const exact = receipt.requestId === current.attemptId
    && fields.every(name => receipt[name] === current.delivered[name])
    && receipt.workflowStateVersionAtDispatch === current.workflowStateVersionAtDispatch
  return { committed: false, cause: exact ? 'duplicate_delivery' : 'delivery_identity_conflict',
    attempt: { ...current } }
}

const matches = (expected, value) => value === undefined || value === expected
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// Legacy handle lookups can return only a state. When a peer supplies
// evidence it must agree with the delivered linkage, including the caller
// namespace. A scheduler occurrence is never this workflow request.
export function originalTurn(attempt, result) {
  const d = attempt.delivered
  if (!d || d.requestId !== attempt.attemptId || !record(result)) return false
  const s = result.snapshot
  const handle = d.reconciliationHandle ?? result.handle
  if (!matches(handle, result.handle)) return false
  if (s === undefined) return true
  if (!record(s) || !matches(result.state, s.state)
    || !matches(handle, s.handle) || !matches(handle, s.turnExecutionId)
    || !matches(d.agentId, s.agentId) || !matches(d.sessionId, s.sessionId)
    || (d.messageId !== undefined && !matches(d.messageId, s.messageId))) return false
  const caller = s.callerCorrelation
  return caller == null || (record(caller) && caller.requestId === d.requestId
    && caller.occurrenceId === undefined && caller.runId === undefined)
}
