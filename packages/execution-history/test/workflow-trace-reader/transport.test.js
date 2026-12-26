import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { hashBytes } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { verifyToolTransfers } from '../../src/workflow-trace-reader/verify-transport.js'

function sample(retry) {
  const actors = [randomUUID(),randomUUID()]
  const root = ['tenant','test',randomUUID(),'1']
  const events = new Map()
  const pairs = []
  const path = '/internal/v1/workflow-instances/' + root[2]
  const participants = actors.map((actorPrincipalId,i) => {
    // Both agents deliberately reuse the same provider call ID.
    const agentId = 'agent'+i
    const nodeVisitId = randomUUID()
    const turn = {callId:'call-0',turnExecutionId:randomUUID(),attemptId:randomUUID()}
    const statuses = retry && !i ? ['404','401','200'] : ['404','200']
    const key = () => [randomUUID()]
    const cause = node => [[root,node.eventKey]]
    for (const [j,statusCode] of statuses.entries()) {
      const applied = statusCode === '200'
      const prior = pairs.at(-1)
      const launchId = randomUUID()
      const cmd = applied ? {commandId:randomUUID()} : {}
      const native = {agentId,nodeVisitId,...turn,toolName:'workflow_execute'}
      const body = {senderKey:key(),recipient:'svc',actorPrincipalId,launchId,invocationId:randomUUID(),
        operationId:j===2 ? prior.body.operationId : randomUUID(),retryOf:j===2 ? prior.body.invocationId : null,
        attemptOrdinal:j===2 ? '2' : '1',inputDigest:hashBytes(j ? 'payload'+i : ''),
        routeId:j ? 'POST '+path+'/transitions' : 'GET '+path+'/owner-obligation'}
      const send = {native,eventKey:body.senderKey,parents:j ? cause(prior.reply) : []}
      const reply = {native:{...native},eventKey:key()}
      const receive = {eventKey:key()}
      const decision = {kind:'SVC_DECISION',stage:'RESULT',parents:cause(receive),eventKey:key(),
        objects:applied ? [{stage:'RECEIPT'}] : [],
        native:{entryId:launchId,...cmd,...(applied ? {outcome:'APPLIED',commandType:'EXECUTE_WORKFLOW_TRANSITION'} :
          {outcome:'REJECTED'})}}
      events.set(launchId,decision)
      const response = statusCode === '401' ? '{"error":{"code":"isolated_retry","message":"one test rejection"}}' : 'other'
      const result = {parents:cause(decision),native:{statusCode,...cmd},objects:[{sha256:hashBytes(response)}]}
      pairs.push({body,send,reply,receive,result})
    }
    return {agentId,actorPrincipalId,nodeVisitId,turns:[turn]}
  })
  const profile = retry ? 'FirstTransition' : undefined
  return {pairs,decisions:[...events.values()],participants,
    verify:(...args) => verifyToolTransfers(args.length ? args[0] : profile,root,participants,pairs,{events})}
}

test('admitted sequence is explicit for each actor and the native application rejection is opt-in', () => {
  assert.equal(sample(false).verify(),4)
  assert.equal(sample(true).verify(),5)
  assert.throws(() => sample(false).verify('FirstTransition'))
  assert.throws(() => sample(true).verify('ordinary'))
  assert.throws(() => sample(true).verify(undefined))
  const standard = sample(false)
  standard.pairs.splice(1,1,...sample(true).pairs.slice(1,3))
  assert.throws(() => standard.verify())
})

test('equal inputs still require two distinct, ordered transfers and only one completed command', () => {
  const edits = [
    ([,a,b]) => { b.body.launchId = a.body.launchId },
    ([,a,b]) => { b.body.invocationId = a.body.invocationId },
    ([,a,b]) => { b.body.senderKey = a.body.senderKey },
    ([,a,b]) => { b.body.retryOf = a.body.launchId },
    ([,a,b]) => { b.body.operationId = randomUUID() },
    ([,a,b]) => { b.body.attemptOrdinal = '1' },
    ([,a,b]) => { b.body.inputDigest = hashBytes('other') },
    ([,a,b]) => { b.send.parents = [] },
    ([,a,b]) => { a.result.parents = b.result.parents },
    ([,a,b]) => { a.result.objects = b.result.objects },
    ([,a,b]) => { a.result.native.commandId = b.result.native.commandId },
    ([,a,b]) => { a.body.routeId = b.body.routeId + '/other' },
    ([,a,b]) => { b.reply.native.attemptId = randomUUID() },
    ([,a,b]) => { b.send.native.turnExecutionId = randomUUID() },
    ([,a,b]) => { b.body.actorPrincipalId = randomUUID() },
    ([,a,b],d) => { d[1].objects = d[2].objects },
    ([,a,b],d) => { d[1].native.commandId = d[2].native.commandId },
    ([,a,b],d) => { d[1].native.outcome = 'APPLIED' },
    (p,d) => { d[4].native.commandId = p[4].result.native.commandId = d[2].native.commandId },
    p => { p.splice(1,1) },
    p => { p.splice(1,2,p[2],p[1]) },
    p => { p.push(p[2]) },
  ]
  for (const edit of edits) {
    const candidate = sample(true)
    edit(candidate.pairs,candidate.decisions)
    assert.throws(candidate.verify, {name:'TraceError'}, String(edit))
  }
})
