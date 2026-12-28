import { attemptIdFor, UUID_RE } from '../attempt-identity.js'
import { isTarget } from './admission-evidence.js'
import { mayEscalatePriorStale, stableDispatch } from './continuation.js'

// WEC1-004/005/008. An obligation to investigate is not a new permit.
// In particular a consumed, one-shot case is not automatic retry credit.
export function reviewDuty(a) {
  if (a?.state !== 'NEEDS_REVIEW') return 'outside'
  if (a.escalation !== undefined) return 'notified'
  if (a.judgment !== 'run_ended_no_submission') return 'check'
  return a.retryReason === 'owner_assistance_resolved' ? 'freshCase' : 'verifyRetry'
}

function exact(a) {
  const n = a.generation
  return Number.isSafeInteger(n) && n > 0 && n === a.dispatchCount
    && [a.workflowInstanceId, a.nodeVisitId, a.dispatchIntentId, a.ownerPrincipalId]
      .every(id => typeof id === 'string' && UUID_RE.test(id))
    && a.attemptId === attemptIdFor(a.nodeVisitId, n)
    && (n === 1 ? a.previousAttemptId === undefined : a.previousAttemptId === attemptIdFor(a.nodeVisitId, n - 1))
    && isTarget(a.delivered?.agentId) && a.delivered.requestId === a.attemptId
}

// A retained sample from an earlier revision must not masquerade as the
// last read. A late read can confirm, but cannot create a dispatch baseline.
export function observedReview(a) {
  const r = a?.readback
  const sample = r?.observationBaseline
  return reviewDuty(a) === 'check' && a.phase === 'reconciled'
    && a.judgment === 'settle_check_unavailable' && exact(a)
    && r?.category === 'settlement' && r.status === 'pending'
    && r.businessOutcome === 'UNKNOWN' && r.lastResult === 'still_current'
    && r.reason === 'unfinished_visit_recheck' && r.failures === 0
    && Number.isSafeInteger(r.revision) && r.revision > 0
    && Number.isSafeInteger(r.observedAtMs) && r.observedAtMs >= a.reconciledAtMs
    && sample?.kind === 'late_current_read' && sample.source === 'target_agent_instance_detail'
    && sample.observedAtMs === r.observedAtMs && stableDispatch(a)
    && sample.version === a.workflowStateVersionAtDispatch
}

export function handoffSource(a) {
  if (!a || a.escalation !== undefined || !exact(a) || !stableDispatch(a)) return
  if (observedReview(a)) return 'readDebt'
  if (a.readback?.status === 'pending') return
  if (a.phase === 'stale_superseded' && mayEscalatePriorStale(a)) return 'stale'
  if (a.phase === 'reconciled' && reviewDuty(a) === 'verifyRetry') return 'ended'
}

// Only an existing receipt can cross the revision boundary after Svc
// opens the case. All identifying facts of the issued attempt stay fixed.
export function sameIssuedAttempt(current, previous) {
  return handoffSource(previous) !== undefined && !!current && current.escalation === undefined
    && exact(current) && stableDispatch(current)
    && current.phase === previous.phase && current.state === previous.state && current.judgment === previous.judgment
    && current.retryReason === previous.retryReason && current.reconciledAtMs === previous.reconciledAtMs
    && current.delivered.atMs === previous.delivered.atMs
    && current.preDeliveryWorkflowStateVersion === previous.preDeliveryWorkflowStateVersion
    && current.attemptId === previous.attemptId && current.generation === previous.generation
    && current.workflowInstanceId === previous.workflowInstanceId && current.nodeVisitId === previous.nodeVisitId
    && current.dispatchIntentId === previous.dispatchIntentId && current.ownerPrincipalId === previous.ownerPrincipalId
    && current.delivered.agentId === previous.delivered.agentId
    && current.delivered.sessionId === previous.delivered.sessionId
    && current.delivered.reconciliationHandle === previous.delivered.reconciliationHandle
    && current.workflowStateVersionAtDispatch === previous.workflowStateVersionAtDispatch
    && (current.readback?.revision ?? 0) >= (previous.readback?.revision ?? 0)
}

export function sameHandoff(current, previous, issued) {
  return sameIssuedAttempt(current, issued ?? previous)
    && (issued ? sameIssuedAttempt(previous, issued) : handoffSource(current) === handoffSource(previous))
    && current.readback?.revision === previous.readback?.revision
    && current.readback?.observedAtMs === previous.readback?.observedAtMs
}

export function currentLimit(a, policy, target) {
  return typeof policy?.managed === 'boolean' && (!policy.managed || handoffSource(a) !== 'readDebt')
    && policy.limit === a.generation
    && target?.ok === true && target.agentId === a.delivered.agentId
    && (policy.agentId === undefined || policy.agentId === target.agentId)
}

// Called at the last local read fence. All evidence comes from the
// consumer itself. No API accepts a verdict or policy from the Agent.
export function mayNotify(a, { consumer, policy, target, active, unlocked, latest }) {
  return consumer === 'ordinary' && handoffSource(a) === 'readDebt' && sameHandoff(latest, a)
    && currentLimit(a, policy, target) && active === true && unlocked === true
}

// The gateway received a response on this exact call. An existing-case
// projection is not evidence of the origin or current status of that case.
export function newReviewCase(a, response) {
  return response?.escalated === true && Number.isSafeInteger(response.workflowStateVersion)
    && response.workflowStateVersion === a.workflowStateVersionAtDispatch + 1
    && Number.isSafeInteger(response.eventSequence) && response.eventSequence > 0
    && [response.assistanceCaseId, response.ownerPrincipalId]
      .every(id => typeof id === 'string' && UUID_RE.test(id))
}

export function reviewAdmission(receipt, result) {
  return receipt !== undefined && result?.ok === true && isTarget(result.ownerAgentId)
    && receipt.assistanceCaseId === result.assistanceCaseId && receipt.ownerPrincipalId === result.ownerPrincipalId
    && result.requestId === 'wfassist-' + receipt.assistanceCaseId.toLowerCase()
}
