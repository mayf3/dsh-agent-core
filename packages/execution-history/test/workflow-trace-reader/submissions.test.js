import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID as id } from 'node:crypto'
import { check, hash } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { createSigner, verifyWithKey } from '../../../broker/src/capabilities/workflow/trace-wire/trust.js'
import { submissionIndex } from '../../src/workflow-trace-consumer/submissions.js'
import { bindReceivedTrace, consumeDebugTrace } from '../../src/workflow-trace-consumer/managed.js'
import { receiptBody } from '../../src/workflow-trace-reader/recipient.js'

const original = value => () => [Buffer.from(JSON.stringify(value))]
const join = parts => Buffer.concat([...parts]).toString()

function participant(root, index) {
  const workflowInstanceId = root[2]
  const commandId = id()
  const submissionId = id()
  const eventId = id()
  const nodeVisitId = id()
  const actor = id()
  const launchId = id()
  const agentId = id()
  const turnExecutionId = id()
  const attemptId = id()
  const operationId = id()
  const callId = 'stable-call-id' // valid across two different physical turns
  const toolName = 'workflow_execute'
  const route = '/internal/v1/workflow-instances/' + workflowInstanceId
  const routeId = 'POST ' + route + '/transitions'
  const posted = {transitionDefinitionId:id(),expectedWorkflowStateVersion:index+1,submissionPayload:{result:'ok'}}
  const args = {workflowInstanceId,...posted}
  const output = {workflowInstanceId,sourceNodeVisitId:nodeVisitId,submissionId}
  const raw = JSON.stringify({operation:'transition',...args},null,2)
  const entry = (kind,native,body,parent) => ({
    root,kind,native,body,eventKey:['svc',kind,'1',String(index+1),'0'],
    parents:parent ? [[root,parent.eventKey]] : [],
  })
  const decision = entry('SVC_DECISION',{commandType:'EXECUTE_WORKFLOW_TRANSITION',commandId,
    outcome:'APPLIED',entryId:launchId},{RECEIPT:{principal_id:actor,command_id:commandId,
    receipt_status:'COMPLETED',response_status:200,response_body:{...output,returnPolicyEscalation:null}}})
  const data = {workflow_instance_id:workflowInstanceId,submission_id:submissionId,source_node_visit_id:nodeVisitId}
  const event = entry('SVC_EVENT',{commandId,eventId,submissionId,nodeVisitId:id(),eventType:'WORKFLOW_TRANSITION_COMMITTED'},
    {EVENT:{...data,event_id:eventId,actor_principal_id:actor,command_id:commandId}},decision)
  const submission = entry('SVC_SUBMISSION',{nodeVisitId,submissionId,eventId,commandId},{SUBMISSION:{
    ...data,author_principal_id:actor,transition_id:posted.transitionDefinitionId,payload:posted.submissionPayload}},event)
  const first = {operationId,launchId:id(),invocationId:id(),retryOf:null,attemptOrdinal:'1',statusCode:'401',
    routeId,request:original(posted),response:original({error:'refused'})}
  const last = {...first,launchId,invocationId:id(),retryOf:first.invocationId,attemptOrdinal:'2',
    statusCode:'200',response:original(output)}
  const sends = [{...first,operationId:id(),launchId:id(),invocationId:id(),statusCode:'404',
    routeId:'GET ' + route + '/owner-obligation',request:() => []},first,last]
  const message = {source:{callId},content:[{type:'tool-result',toolCallId:callId,isError:false,
    content:[{type:'text',text:'result'}]}]}
  const returned = {ok:true,result:output}
  const common = {attemptId,turnExecutionId,generation:'1'}
  const tool = {...common,step:'1',toolName,callId,invocationId:id(),transports:() => sends,
    arguments:() => [Buffer.from(raw)],input:original({agentId,turnExecutionId,callId,
      params:{capabilityId:toolName,operation:'transition',args}}),
    output:original({ok:true,result:returned}),returned:original(returned),presented:original(message)}
  const action = {id:callId,index:0,function:{name:toolName,arguments:raw}}
  const provider = {choices:[{delta:{tool_calls:[action]},index:0,finish_reason:'tool_calls'}]}
  const failure = {...common,invocationId:id(),step:'1',statusCode:'503',outcome:'ERROR',
    retryOf:null,attemptOrdinal:'1',request:original({}),response:original({error:'retry once'})}
  const success = {...failure,invocationId:id(),statusCode:'200',outcome:'OK',retryOf:failure.invocationId,
    attemptOrdinal:'2',response:() => [Buffer.from('data: '+JSON.stringify(provider)+'\n'),Buffer.from('data: [DONE]\n')]}
  const next = {...success,invocationId:id(),step:'2',retryOf:null,attemptOrdinal:'1',
    request:original({messages:[{role:'tool',tool_call_id:callId,content:'result'}]})}
  const models = [failure,success,next]
  const attempt = {...common,callId,nodeVisitId,dispatchIntentId:id(),modelAttempts:() => models,toolCalls:() => [tool]}
  const session = {agentId,trajectoryEpoch:id(),participant:{actorPrincipalId:actor},attempts:() => [attempt]}
  const activationId = attempt.dispatchIntentId
  const visit = entry('SVC_VISIT',{nodeVisitId,definitionVersionId:root[1],assigneePrincipalId:actor},{})
  const activation = entry('SVC_ACTIVATION',{nodeVisitId,activationId,assigneePrincipalId:actor},{},visit)
  visit.stage = activation.stage = 'OPENED'
  const intent = entry('DISPATCH',{nodeVisitId,agentId,dispatchIntentId:activationId,eventType:'CANDIDATE',ownerPrincipalId:actor},{})
  const plan = entry('EXECUTION',{eventType:'attempt_planned',generation:'1',attemptId},{LEDGER:{
    kind:'attempt_planned',attemptId,workflowInstanceId,dispatchIntentId:activationId,ownerPrincipalId:actor,nodeVisitId}})
  return {submission,event,decision,session,tool,models,sends,attempt,action,visit,activation,intent,plan}
}

