import { array, check, hashBytes, same, unique, uuid } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { one, requireMaterials, via } from './facts.js'

const responseDigest = hashBytes(Buffer.from('{"error":{"code":"isolated_retry","message":"one test rejection"}}'))

// Verify from signed physical transfers and their original service decisions.
// This also runs at the managed receiver, without the caller's broker witness.
export function verifyToolTransfers(profile,root,participants,pairs,source) {
  check(profile === undefined || profile === 'FirstTransition')
  const retry = profile === 'FirstTransition'
  const path = '/internal/v1/workflow-instances/' + uuid(root[2])
  const guard = 'GET ' + path + '/owner-obligation'
  const submit = 'POST ' + path + '/transitions'
  const svc = pairs.filter(p => p.body.recipient === 'svc')
  const decisions = [...source.events.values()].filter(e => e.kind === 'SVC_DECISION' && e.stage === 'RESULT')
  const all = svc.filter(p => p.body.routeId === guard || p.body.routeId === submit)
  check(svc.every(p => all.includes(p) || (!p.send.native.callId && p.result.native.statusCode !== '401')))
  unique(all, p => uuid(p.body.launchId))
  unique(all, p => uuid(p.body.invocationId))
  const operations = new Set()
  const applied = new Set()
  const consumed = new Set()
  for (const [i,participant] of array(participants,2).entries()) {
    const { agentId,actorPrincipalId,nodeVisitId,turns } = participant
    const { callId,attemptId,turnExecutionId } = one(turns,t => t.callId !== null)
    const sequence = retry && !i ? ['404','401','200'] : ['404','200']
    const group = array(all.filter(p => p.send.native.turnExecutionId === turnExecutionId),sequence.length)
    for (const [j,pair] of group.entries()) {
      const {body,send,receive,result,reply} = pair
      const {operationId,launchId,attemptOrdinal,retryOf} = body
      check(!consumed.has(launchId) && body.actorPrincipalId === actorPrincipalId &&
        body.routeId === (j ? submit : guard) && result.native.statusCode === sequence[j])
      consumed.add(launchId)
      for (const {native:n} of [send,reply]) {
        check(n.agentId === agentId && n.nodeVisitId === nodeVisitId && n.attemptId === attemptId &&
          n.turnExecutionId === turnExecutionId && n.callId === callId && n.toolName === 'workflow_execute')
      }
      if (j) via(send,group[j-1].reply)
      if (j === 2) {
        const prior = group[1].body
        check(attemptOrdinal === '2' && retryOf === prior.invocationId && operationId === prior.operationId &&
          body.inputDigest === prior.inputDigest && !same(prior.senderKey,body.senderKey),'ATTEMPT_MISMATCH')
      } else {
        check(attemptOrdinal === '1' && retryOf === null && !operations.has(uuid(operationId)),'ATTEMPT_MISMATCH')
        operations.add(operationId)
      }
      const decision = one(decisions,e => e.native.entryId === launchId)
      via(decision,receive)
      via(result,decision)
      const n = decision.native
      if (sequence[j] === '200') {
        requireMaterials(decision,'RECEIPT')
        check(n.outcome === 'APPLIED' && n.commandType === 'EXECUTE_WORKFLOW_TRANSITION' &&
          uuid(n.commandId) === result.native.commandId && !applied.has(n.commandId))
        applied.add(n.commandId)
      } else {
        requireMaterials(decision,'')
        check(n.outcome === 'REJECTED' && !['commandId','commandType','workflowStateVersion'].some(k => Object.hasOwn(n,k)) &&
          !Object.hasOwn(result.native,'commandId'))
        if (sequence[j] === '401') check(result.objects[0].sha256 === responseDigest,'DIGEST_MISMATCH')
      }
    }
  }
  check(all.length === consumed.size && applied.size === 2 && operations.size === 4)
  return all.length
}
