import { array, check, hash, same, string, uuid, unique, base64 } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { facts, byId, one, via, identical, requireMaterials } from './facts.js'
import { checkLedger } from './verify-ledger.js'

function checkOrigin(c, origin, record, svcCheckpoint, harnessCheckpoint, ledger) {
  const [start] = array(c.select('ORIGIN'),1)
  const [end] = array(c.select('CHECKPOINT'),1)
  check(c.list[0] === start && start.native.entryId === record.runId && start.native.actorPrincipalId === record.creatorPrincipalId)
  check(c.list.at(-1) === end && end.native.outcome === 'SETTLED')
  requireMaterials(start,'ORIGINAL')
  requireMaterials(end,'CHECKPOINT')
  via(origin.send,start)
  check(origin.request.definitionVersionId === record.definitionVersionId && origin.request.domainId === record.domainId &&
    origin.request.executionClass === 'BUSINESS' && origin.send.handoff.body.rootSet.length === 0)
  check(c.bytes(start,'ORIGINAL').equals(c.bytes(origin.send,'REQUEST')))
  identical(c.json(start,'ORIGINAL'),origin.request)
  identical(c.json(end,'CHECKPOINT'), { svc:svcCheckpoint.checkpointDigest, harness:harnessCheckpoint.checkpointDigest,
    ledgerDigest:ledger.digest, actor:record.runId })
}

function checkDispatch(c, jobs, local, record) {
  const {agents,schedulerPrincipalId} = record
  const dispatch = c.select('DISPATCH')
  const resolutions = dispatch.filter(row => row.native.eventType.startsWith('RESOLUTION_'))
  const rows = dispatch.filter(row => !resolutions.includes(row))
  const candidates = rows.filter(e => e.native.eventType === 'CANDIDATE')
  const rechecked = rows.filter(e => e.native.eventType === 'REVALIDATED')
  const ids = jobs.map(j => j.sourceId)
  byId(candidates,ids,r => r.native.nodeVisitId)
  byId(rechecked,ids,r => r.native.nodeVisitId)
  byId(local.dispatch,ids,r => r.nodeVisitId)
  for (const [i,{ activationId, actor, sourceId, reads }] of jobs.entries()) {
    const { agentId } = agents[i]
    const expected = { nodeVisitId:sourceId, dispatchIntentId:activationId, ownerPrincipalId:actor }
    identical(local.dispatch[i], { ...expected, agentId })
    const seen = []
    for (const row of [candidates[i],rechecked[i]]) {
      for (const [k,v] of Object.entries(expected)) check(row.native[k] === v)
      const payload = c.json(row,'INTENT')
      for (const [k,v] of Object.entries(expected)) check(payload[k] === v)
      seen.push(hash(payload))
    }
    identical(seen.sort(), reads.map(r => hash(r.item)).sort())
    check(candidates[i].native.agentId === agentId && c.list.indexOf(candidates[i]) < c.list.indexOf(rechecked[i]))
    check(rows.some(e => e.native.eventType === 'RESOLVED' && e.native.agentId === agentId))
  }
  const used = new Set()
  const operations = new Set()
  for (const row of rows) {
    const { eventType, agentId, ownerPrincipalId } = row.native
    if (eventType === 'REVALIDATED') {
      requireMaterials(row,'INTENT')
      continue
    }
    check(eventType === 'CANDIDATE' || eventType === 'RESOLVED')
    requireMaterials(row,eventType === 'CANDIDATE' ? 'INTENT RESOLUTION' : 'RESOLUTION')
    check(agents.some(a => a.principalId === ownerPrincipalId && a.agentId === agentId))
    const resolution = c.json(row,'RESOLUTION')
    check(resolution.request === '/api/v1/agent-principals/' + uuid(ownerPrincipalId) + '/agent' && resolution.status === '200')
    const {invocationId,nodeVisitId,dispatchIntentId} = row.native
    check(invocationId === uuid(resolution.invocationId) && !used.has(invocationId))
    used.add(invocationId)
    one(jobs,j => j.actor === ownerPrincipalId && j.sourceId === nodeVisitId && j.activationId === dispatchIntentId)
    const group = array(resolutions.filter(r => r.native.invocationId === invocationId),4)
    const [reserve,start,receive,confirm] = group
    const op = uuid(reserve.native.operationId)
    check(!operations.has(op))
    operations.add(op)
    identical(group.map(r => r.native.eventType),['RESOLUTION_RESERVED','RESOLUTION_STARTED',
      'RESOLUTION_RECEIVED','RESOLUTION_CONFIRMED'])
    identical(group.map(r => r.native.outcome),['OPEN','OPEN','RECEIVED','SETTLED'])
    for (const [i,item] of group.entries()) {
      const n = item.native
      check(n.ownerPrincipalId === ownerPrincipalId && n.nodeVisitId === nodeVisitId &&
        n.dispatchIntentId === dispatchIntentId && n.actorPrincipalId === schedulerPrincipalId &&
        n.routeId === 'GET '+resolution.request && n.attemptOrdinal === '1' && n.operationId === op)
      if (i) via(item,group[i-1])
    }
    check(receive.native.statusCode === '200' && confirm.native.agentId === agentId &&
      c.list.indexOf(row) > c.list.indexOf(confirm))
    requireMaterials(reserve,'RESOLUTION_REQUEST')
    requireMaterials(start,'')
    requireMaterials(receive,'RESOLUTION_RESPONSE')
    requireMaterials(confirm,'')
    identical(c.json(reserve,'RESOLUTION_REQUEST'),{method:'GET',purpose:eventType,request:resolution.request})
    check(c.bytes(receive,'RESOLUTION_RESPONSE').equals(base64(resolution.bytes)))
    identical(c.json(receive,'RESOLUTION_RESPONSE'), { agentId, principalId:ownerPrincipalId })
  }
  check(resolutions.length === used.size * 4,'INDEX_LAG')
}

