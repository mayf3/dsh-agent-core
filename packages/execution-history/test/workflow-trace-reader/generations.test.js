import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
import { hashBytes } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { replay } from '../../src/workflow-trace-reader/verify-ledger.js'
import { providerReply } from '../../src/workflow-trace-reader/verify-model.js'
import { verifyGraph } from '../../src/workflow-trace-reader/graph.js'

const workflowInstanceId = randomUUID()
const nodeVisitId = randomUUID()
const plan = {kind:'attempt_planned',workflowInstanceId,nodeVisitId,dispatchIntentId:randomUUID(),
  ownerPrincipalId:randomUUID(),attemptId:attemptIdFor(nodeVisitId)}
const next = {...plan,attemptId:attemptIdFor(nodeVisitId,2),generation:2,retryReason:'stale_no_progress'}

function records(events) {
  const rows = events.map(({kind,atMs,...fields},i) => {
    const bytes = Buffer.from(JSON.stringify({workflowInstanceId,nodeVisitId,kind,atMs:i+1,...fields})+'\n')
    const native = {nodeVisitId,eventType:kind,...fields}
    if (kind === 'attempt_planned') native.generation = String(fields.generation ?? 1)
    return {native,bytes}
  })
  return [rows,{lines:rows.map(r=>hashBytes(r.bytes)),digest:hashBytes(Buffer.concat(rows.map(r=>r.bytes)))},workflowInstanceId]
}

test('replay retains both native generations, every delivery and a blocked observation',() => {
  const first = {kind:'run_delivered',agentId:'agt_one',requestId:plan.attemptId,messageId:randomUUID(),sessionId:'main'}
  const second = {...first,requestId:next.attemptId,messageId:randomUUID()}
  const start = {kind:'delivery_started'}
  const prefix = [plan,{kind:'resolution_blocked',code:'waiting'},start,first,
    {kind:'stale_superseded',observedWorkflowStateVersion:1}]
  const args = records([...prefix,next,start,second])
  const history = replay(...args)
  assert.equal(history.size,2)
  assert.equal(history.get(plan.attemptId).last.delivered.messageId,first.messageId)
  assert.equal(history.get(plan.attemptId).last.blockedCount,1)
  assert.equal(history.get(next.attemptId).last.previousAttemptId,plan.attemptId)
  assert.equal(history.get(next.attemptId).last.delivered.messageId,second.messageId)
  assert.equal(history.get(next.attemptId).last.state,'ACTIVE')
  for (const wrong of [[next],[...prefix,plan],[...prefix,next,start,first],[...prefix,next,second],
    [...prefix,{...next,generation:3}],[...prefix,{...next,retryReason:'owner_assistance_resolved'}]]) {
    assert.throws(() => replay(...records(wrong)))
  }
  args[0].pop()
  assert.throws(() => replay(...args))
})

test('a retry is not a new logical tool. Stream bytes require contiguous chunks and the terminal marker',() => {
  const part = (delta,finish_reason=null) => 'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\n\n'
  const args = '{"key": 1}'
  const body = part({ tool_calls:[{index:0,id:'unique',function:{name:'workflow_execute',arguments:args.slice(0,3)}}] }) +
    part({ tool_calls:[{index:0,function:{arguments:args.slice(3)}}] },'tool_calls')
  const end = 'data: [DONE]\n\n'
  assert.equal(providerReply(Buffer.from(body+end)).args,args)
  assert.equal(providerReply(Buffer.from(part({content:'好'},'stop')+end)).content,'好')
  for (const broken of [end,body,body+end+end,body+part({content:'extra'})+end,body.replace('"index":0','"index":1')+end]) {
    assert.throws(() => providerReply(Buffer.from(broken)))
  }
})

test('graph checks all parallel edges. A repeated endpoint cannot hide a missing ordinal, disconnected node or cycle',() => {
  const root = ['tenant','environment',workflowInstanceId,'1']
  const ids = [1,2,3].map(i=>['core','stream','1',String(i),'0'])
  const edge = (from,to,seq) => [root,ids[from],root,ids[to],'CAUSE',null,null,String(seq)]
  function graph(second,third) {
    const parents = [[],second,third]
    return verifyGraph({root},new Map(ids.map((eventKey,i) => [
      JSON.stringify(eventKey),{eventKey,parents:parents[i],kind:i ? 'EXECUTION' : 'ORIGIN'},
    ])))
  }
  const both = [edge(0,1,0),edge(0,1,1)]
  assert.equal(graph(both,[edge(1,2,0),edge(0,2,2)]).edges.length,4)
  assert.throws(() => graph(both.slice(0,1),[edge(1,2,0),edge(0,2,2)]))
  assert.throws(() => graph(both,[]))
  assert.throws(() => graph([...both,edge(2,1,0)],[edge(1,2,0)]),{code:'CAUSAL_CYCLE'})
})
