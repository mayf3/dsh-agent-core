import { check, hashBytes, same, unique, uuid } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'

// Compare the actual responses observed by the independent service adapter
// against durable Core bytes, including the refusal before the retry.
export function transportEvidence({frozen,local,svcCheckpoint}) {
  const physical = unique(local.svc,row => uuid(row.launchId))
  const remote = unique(svcCheckpoint.calls,row => uuid(row.launchId))
  const seen = new Set()
  const sends = frozen.events.filter(e => e.kind === 'TRANSFER' && e.stage === 'SEND' &&
    e.native.callId && e.handoff.body.recipient === 'svc')
  const ids = unique(sends,e => uuid(e.handoff.body.invocationId))
  const operations = new Set()
  const statuses = local.broker.map(({turnExecutionId,callId,frames},i) => {
    const group = sends.filter(e => e.native.turnExecutionId === turnExecutionId && e.native.callId === callId)
    check(frames.length === group.length)
    const codes = group.map((send,j) => {
      const {body} = send.handoff
      const {launchId,invocationId,operationId,inputDigest} = body
      const [reply,...extra] = frozen.events.filter(e => e.kind === 'TRANSFER' && e.stage === 'SETTLE' &&
        e.handoff.body.launchId === launchId)
      const observed = physical.get(launchId)
      const svc = remote.get(launchId)
      check(!seen.has(launchId) && !extra.length && observed && svc && same(reply.handoff,send.handoff))
      seen.add(launchId)
      const bytes = ({objects:[o]}) => frozen.getObject(o.objectId,o.sourceVersion)
      const status = String(observed.status)
      check(status === svc.statusCode && status === reply.native.statusCode &&
        same(frames[j],{operationId,status}) && observed.request === inputDigest &&
        inputDigest === hashBytes(bytes(send)) && inputDigest === svc.requestDigest &&
        observed.response === hashBytes(bytes(reply)) && observed.response === svc.responseDigest)
      if (j === 2) {
        const prior = group[1].handoff.body
        check(prior.operationId === operationId && body.attemptOrdinal === '2' && body.retryOf === prior.invocationId &&
          invocationId !== prior.invocationId && bytes(send).equals(bytes(group[1])) && inputDigest === prior.inputDigest)
      } else {
        check(!operations.has(operationId) && body.retryOf === null && body.attemptOrdinal === '1')
        operations.add(operationId)
      }
      return status
    })
    check(same(codes,i === 0 ? ['404','401','200'] : ['404','200']))
    return codes
  })
  check(seen.size === ids.size && ids.size === 5 && operations.size === 4 && svcCheckpoint.submissionIds.length === 2)
  return {statuses,sends:seen.size,invocations:ids.size,operations:operations.size,retries:ids.size-operations.size}
}