function fixture() {
  const root = ['tenant',id(),id(),'1']
  const items = [participant(root,0),participant(root,1)]
  const rows = items.flatMap(r => [r.event,r.decision,r.submission,r.visit,r.activation,r.intent,r.plan]).reverse()
  rows.push({kind:'ORIGIN',root,body:{ORIGINAL:{definitionVersionId:root[1]}}})
  const coverage = {bytes:'200',members:'10',toolCalls:'2',workflowAttempts:'2'}
  const manifest = {root,coverage,expiresAt:'9999999999999',snapshotId:hash(root)}
  let active = true
  const live = () => check(active,'SNAPSHOT_EXPIRED')
  const view = {manifest,coverage,execution:() => rows,sessions:() => items.map(r => r.session),
    participants:items.map(r => r.session.participant),original:(r,stage) => original(r.body[stage])()}
  const scope = {view:'FULL',purpose:'workflow-debug',deliveryId:id(),actorPrincipalId:id(),recipient:'managed-reader',authEpoch:id()}
  const signer = createSigner('RECEIPT')
  const finished = signer.sign(receiptBody(scope,manifest,hash(manifest),id()))
  const trust = {verify:(who,kind,envelope) => {
    assert.equal(who,'receiver')
    return verifyWithKey(envelope,kind,signer.publicKey)
  }}
  const build = () => submissionIndex(view,live)
  const bind = () => bindReceivedTrace({view,index:build(),live,scope,trust,finished})
  return {items,scope,rows,manifest,build,bind,finished,input:{workflowInstanceId:root[2]},stop() {active=false}}
}

test('a submission resolves the actual author by handoff, even with a shared tool ID and differently ordered rows', () => {
  const {items,bind,input,finished} = fixture()
  const api = bind()
  const trace = api.read(input)
  assert.equal(trace.finished,finished)
  assert.deepEqual([...trace.submissions()].map(i => i.submissionId),items.map(i => i.submission.native.submissionId).reverse())
  for (const {submission,session,sends,tool,models,event} of items) {
    const result = trace.submission(submission.native.submissionId)
    assert.equal(result.applied,sends[2])
    assert.equal(result.plan.native.attemptId,result.attempt.attemptId)
    assert.equal(result.intent.native.dispatchIntentId,result.activation.native.activationId)
    assert.equal(result.visit.native.nodeVisitId,result.attempt.nodeVisitId)
    assert.equal(result.session,session)
    assert.equal(result.model,models[1])
    assert.equal(result.following,models[2])
    assert.equal(result.tool,tool)
    assert.notEqual(event.native.nodeVisitId,result.attempt.nodeVisitId)
    assert.deepEqual(result.generators,models.slice(0,2))
    assert.deepEqual(result.sends,sends)
    assert.equal(join(result.applied.request()),join(sends[1].request()))
  }
  assert.throws(() => trace.submission(id()),/NOT_FOUND_OR_DENIED/)
  assert.throws(() => api.read(input),/NOT_FOUND_OR_DENIED/)
})

test('the generating attempt retains the earlier idle turn, which has no successful submission', () => {
  const f = fixture()
  const a = f.items[0]
  const first = {...a.attempt,callId:null,modelAttempts:() => [],toolCalls:() => []}
  const firstPlan = structuredClone(a.plan)
  const second = id()
  for (const part of [a.attempt, a.tool, ...a.models,a.plan.body.LEDGER,a.plan.native]) {
    part.attemptId = second
    part.generation = '2'
  }
  a.plan.body.LEDGER.generation = 2
  a.session.attempts = () => [first,a.attempt]
  f.manifest.coverage.workflowAttempts = '3'
  f.rows.push(firstPlan)
  const item = f.build().submission(a.submission.native.submissionId)
  assert.equal(item.plan,a.plan)
  assert.equal(item.model.attemptId,second)
  assert.deepEqual(item.plans,[firstPlan,a.plan])
  f.rows.pop()
  assert.throws(f.build,/INDEX_LAG/)
})

