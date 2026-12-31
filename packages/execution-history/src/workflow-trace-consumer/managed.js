/** Receiver-only, synchronous and bound to one completed delivery. No app
 * obtains this capability over IPC. The coordinator still verifies the
 * acknowledgement and persists release outcomes before reporting complete. */
import { inspectDelivery } from './inspect-five.js'
import { selector } from '../../../broker/src/capabilities/workflow/trace-access/authority.js'
import { check, hash, same, TraceError } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

export function bindReceivedTrace({view, index, finished, scope, trust, live}) {
  let spent = false
  function read(input) {
    try {
      live()
      check(!spent)
      spent = true
      check(input && Object.getPrototypeOf(input) === Object.prototype &&
        Reflect.ownKeys(input).every(k => ['workflowInstanceId','view'].includes(k) &&
          Object.hasOwn(Object.getOwnPropertyDescriptor(input,k),'value')))
      const selected = selector(input)
      const {manifest} = view
      const {body} = finished
      check(scope.view === 'FULL' && selected.view === 'FULL' && scope.purpose === 'workflow-debug' &&
        selected.workflowInstanceId === manifest.root[2] && body.snapshotId === manifest.snapshotId &&
        body.manifestDigest === hash(manifest) && body.deliveryId === scope.deliveryId &&
        body.subject === scope.actorPrincipalId && body.authEpoch === scope.authEpoch &&
        body.receiver === scope.recipient && body.view === scope.view && body.EOF === true &&
        body.verifiedBytes === manifest.coverage.bytes && body.verifiedMembers === manifest.coverage.members &&
        body.expiresAt === manifest.expiresAt && same(trust.verify('receiver','RECEIPT',finished),body))
      live()
      return Object.freeze({...view,...index,get finished() { live(); return finished }})
    } catch {
      throw new TraceError('NOT_FOUND_OR_DENIED')
    }
  }
  return Object.freeze({read})
}

/** Fixed local consumer. Exercise the same access path available to an
 * installed debug program. Only the receipt and checked counts leave it. */
export function consumeDebugTrace(workflowTrace, workflowInstanceId, counts, fixture) {
  const trace = workflowTrace.read({workflowInstanceId})
  let submissions = 0
  let attempts = 0
  let requests = 0
  let transmissions = 0
  const epochs = new Set()
  const visits = new Set()
  for (const row of trace.submissions()) {
    const item = trace.submission(row.submissionId)
    const {session,attempt,model,applied,tool} = item
    check(item === row && !visits.has(attempt.nodeVisitId) &&
      item.event.native.commandId === item.decision.native.commandId &&
      item.decision.native.entryId === applied.launchId && model.attemptId === attempt.attemptId)
    epochs.add(session.trajectoryEpoch)
    visits.add(attempt.nodeVisitId)
    let matches = 0
    for (const turn of session.attempts()) {
      if (turn.nodeVisitId !== attempt.nodeVisitId) continue
      attempts++
      for (const call of turn.modelAttempts()) {
        requests++
        if (call.invocationId === model.invocationId) {
          check(call.attemptId === attempt.attemptId && call.turnExecutionId === tool.turnExecutionId)
          matches++
        }
      }
      for (const call of turn.toolCalls()) {
        check(call.invocationId === tool.invocationId && call.callId === tool.callId)
        for (const send of call.transports()) {
          check(item.sends.some(s => s.launchId === send.launchId && s.invocationId === send.invocationId))
          transmissions++
        }
      }
    }
    check(matches === 1)
    submissions++
  }
  check(String(epochs.size) === counts.sessions && String(submissions) === counts.toolCalls &&
    String(attempts) === counts.workflowAttempts && String(requests) === counts.modelRequests &&
    String(transmissions) === counts.toolTransports,'INDEX_LAG')
  const checked = ['SerialFive','AuthorReview'].includes(fixture) ? {checked:inspectDelivery(trace,fixture)} : {}
  return {receipt:trace.finished,counts:{...counts,submissionTraces:String(submissions),...checked}}
}
