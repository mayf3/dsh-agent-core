import { judgeAttempt } from '../judgment.js'
import { originalTurn } from './original-evidence.js'
import { quiescent } from './continuation.js'

// Router mintTurnExecution and classifyHandle bind the issuing epoch and
// process generation to the handle. These handles always carry a snapshot
// when settled. Only an older opaque, stored handle can use state alone.
const issued = /^turn:([^:]+):a(\d+):g(\d+):s(\d+)$/

function originalSnapshot(attempt, handle, s) {
  const parsed = issued.exec(handle)
  return parsed !== null && parsed[1] === s.runtimeEpoch
    && parsed.slice(2).every(x => Number.isSafeInteger(Number(x)) && Number(x) > 0)
    && String(s.processGeneration) === parsed[3] && Number.isSafeInteger(s.processGeneration)
    && s.handle === handle && s.turnExecutionId === handle
    && s.agentId === attempt.delivered.agentId && s.sessionId === attempt.delivered.sessionId
    && s.callerCorrelation?.requestId === attempt.attemptId
    && s.state === 'settled' && s.recoveryState === 'settled'
    && Number.isSafeInteger(s.settledAtWallMs)
    && (s.exitObservedAt === null || Number.isSafeInteger(s.exitObservedAt))
    && (s.messageId === null || typeof s.messageId === 'string')
    && s.legacyFormat === undefined
}

// event-correlation.js produces direct and late exact turn ends at idle.
// spawn.js may also settle a late exact outcome after an observed child exit.
// In particular rpc_error_response alone does not prove that the turn stopped.
function positiveOutcome(s) {
  const direct = s.initialOutcome === null && s.lateOutcome === null
    && ['completed', 'failed'].includes(s.outcome)
  const late = s.initialOutcome === 'outcome_unknown' && s.outcome === null
    && ['late_completed', 'late_failed'].includes(s.lateOutcome)
  if (!direct && !late) return false
  const outcome = direct ? s.outcome : s.lateOutcome
  const success = outcome === 'completed' || outcome === 'late_completed'
  return s.settlementResult === outcome
    && s.outcomeEvidence === (success ? 'exact_turn_end_success' : 'exact_turn_end_failure')
    && (s.terminationEvidence === 'exact_terminal_then_idle'
      || (late && s.terminationEvidence === 'child_real_exit' && Number.isSafeInteger(s.exitObservedAt)))
}

// Compare only the bound settlement facts, excluding mutable diagnostics,
// output and audit data. Capture a value now, never a reference to a peer.
export function settlementKey(attempt, fact) {
  if (!attempt?.delivered || !originalTurn(attempt, fact) || !quiescent(fact, true)) return
  const stored = attempt.delivered.reconciliationHandle
  const handle = stored ?? fact.handle
  if (typeof handle !== 'string' || !handle.trim()) return
  const s = fact.snapshot
  if (s === undefined) {
    if (stored !== handle || issued.test(handle) || /^turn:.*:a[^:]*:g[^:]*:s/.test(handle)
      || !Object.keys(fact).every(k => k === 'state' || k === 'handle')) return
    return JSON.stringify(['legacy', handle, attempt.attemptId])
  }
  if (!originalSnapshot(attempt, handle, s) || !positiveOutcome(s)) return
  return JSON.stringify(['snapshot', handle, s.agentId, s.sessionId, s.callerCorrelation.requestId,
    s.messageId, s.settlementResult, s.outcomeEvidence, s.terminationEvidence, s.settledAtWallMs,
    s.fenceState, s.exitObservedAt])
}

export function positiveSettlement(attempt, fact) {
  return settlementKey(attempt, fact) !== undefined
}

export function outcomeCompatible(attempt, fact) {
  return fact?.state !== 'settled' || positiveSettlement(attempt, fact)
}

// The prior writer could record no submission for an exit without an
// outcome. stale_superseded replaces that label, but replay preserves
// the presence of reconciledAtMs, even at time zero. A direct ACTIVE
// stale settlement has no such event and retains its separate SRE gate.
// This additional veto never replaces quiescence or grants admission.
export function fastContinuationAllowed(attempt, query) {
  const reviewed = attempt.judgment === 'run_ended_no_submission'
    || (attempt.judgment === 'stale_no_progress' && Object.hasOwn(attempt, 'reconciledAtMs'))
  if (!reviewed) return true
  try { return positiveSettlement(attempt, query(attempt)) }
  catch { return false }
}

// Snapshot before the Workflow read and compare it again only for the
// judgment that could grant a retry. A moved visit wins independently.
export function ordinaryObservation(attempt, query, fact = query(attempt)) {
  const turnState = fact?.state
  const checked = turnState === 'settled'
  const before = checked ? settlementKey(attempt, fact) : undefined
  return {
    turnState,
    judge(settle) {
      const unknown = checked && settle?.kind === 'still_current'
        && (before === undefined || settlementKey(attempt, query(attempt)) !== before)
      return judgeAttempt(attempt, { turnState: unknown ? 'unverified' : turnState, settle })
    },
  }
}

// CTR-WAE-006. Reach the ordinary settlement judgment only through a due
// version read or an authorized fresh signal. Observe the original turn
// BEFORE obtaining Workflow evidence so an earlier read cannot be credited
// to a turn that was still running. Never revisit a terminal verdict.
export function lateSettlement(attempt, query, recordVerdict) {
  if (attempt.state !== 'ACTIVE' || attempt.phase !== 'run_delivered'
    || attempt.readback?.status !== 'pending' || attempt.readback.category !== 'version'
    || !Number.isSafeInteger(attempt.workflowStateVersionAtDispatch)
    || attempt.workflowStateVersionAtDispatch < 1) return
  const before = settlementKey(attempt, query(attempt))
  if (before === undefined) return

  // Commit the pending read first. A crash in between leaves a durable next
  // check. A concurrent read/closure/generation wins over this exact revision.
  return async (written, settle) => {
    if (!written.committed || settle?.kind !== 'still_current'
      || written.attempt.readback.lastResult !== 'still_current'
      || settlementKey(attempt, query(attempt)) !== before) return written
    const verdict = judgeAttempt(attempt, { turnState: 'settled', settle })
    return recordVerdict(attempt, verdict, written.attempt.readback.revision)
  }
}
