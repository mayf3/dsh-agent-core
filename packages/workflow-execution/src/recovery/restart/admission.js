// CTR-CWER-003. Compare stable positive facts, not mutable diagnostics,
// assistant output or just a Router state label. In particular a reservation
// can survive a proven zero-byte failure as a settled, unadmitted turn.
const text = s => typeof s === 'string' && s.trim() !== ''
const pos = n => Number.isSafeInteger(n) && n > 0
const issued = /^turn:([^:]+):a([1-9]\d*):g([1-9]\d*):s([1-9]\d*)$/

function compatible(s) {
  const direct = s.initialOutcome === null && s.initialSource === null
  const late = s.initialOutcome === 'outcome_unknown' && s.outcome === null
    && text(s.initialSource) && !['rpc_error_response', 'not_admitted', 'pre_write_capacity_rejection',
      'prompt_write_not_attempted', 'proven_zero_byte_rejection'].includes(s.initialSource)
  if (s.state === 'pending') {
    return s.settlementResult === null && s.lateOutcome === null && s.outcome === null
      && s.outcomeEvidence === null && s.terminationEvidence === null && s.settledAtWallMs === null
      && ((direct && s.recoveryState === 'reserved' && s.fenceState === 'armed')
        || (late && s.recoveryState === 'pending_unknown' && s.fenceState === 'active'))
  }
  if (s.state !== 'settled' || s.recoveryState !== 'settled' || !Number.isSafeInteger(s.settledAtWallMs)
    || !['armed', 'cleared'].includes(s.fenceState)) return false
  const result = s.settlementResult
  if (late && result === 'terminated_without_outcome') {
    return s.lateOutcome === result && s.outcomeEvidence === null &&
      ['child_real_exit', 'exact_started_then_idle', 'exact_terminal_then_idle', 'restart_quiescence_proven']
        .includes(s.terminationEvidence)
  }
  if (!(direct && s.lateOutcome === null && ['completed', 'failed'].includes(result) && s.outcome === result)
    && !(late && ['late_completed', 'late_failed'].includes(result) && s.lateOutcome === result)) return false
  const success = result === 'completed' || result === 'late_completed'
  return s.outcomeEvidence === (success ? 'exact_turn_end_success' : 'exact_turn_end_failure')
    && (s.terminationEvidence === 'exact_terminal_then_idle'
      || (late && s.terminationEvidence === 'child_real_exit' && Number.isSafeInteger(s.exitObservedAt)))
}

function sample(fact, handle, requestId, owner, digest) {
  const s = fact?.snapshot
  if (!s || typeof s !== 'object' || Array.isArray(s) || s.state !== fact.state
    || (fact.handle !== undefined && fact.handle !== handle) || s.handle !== handle
    || s.turnExecutionId !== handle || s.sessionId !== 'main' || s.agentId !== owner
    || s.callerCorrelation?.requestId !== requestId || Object.keys(s.callerCorrelation).length !== 1
    || s.ingressCorrelation !== null || s.legacyFormat !== undefined || s.failureReason !== null
    || s.deliveryOriginDigest !== digest || !text(s.messageId) || !text(s.promptRequestId)
    || s.admitted === false || s.promptWriteAttempted === false
    || [s, fact].some(row => row.requestAdmission !== undefined || row.admission !== undefined
      || row.accepted !== undefined || row.rejected !== undefined)
    || !compatible(s)) return
  const parts = issued.exec(handle)
  const prompt = /^req-([1-9]\d*)-([1-9]\d*)$/.exec(s.promptRequestId)
  if (!parts || parts[1] !== s.runtimeEpoch || !parts.slice(2).every(n => pos(Number(n)))
    || Number(parts[3]) !== s.processGeneration || !prompt
    || prompt[1] !== parts[3] || !pos(Number(prompt[2]))) return
  return JSON.stringify([s.handle, s.runtimeEpoch, s.processGeneration, s.agentId, s.sessionId, requestId,
    s.deliveryOriginDigest, s.promptRequestId, s.messageId, s.state, s.recoveryState, s.fenceState,
    s.initialOutcome, s.initialSource, s.outcome, s.lateOutcome, s.settlementResult,
    s.outcomeEvidence, s.terminationEvidence, s.settledAtWallMs])
}

export async function hasAdmission(router, assistanceCaseId, owner, expectedDigest, ready = () => true) {
  try {
    const requestId = 'wfassist-' + assistanceCaseId
    if (!ready()) return false
    const hit = await router.resolveCallerCorrelation({ requestId })
    const handle = hit?.handle
    if (!text(handle)) return false
    const digest = expectedDigest(handle)
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return false
    const first = sample(hit, handle, requestId, owner, digest)
    if (!first || !ready()) return false
    const second = await router.getTurnReconciliation(handle)
    return ready() && first === sample(second, handle, requestId, owner, digest)
  } catch { return false }
}
