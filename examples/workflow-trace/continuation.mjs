/** Observe the native WEC re-entry decision. Never write the ledger, advance a clock or resubmit a request here. */
import {setTimeout as delay} from 'node:timers/promises'
import {check, digest, hash, same} from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'

export async function validateIdleTurn({attempt,engine,ledger,service,model,core,turns,calls,retryDelayMs}) {
  const {journal} = core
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
  const captured = core.observe()
  const wal = captured.events.filter(e => e.kind === 'EXECUTION').map(e => e.native)
  const plans = wal.filter(e => e.eventType === 'attempt_planned')
  const results = captured.events.filter(e => e.kind === 'ROUTER' && e.stage === 'RESULT')
  check(!captured.closed && captured.pending === 0 && captured.root[2] === workflowInstanceId &&
    wal.every(e => e.nodeVisitId === nodeVisitId) && same(wal.map(e => e.eventType),
      ['attempt_planned','delivery_started','run_delivered','reconciled','stale_superseded']) &&
    plans.length === 1 && plans[0].attemptId === attempt.attemptId &&
    results.length === 1 && results[0].native.turnExecutionId === turns[0].turnExecutionId &&
    results[0].native.attemptId === attempt.attemptId && !captured.events.some(e => e.kind === 'BROKER'))
  return {retryDelayMs,elapsedMs:after.staleSupersededAtMs-reconciledAtMs,
    idle:attempt.judgment,decision:after.judgment,firstTurnDigest:hash(turns[0]),
    checkpointDigests:[before.checkpointDigest,digest(fresh.checkpointDigest)],
    prefixDigest:hash(captured.events),plansBefore:plans.length,toolsBefore:calls.length,
    submissionsBefore:fresh.submissionIds.length,eventsBefore:fresh.eventIds.length,
    checks:fresh.calls.length-before.calls.length}
}

// This public projection contains no application IDs or message content.
// Partition the independent transport observations at native turn boundaries.
export function attemptHistory({frozen,local,harnessCheckpoint,continuation}) {
  const plans = frozen.events.filter(e => e.kind === 'EXECUTION' && e.native.eventType === 'attempt_planned')
  const results = frozen.events.filter(e => e.kind === 'ROUTER' && e.stage === 'RESULT')
  const prefix = frozen.events.findIndex(e => e.kind === 'EXECUTION' && e.native.eventType === 'stale_superseded')
  check(prefix >= 0 && hash(frozen.events.slice(0,prefix+1)) === continuation.prefixDigest &&
    plans.length === results.length && results.length === local.prompts.length)
  const transport = [...local.model]
  const history = []
  for (const [index,stream] of harnessCheckpoint.streams.entries()) {
    const {objects,agentId,trajectoryEpoch} = stream
    const starts = objects.flatMap((o,i) => o.kind === 'TRANSFER' && o.stage === 'RECEIVE' ? [i] : [])
    for (const [t,offset] of starts.entries()) {
      const {attemptId,generation} = plans[history.length].native
      const {turnExecutionId,messageId} = local.prompts[history.length]
      const id = results[history.length].native
      check(id.turnExecutionId === turnExecutionId && id.attemptId === attemptId &&
        id.agentId === agentId && id.messageId === messageId && id.trajectoryEpoch === trajectoryEpoch)
      const part = objects.slice(offset,starts[t+1])
      const count = part.filter(o => o.kind === 'MODEL' && o.stage === 'PREPARE').length
      const modelStatus = transport.splice(0,count).map(r => r.status)
      const tools = local.broker.filter(c => c.turnExecutionId === turnExecutionId).length
      check(modelStatus.length === count && count && tools === part.filter(o => o.kind === 'TRANSFER' && o.stage === 'SEND').length)
      history.push({agentOrdinal:index+1,turn:t+1,generation,tools,modelStatus})
    }
  }
  check(!transport.length && history.length === plans.length)
  return history
}