function checkPrompt(c, job, pair, prompt, snapshot) {
  const { agentId, turnExecutionId, trajectoryEpoch, messageId } = prompt
  const { sourceId, actor, attempt:{last,rows} } = job
  const { attemptId } = last
  const admitted = one(c.select('ROUTER','ADMIT'), e => e.native.turnExecutionId === turnExecutionId)
  const completed = one(c.select('ROUTER','RESULT'), e => e.native.turnExecutionId === turnExecutionId)
  requireMaterials(admitted,'ADMIT')
  requireMaterials(completed,'RECONCILIATION')
  const { send, reply, body } = pair
  via(send,admitted)
  check(body.operationId === attemptId && body.actorPrincipalId === actor && body.routeId === 'session/prompt' &&
    body.inputDigest === prompt.request && reply.objects[0].sha256 === prompt.response)
  check(last.delivered.agentId === agentId && last.delivered.sessionId === 'main' && last.delivered.messageId === messageId &&
    last.delivered.reconciliationHandle === turnExecutionId && rows[2].requestId === attemptId)
  for (const {native:n} of [admitted, send, reply, completed]) {
    check(n.turnExecutionId === turnExecutionId && n.attemptId === attemptId && n.requestId === attemptId &&
      n.nodeVisitId === sourceId && n.actorPrincipalId === actor && n.agentId === agentId && n.sessionId === 'main' &&
      n.reconciliationHandle === turnExecutionId && n.processGeneration === '1', 'ATTEMPT_MISMATCH')
  }
  for (const {native:n} of [reply,completed]) check(n.trajectoryEpoch === trajectoryEpoch && n.messageId === messageId)
  check(reply.native.outcome === 'RECEIVED' && completed.native.outcome === 'completed')
  const admission = c.json(admitted,'ADMIT')
  const request = c.json(send,'REQUEST')
  const response = c.json(reply,'RESPONSE')
  const origin = admission.opts.messageOrigin
  identical(origin,{ kind:'workflow_execution',workflowInstanceId:job.transition.workflowInstanceId,
    nodeVisitId:sourceId,attemptId })
  check(origin.workflowInstanceId === job.transition.workflowInstanceId && origin.nodeVisitId === sourceId &&
    origin.attemptId === attemptId && admission.opts.callerCorrelation.requestId === attemptId &&
    admission.turnExecutionId === turnExecutionId && admission.agentId === agentId && admission.sessionId === 'main')
  identical(request, { agentId, params:{ turnExecutionId, sessionId:'main', messageOrigin:origin, cwd:admission.opts.cwd,
    contentBlocks:[{type:'text',text:string(admission.message)}] }, transition:job.transition })
  identical(response,{ agentId, turnExecutionId, sessionId:'main', trajectoryEpoch, messageId, reply:string(response.reply) })
  identical(c.json(completed,'RECONCILIATION'),snapshot)
  check(snapshot.promptRequestId === uuid(admission.promptRequestId) && snapshot.agentId === agentId &&
    snapshot.handle === turnExecutionId && snapshot.turnExecutionId === turnExecutionId && snapshot.messageId === messageId &&
    snapshot.outcome === 'completed' && snapshot.finalAssistantOutput.text === response.reply &&
    snapshot.finalAssistantOutput.truncated === false)
  return { ...prompt, message:admission.message, origin, reply:response.reply, cwd:admission.opts.cwd, pair }
}

