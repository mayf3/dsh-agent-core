/** Observe the native WEC re-entry decision. Never write the ledger, advance a clock or resubmit a request here. */
import {setTimeout as delay} from 'node:timers/promises'
import {check, digest, hash, same} from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'

export async function validateIdleTurn({attempt,engine,ledger,service,model,journal,turns,calls,retryDelayMs}) {
  const {nodeVisitId,workflowInstanceId,reconciledAtMs} = attempt
  check(attempt.state === 'NEEDS_REVIEW' && attempt.judgment === 'run_ended_no_submission' &&
    attempt.phase === 'reconciled' && attempt.generation === 1 && Number.isSafeInteger(reconciledAtMs) &&
    attempt.delivered?.requestId === attempt.attemptId && attempt.delivered.reconciliationHandle === turns[0]?.turnExecutionId &&
    attempt.delivered.messageId === turns[0].messageId && !journal.pending() && turns.length === 1 && !calls.length,
  'IDLE_UNCONFIRMED')
  const before = await service.control('verify')
  check(before.fenced === false && before.workflowInstanceId === workflowInstanceId && before.eventIds.length === 1 &&
    before.commandIds.length === 1 && before.submissionIds.length === 0 && digest(before.checkpointDigest))
  const m = model.observe()
  check(!m.busy && !m.failed && same(m.calls.map(c => c.status),['503','200']))
  const remaining = reconciledAtMs + retryDelayMs - Date.now()
  check(remaining <= retryDelayMs)
  if (remaining > 0) await delay(remaining + 1)
  const sweep = await engine.reconcileOnce()
  const after = ledger.get(nodeVisitId)
  check(same(sweep.staleReentry,[nodeVisitId]) && after.phase === 'stale_superseded' && after.state === 'SETTLED' &&
    after.judgment === 'stale_no_progress' && after.attemptId === attempt.attemptId && after.observedWorkflowStateVersion === 1 &&
    after.staleSupersededAtMs - reconciledAtMs >= retryDelayMs && !journal.pending() && !calls.length && turns.length === 1 &&
    same(m,model.observe()),'REENTRY_UNCONFIRMED')
  const fresh = await service.control('verify')
  check(fresh.workflowInstanceId === workflowInstanceId && !fresh.fenced && same(fresh.eventIds,before.eventIds) &&
    same(fresh.commandIds,before.commandIds) && !fresh.submissionIds.length && fresh.calls.length > before.calls.length &&
    same(fresh.calls.slice(0,before.calls.length),before.calls) && before.checkpointDigest !== fresh.checkpointDigest)
  return {retryDelayMs,elapsedMs:after.staleSupersededAtMs-reconciledAtMs,
    idle:attempt.judgment,decision:after.judgment,firstTurnDigest:hash(turns[0]),
    checkpointDigests:[before.checkpointDigest,digest(fresh.checkpointDigest)],
    plansBefore:1,toolsBefore:calls.length,submissionsBefore:fresh.submissionIds.length,eventsBefore:fresh.eventIds.length,
    checks:fresh.calls.length-before.calls.length}
}