test('only the receipt and the locally reconciled counts leave the consumer', () => {
  const {bind,input,finished} = fixture()
  const counts = {sessions:'2',toolCalls:'2',workflowAttempts:'2',modelRequests:'6',toolTransports:'6'}
  const result = consumeDebugTrace(bind(),input.workflowInstanceId,counts)
  assert.deepEqual(result,{receipt:finished,counts:{...counts,submissionTraces:'2'}})
  assert.throws(() => consumeDebugTrace(bind(),input.workflowInstanceId,{...counts,modelRequests:'5'}))
})

test('the receiver never accepts a supplied ID for another root, policy, copy, or delivery', () => {
  const {bind,input,stop} = fixture()
  const api = bind()
  for (const invalid of [{},{...input,view:'CAUSAL'},{workflowInstanceId:id()},{...input,callback:()=>{}},
    {...input,path:'file'},{...input,sessionId:'main'},Object.create(input),{...input,[Symbol()]:1}]) {
    assert.throws(() => bind().read(invalid),/NOT_FOUND_OR_DENIED/)
  }
  const denied = bind()
  assert.throws(() => denied.read({get workflowInstanceId(){ throw new Error('bad selector') }}),/NOT_FOUND_OR_DENIED/)
  assert.throws(() => denied.read(input),/NOT_FOUND_OR_DENIED/)
  const trace = api.read({...input,view:'FULL'})
  const iterator = trace.submissions()
  const key = iterator.next().value.submissionId
  const pending = bind()
  stop()
  assert.throws(() => pending.read(input),/NOT_FOUND_OR_DENIED/)
  assert.throws(() => trace.finished,/SNAPSHOT_EXPIRED/)
  assert.throws(() => trace.submission(key),/SNAPSHOT_EXPIRED/)
  assert.throws(() => iterator.next(),/SNAPSHOT_EXPIRED/)
})

test('a different delivery, scope, receipt or manifest cannot be adopted', () => {
  for (const change of [
    f => { f.scope.deliveryId = id() }, f => { f.scope.purpose = 'other' },
    f => { f.scope.authEpoch = id() }, f => { f.scope.actorPrincipalId = id() },
    f => { f.scope.recipient = 'other' }, f => { f.manifest.other = true },
    f => { f.finished.body.subject = id() }, f => { f.finished.signature = createSigner('RECEIPT').sign(f.finished.body).signature },
  ]) {
    const f = fixture()
    const api = f.bind()
    change(f)
    assert.throws(() => api.read(f.input),/NOT_FOUND_OR_DENIED/)
  }
})

test('gaps and swaps in any causal direction prevent a usable reverse index', () => {
  const cases = [
    (a,b,rows) => rows.splice(rows.indexOf(a.submission),1),
    (a,b,rows) => rows.splice(rows.indexOf(a.plan),1),
    (a,b) => { a.intent.native.agentId = b.session.agentId },
    a => { a.activation.parents = [] },
    a => { a.plan.body.LEDGER.generation = 2 },
    (a,b) => { a.plan.body.LEDGER.nodeVisitId = b.visit.native.nodeVisitId },
    (a,b) => { a.attempt.dispatchIntentId = b.attempt.dispatchIntentId },
    (a,b,rows) => rows.pop(),
    (a,b,rows) => rows.push(a.event),
    (a,b,rows) => rows.push(a.decision),
    (a,b) => { a.submission.native.eventId = b.event.native.eventId },
    (a,b) => { a.submission.native.commandId = b.event.native.commandId },
    (a,b) => { a.decision.native.entryId = b.sends.at(-1).launchId },
    a => { a.event.parents = [] },
    a => { a.submission.parents = [] },
    a => { a.submission.body.SUBMISSION.source_node_visit_id = a.event.native.nodeVisitId },
    a => { a.submission.body.SUBMISSION.author_principal_id = id() },
    a => { a.decision.body.RECEIPT.response_body.submissionId = id() },
    a => { a.sends[2].request = original({}) },
    a => { a.sends.splice(1,1) },
    a => { a.sends[1].statusCode = '200' },
    (a,b) => { a.tool.output = b.tool.output },
    a => { a.tool.presented = original({content:[]}) },
    a => { a.tool.arguments = original(JSON.parse(join(a.tool.arguments()))) },
    (a,b) => { a.models[1].response = b.models[1].response },
    a => { a.models.shift() },
    a => { a.action.id = id() },
    a => { a.models[1].turnExecutionId = id() },
    a => { a.models.at(-1).request = original({messages:[]}) },
  ]
  for (const [i,change] of cases.entries()) {
    const f = fixture()
    change(...f.items,f.rows)
    assert.throws(f.build,undefined,'fault case '+i)
  }
})