function checkBroker(c, job, pair, witness, svc) {
  const { agentId, turnExecutionId, callId, frames } = witness
  const { actor, sourceId, command, attempt } = job
  const invoke = one(c.select('BROKER','INVOKE'), e => e.native.turnExecutionId === turnExecutionId)
  const returned = one(c.select('BROKER','RETURN'), e => e.native.turnExecutionId === turnExecutionId)
  requireMaterials(invoke,'INVOKE')
  requireMaterials(returned,'RETURN')
  const { receive, result, body } = pair
  check(body.routeId === 'agent-core/broker' && body.actorPrincipalId === actor && body.inputDigest === witness.request &&
    result.objects[0].sha256 === witness.response && result.native.outcome === 'RECEIVED' && returned.native.outcome === 'RECEIVED')
  via(invoke,receive)
  via(result,returned)
  const operations = svc.filter(p => p.send.native.turnExecutionId === turnExecutionId)
  array(operations,frames.length)
  check(operations.length >= 2 && operations.at(-1).send === command.send)
  for (const [i, op] of operations.entries()) {
    check(op.body.operationId === frames[i].operationId && op.result.native.statusCode === frames[i].status &&
      op.body.actorPrincipalId === actor && op.send.native.callId === callId)
    if (i) check((operations[i-1].result.native.statusCode === '401') === (op.body.operationId === operations[i-1].body.operationId))
  }
  for (const {native:n} of [invoke,returned,receive,result,...operations.flatMap(p => [p.send,p.reply])]) {
    check(n.toolName === 'workflow_execute' && n.callId === callId && n.agentId === agentId &&
      n.nodeVisitId === sourceId && n.turnExecutionId === turnExecutionId && n.attemptId === attempt.plan.attemptId)
  }
  const params = c.json(invoke,'INVOKE')
  identical(params,{ capabilityId:'workflow_execute',operation:'transition',args:job.transition })
  identical(c.json(receive,'REQUEST'), { agentId, turnExecutionId, callId, params })
  const response = c.json(returned,'RETURN')
  identical(response,{ok:true, result:command.response})
  identical(c.json(result,'RESPONSE'),{ok:true,result:response})
  return { ...witness, pair, response }
}

export function verifyCore(cut, pairs, { jobs, origin }, witnesses) {
  const { record, local, inspect, svcCheckpoint, harnessCheckpoint } = witnesses
  const source = cut.sources.core
  const c = facts(source)
  const original = inspect()
  check(original.closed && !original.pending && same(original.root,cut.root) && same(original.catalog,record.core.catalog) &&
    original.checkpointDigest === source.manifest.closure.checkpointDigest)
  identical(c.list,original.events)
  checkOrigin(c,origin,record,svcCheckpoint,harnessCheckpoint,local.ledger)
  checkDispatch(c,jobs,local,record)
  checkLedger(c,local,jobs,cut.root[2])
  const ids = array(local.prompts,jobs.length).map(t => string(t.turnExecutionId))
  const prompts = byId(pairs.filter(p => p.body.recipient === 'harness'),ids,p => p.send.native.turnExecutionId)
  const calls = byId(pairs.filter(p => p.body.recipient === 'core'),ids,p => p.receive.native.turnExecutionId)
  const tools = byId(local.broker,ids,r => r.turnExecutionId)
  const turns = byId(local.router,ids,r => r.turnExecutionId)
  const svc = pairs.filter(p => p.body.recipient === 'svc')
  check(pairs.length === svc.length + prompts.size + calls.size)
  for (const rows of [c.select('ROUTER','ADMIT'),c.select('ROUTER','RESULT'),c.select('BROKER','INVOKE'),c.select('BROKER','RETURN')]) {
    byId(rows,ids,e => e.native.turnExecutionId)
  }
  for (const [i,job] of jobs.entries()) {
    const id = ids[i]
    const { agentId } = record.agents[i]
    check(local.prompts[i].agentId === agentId && tools.get(id).agentId === agentId)
    job.transition = { workflowInstanceId:cut.root[2], ...job.command.request }
    job.prompt = checkPrompt(c,job,prompts.get(id),local.prompts[i],turns.get(id))
    job.tool = checkBroker(c,job,calls.get(id),tools.get(id),svc)
  }
  check(svc.filter(p => p.send.native.callId).length === local.broker.reduce((n,r) => n + r.frames.length,0))
  unique(jobs,j => j.prompt.trajectoryEpoch)
  return jobs
}
