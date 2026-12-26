import { createHash } from 'node:crypto'
import { applyLedgerEvent } from '../../../workflow-execution/src/ledger-events.js'
import { attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
import { array, check, hashBytes, same, uuid } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

/** Replay the owner's WAL with the owning reducer. Keep every generation and
 * every observation separately. Never reconstruct a delivery from a plan. */
export function replay(rows, expected, workflowInstanceId) {
  const digest = createHash('sha256')
  array(rows, expected.lines.length)
  const visits = new Map()
  const all = new Map()
  for (const [i,{ bytes, native }] of rows.entries()) {
    check(bytes.at(-1) === 10 && bytes.indexOf(10) === bytes.length - 1 && hashBytes(bytes) === expected.lines[i],
      'DIGEST_MISMATCH')
    digest.update(bytes)
    const e = JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(bytes))
    const { kind, nodeVisitId } = e
    check(e.workflowInstanceId === workflowInstanceId && native.eventType === kind && uuid(nodeVisitId) === native.nodeVisitId)
    for (const key of ['agentId','requestId','sessionId','reconciliationHandle','messageId','ownerPrincipalId',
      'dispatchIntentId','attemptId']) check(e[key] === native[key], 'ATTEMPT_MISMATCH')
    const previous = visits.get(nodeVisitId)
    if (kind === 'attempt_planned') {
      const generation = Object.hasOwn(e,'generation') ? e.generation : 1
      check(generation === (previous?.generation ?? 0) + 1 && String(generation) === native.generation &&
        e.attemptId === attemptIdFor(nodeVisitId,generation) && !all.has(e.attemptId), 'ATTEMPT_MISMATCH')
      all.set(e.attemptId, { plan:e, generation, rows:[] })
    } else {
      check(previous && (e.expectedAttemptId === undefined || e.expectedAttemptId === previous.attemptId) &&
        (e.expectedGeneration === undefined || e.expectedGeneration === previous.generation) &&
        (e.generation === undefined || String(e.generation) === native.generation && e.generation === previous.generation),
      'ATTEMPT_MISMATCH')
      if (kind === 'run_delivered') {
        check(previous.phase === 'delivery_started' && previous.attemptId === e.requestId, 'ATTEMPT_MISMATCH')
      }
    }
    applyLedgerEvent(visits,e)
    const state = visits.get(nodeVisitId)
    const item = all.get(state.attemptId)
    check(item && item.generation === state.generation && item.plan.nodeVisitId === state.nodeVisitId, 'ATTEMPT_MISMATCH')
    item.rows.push(e)
    item.last = state
  }
  check(digest.digest('hex') === expected.digest, 'DIGEST_MISMATCH')
  return all
}

function admitted(item,job,generation) {
  const {plan,rows,last} = item
  check(item.generation === generation && plan.dispatchIntentId === job.activationId &&
    plan.ownerPrincipalId === job.actor && plan.preDeliveryWorkflowStateVersion === job.version &&
    plan.nodeVisitId === job.sourceId && plan.deliveryProtocol === 'write_ahead_v1','ATTEMPT_MISMATCH')
  check(same(rows.slice(0,3).map(e => e.kind), ['attempt_planned','delivery_started','run_delivered']))
  check(last.attemptId === last.delivered?.requestId && last.delivered.reconciliationHandle && last.delivered.messageId)
  check(generation === 1 ? !Object.hasOwn(plan,'generation') && !plan.retryReason :
    generation === 2 && plan.retryReason === 'stale_no_progress')
  check(last.state === 'SETTLED','OUTCOME_UNKNOWN')
}

/** Only the WEC1-004 decision over a known completed, unsubmitted first turn
 * can precede the second plan. Ownership and the business revision stay fixed. */
export function verifyContinuation(first,next,job,delay) {
  check([1500,60000].includes(delay) && job.version === 1,'UNFENCED_ROUTE')
  admitted(first,job,1)
  admitted(next,job,2)
  const {rows,last} = first
  check(same(rows.slice(3).map(e => e.kind),['reconciled','stale_superseded']))
  const [decision,reentry] = rows.slice(3)
  check(decision.verdict === 'NEEDS_REVIEW' && decision.judgment === 'run_ended_no_submission' &&
    Number.isSafeInteger(decision.atMs) && Number.isSafeInteger(reentry.atMs) && Number.isSafeInteger(next.plan.atMs) &&
    reentry.atMs >= decision.atMs + delay && reentry.atMs <= next.plan.atMs &&
    last.phase === 'stale_superseded' && last.judgment === 'stale_no_progress' &&
    last.workflowStateVersionAtDispatch === job.version && last.observedWorkflowStateVersion === job.version &&
    next.last.previousAttemptId === last.attemptId && last.delivered.agentId === next.last.delivered.agentId &&
    last.delivered.sessionId === next.last.delivered.sessionId &&
    last.delivered.messageId !== next.last.delivered.messageId &&
    last.delivered.reconciliationHandle !== next.last.delivered.reconciliationHandle,'ATTEMPT_MISMATCH')
}

export function checkLedger(c, local, jobs, root, delay) {
  const ledger = c.select('EXECUTION').map(row => {
    array(row.objects,1)
    return { bytes:c.bytes(row,'LEDGER'), native:row.native }
  })
  const attempts = replay(ledger, local.ledger, root)
  const order = []
  for (const job of jobs) {
    const repeat = delay !== undefined && job.version === 1
    const planned = [...attempts.values()].filter(a => a.plan.nodeVisitId === job.sourceId)
    const item = array(planned,repeat ? 2 : 1).at(-1)
    if (repeat) {
      verifyContinuation(planned[0],item,job,delay)
      job.previous = { ...job, attempt:planned[0] }
    } else admitted(item,job,1)
    const {rows,last} = item
    check(rows.length > 3 && rows.slice(3).every(e => ['readback_checked','reconciled'].includes(e.kind)))
    check(last.phase === 'reconciled' || last.readback?.status === 'closed','OUTCOME_UNKNOWN')
    job.attempt = item
    order.push(...planned.flatMap(a => a.rows))
  }
  check(same(order,ledger.map(row => JSON.parse(row.bytes))), 'ATTEMPT_MISMATCH')
  return attempts
}
