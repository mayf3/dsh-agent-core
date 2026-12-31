import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { hashBytes } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'
import { schedule, replyClass, verifyEffectWindow, observedPrefix } from './fault-evidence.mjs'

test('exhaust the native single-retry budget only at the two registered boundaries', () => {
  assert.deepEqual(schedule([1],true),[503,503])
  assert.deepEqual(schedule([4],true),[200,200,200,503,503])
  assert.deepEqual(schedule([1,2,3,4],false),[503,200,503,200,503,200,503,200])
  assert.deepEqual(schedule([],false),[200,200,200,200])
  for (const plan of [[1,4],[2],[],[0],[4,4],['1'],[5]]) assert.throws(() => schedule(plan,true))
})

test('continuation retries the first step of both generations under a closed delay profile', () => {
  for (const delay of [1500,60_000]) {
    assert.deepEqual(schedule([1,2],false,delay),[503,200,503,200,200,200,200])
    assert.throws(() => schedule([1,2],true,delay))
    for (const plan of [[],[1],[2,1],[1,2,3]]) assert.throws(() => schedule(plan,false,delay))
  }
  for (const delay of [0,1,1499,1501,59999,'60000',null]) assert.throws(() => schedule([1,2],false,delay))
})

test('diagnostics contain only reply classes, including malformed or unmatched content', () => {
  const issued = JSON.stringify({operation:'transition',id:randomUUID()})
  const input = {messages:[{role:'user',content:'Call\n'+issued+'\nEnd'}]}
  const reply = (delta,finish_reason) => Buffer.from('data: '+
    JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\n\ndata: [DONE]\n\n')
  const tool = value => reply({tool_calls:[{index:0,id:randomUUID(),function:{
    name:'workflow_execute',arguments:value}}]},'tool_calls')
  const text = reply({content:randomUUID()},'stop')
  assert.equal(replyClass(input,tool(issued)),'MATCH')
  assert.equal(replyClass(input,tool('{}')),'MISMATCH')
  assert.equal(replyClass(input,tool('{')),'UNCLASSIFIED')
  const fields = {operation:'transition',workflowInstanceId:randomUUID(),transitionDefinitionId:randomUUID(),
    expectedWorkflowStateVersion:1,submissionPayload:{result:'ok'}}
  input.messages[0].content = JSON.stringify(fields)
  for (const [i,k] of Object.keys(fields).entries()) {
    const value = tool(JSON.stringify({...fields,[k]:randomUUID()}))
    assert.equal(replyClass(input,value),'MISMATCH_'+['OPERATION','INSTANCE','TRANSITION','VERSION','SUBMISSION'][i])
  }
  assert.equal(replyClass(input,tool('{}')),'MISMATCH_FIELDS')
  assert.equal(replyClass(input,tool(JSON.stringify({...fields,operation:null,submissionPayload:null}))),'MISMATCH_MULTIPLE')
  assert.equal(replyClass(input,text),'TEXT_BEFORE_TOOL')
  input.messages.push({role:'tool',content:randomUUID()})
  assert.equal(replyClass(input,text),'FINAL_TEXT')
  assert.equal(replyClass(input,tool(issued)),'ADDITIONAL_TOOL')
  input.messages.push({role:'assistant',content:'OK'},{role:'user',content:JSON.stringify(fields)})
  assert.equal(replyClass(input,tool(JSON.stringify(fields))),'MATCH')
  assert.equal(replyClass(input,text),'TEXT_BEFORE_TOOL')
  assert.equal(replyClass(input,Buffer.from(randomUUID())),'UNCLASSIFIED')
})

test('diagnostic prefix counts only the observed attempts and can be unknown', () => {
  const send = {kind:'TRANSFER',stage:'SEND',native:{callId:randomUUID(),routeId:'POST /test/transitions'},
    handoff:{body:{recipient:'svc'}}}
  const events = [{kind:'EXECUTION',native:{eventType:'attempt_planned'}},
    {kind:'TRANSFER',stage:'SEND',native:{},handoff:{body:{recipient:'harness'}}},
    {kind:'BROKER',stage:'INVOKE'},send,send,{kind:'BROKER',stage:'RETURN'}]
  assert.deepEqual(observedPrefix({observe:()=>({events,pending:1,closed:false})}),
    {closed:false,pending:1,plans:1,prompts:1,tools:1,toolTransports:2,transitions:2})
  assert.equal(observedPrefix({observe:()=>({closed:false,pending:1})}),null)
  assert.equal(observedPrefix({observe:()=>{throw new Error(randomUUID())}}),null)
})

function sample() {
  const ids = n => Array.from({length:n},() => randomUUID())
  const [id,checkpointDigest] = [randomUUID(),'a'.repeat(64)]
  const before = {workflowInstanceId:id,checkpointDigest,fenced:false,
    commandIds:ids(3),eventIds:ids(3),submissionIds:ids(2),calls:[]}
  const transport = []
  const contents = new Map()
  const events = []
  let incomplete
  for (let i=0;i<2;i++) {
    incomplete = randomUUID()
    const native = {attemptId:randomUUID(),nodeVisitId:randomUUID(),turnExecutionId:randomUUID()}
    events.push({native:{...native,eventType:'attempt_planned',generation:'1'}},
      {native,stage:'SEND',handoff:{body:{launchId:incomplete,recipient:'harness'}}})
    const call = {...native,callId:randomUUID()}
    events.push({kind:'BROKER',stage:'INVOKE',native:call})
    const launchId = randomUUID()
    const objectId = randomUUID()
    const body = Buffer.from(JSON.stringify({workflowInstanceId:id,workflowStateVersion:i+2}))
    contents.set(objectId,body)
    const response = hashBytes(body)
    const request = hashBytes(Buffer.from(randomUUID()))
    const handoff = {body:{launchId,recipient:'svc',inputDigest:request}}
    const op = {...call,routeId:'POST /internal/v1/workflow-instances/'+id+'/transitions'}
    events.push({native:op,stage:'SEND',handoff},{native:{...op,statusCode:'200'},stage:'SETTLE',
      handoff,objects:[{objectId,sha256:response}]},{kind:'BROKER',stage:'RETURN',native:{...call,outcome:'RECEIVED'}})
    before.calls.push({launchId,requestDigest:request,responseDigest:response,statusCode:'200'})
    transport.push({launchId,request,response,status:200})
  }
  const source = {closed:false,root:['t','e',id],pending:1,gaps:['OUTCOME_UNKNOWN'],events,
    checkpointDigest:'b'.repeat(64),obligations:[{status:'UNKNOWN',launchId:incomplete}],
    getObject:key => contents.get(key)}
  return {source,before,after:structuredClone(before),transport}
}

test('commit observations must precede exhaustion, match credentials-free transport and remain unchanged', () => {
  assert.equal(verifyEffectWindow(sample()).unchanged,true)
  for (const change of [
    d => d.before.eventIds.pop(),
    d => d.before.calls.reverse(),
    d => d.after.commandIds.reverse(),
    d => d.after.submissionIds.push(randomUUID()),
    d => d.after.calls.pop(),
    d => {d.after.checkpointDigest='0'.repeat(64)},
    d => {d.source.closed=true},
    d => {d.source.obligations[0].launchId=randomUUID()},
    d => {d.source.events[0].native.nodeVisitId=randomUUID()},
    d => {d.source.getObject=() => Buffer.from('{}')},
    d => {d.transport[0].status=503},
    d => d.transport.push(d.transport[0]),
  ]) {
    const input=sample()
    change(input)
    assert.throws(() => verifyEffectWindow(input))
  }
})
