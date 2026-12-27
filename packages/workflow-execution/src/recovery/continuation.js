// WEC1-008 and SRE-002. A fresh authorization is distinct from automatic
// credit. Neither branch may consume a generation through a known live fence.
export function quiescent(result, owner = false) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return false
  const known = owner ? ['settled'] : ['settled', 'evicted', 'restart_lost', 'never_existed']
  if (!known.includes(result.state)) return false
  const s = result.snapshot
  if (s === undefined) return true // legacy state-only receipt
  if (s === null || typeof s !== 'object' || Array.isArray(s)) return false
  if (s.state !== undefined && s.state !== result.state) return false
  return ['none', 'armed', 'cleared'].includes(s.fenceState ?? 'none')
    && [null, 'settled'].includes(s.recoveryState ?? null)
}

// The pre-plan version is NOT used as the dispatch baseline. When both
// facts exist their disagreement rules out inferred inactivity: an assignee
// may have requested help inside the delivery window. Old missing pre-plan
// fields keep their original SRE treatment, without granting Owner power.
export function stableDispatch(previous) {
  const at = previous.workflowStateVersionAtDispatch
  const before = previous.preDeliveryWorkflowStateVersion
  return Number.isSafeInteger(at) && at > 0 && (before === undefined || before === at)
}

export function staleCreditAt(previous, version) {
  return previous?.judgment === 'stale_no_progress'
    && previous.retryReason !== 'owner_assistance_resolved'
    && stableDispatch(previous) && previous.workflowStateVersionAtDispatch === version
    && previous.observedWorkflowStateVersion === version
}

// A managed visit at its cap might also be eligible to request proof of
// Owner resolution. That eligibility is not proof of unchanged business state.
export function mayEscalatePriorStale(previous) {
  return previous?.state === 'SETTLED' && previous.escalation === undefined
    && previous.readback?.status !== 'pending'
    && staleCreditAt(previous, previous.workflowStateVersionAtDispatch)
}
