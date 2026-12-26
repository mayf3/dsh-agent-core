import { createHash } from 'node:crypto'
import { applyLedgerEvent } from '../../../workflow-execution/src/ledger-events.js'
import { attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
import { array, check, hashBytes, same, unique, uuid } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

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

export function checkLedger(c, local, jobs, root) {
  const ledger = c.select('EXECUTION').map(row => {
    array(row.objects,1)
    return { bytes:c.bytes(row,'LEDGER'), native:row.native }
  })
  const attempts = replay(ledger, local.ledger, root)
  // This installed profile has no recovery authority. A second generation
  // remains in the replay and invalidates this profile's closure claim.
  check(attempts.size === jobs.length, 'ATTEMPT_MISMATCH')
  const index = unique([...attempts.values()], item => item.plan.nodeVisitId)
  for (const job of jobs) {
    const item = index.get(job.sourceId)
    check(item && item.generation === 1 && item.plan.dispatchIntentId === job.activationId &&
      item.plan.ownerPrincipalId === job.actor && item.plan.preDeliveryWorkflowStateVersion === job.version)
    const { rows, last } = item
    check(same(rows.slice(0,3).map(e => e.kind), ['attempt_planned','delivery_started','run_delivered']))
    check(rows.length > 3 && rows.slice(3).every(e => ['readback_checked','reconciled'].includes(e.kind)))
    check(last.state === 'SETTLED' && (last.phase === 'reconciled' || last.readback?.status === 'closed'),
      'OUTCOME_UNKNOWN')
    check(last.attemptId === last.delivered?.requestId && last.delivered.reconciliationHandle && last.delivered.messageId)
    job.attempt = item
  }
  return attempts
}
