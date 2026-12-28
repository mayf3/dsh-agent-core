import { AGENT_ID_RE } from '../attempt-identity.js'

export function isTarget(id) {
  return typeof id === 'string' && AGENT_ID_RE.test(id)
}

// A purely local budget has no actor-dependent policy response. A remote
// budget is bound to the ACTUAL actor that read it, in both lock sections.
export function attemptPolicyFor(result, limit) {
  if (typeof result === 'boolean') return { managed: result, limit: result ? 3 : limit }
  if (typeof result?.managed !== 'boolean' || !isTarget(result.agentId)) return undefined
  return { managed: result.managed, limit: result.managed ? 3 : limit, agentId: result.agentId }
}

export function captureTarget(policyAgentId, resolution) {
  const actor = resolution?.ok === true && isTarget(resolution.agentId) ? resolution.agentId : undefined
  if (policyAgentId !== undefined && actor !== policyAgentId) {
    throw new Error('workflow-execution: target unavailable or changed before detail')
  }
  // Only an embedded, principal-scoped reader can answer without an Agent.
  // Production rejects such reads. No poller credentials are substituted.
  return actor
}

export function targetView(policyAgentId, detailAgentId, finalAgentId) {
  if (!isTarget(finalAgentId)) return 'block'
  if (policyAgentId !== undefined && (policyAgentId !== finalAgentId || detailAgentId !== finalAgentId)) {
    return 'block'
  }
  return detailAgentId === finalAgentId ? 'dispatch' : 'read_again'
}

// Only a local budget can reach the extra read. Verify the newly selected
// actor before delivery_started, never reconstruct the recorded baseline.
export async function confirmedTarget(attempt, source, agentId, readInstanceDetail, matches) {
  const action = targetView(source.policyAgentId, source.detailAgentId, agentId)
  if (action !== 'read_again') return action === 'dispatch'
  try {
    const result = await readInstanceDetail({ agentId, workflowInstanceId: attempt.workflowInstanceId })
    return result?.ok === true && matches(result.body, attempt)
      && result.body.detail.instance.workflow_state_version === attempt.preDeliveryWorkflowStateVersion
  } catch {
    return false
  }
}

// The source adapter must compare before its remote query. Also reject
// a mismatching answer at the consumer. A fixed local budget has no actor.
export async function pinnedPolicy(ledger, context, expectedReader) {
  if (!isTarget(expectedReader)) return undefined
  const policy = await ledger.attemptPolicy({ ...context, expectedReader })
  if (policy?.agentId !== undefined && policy.agentId !== expectedReader) return undefined
  return policy
}

// Even the larger budget cannot authorize a new automatic plan here.
// This can select the reader only. A policy read is still mandatory.
export function beyondBothCaps(generation, limit) {
  return generation >= Math.max(limit, attemptPolicyFor(true, limit).limit)
}
