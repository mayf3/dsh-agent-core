/** One lookup inside an already verified, single-root delivery. All keys
 * below refer to the source's own namespaces. Repeated call IDs in other
 * turns and the Visit opened by a transition cannot select its author. */
import { array, check, same, string, unique, uuid } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { identical, one, via } from '../workflow-trace-reader/facts.js'
import { providerReply } from '../workflow-trace-reader/verify-model.js'

function bytes(parts, limit = 16 * 1024 * 1024) {
  let size = 0
  const chunks = []
  for (const part of parts) {
    size += part.length
    check(size <= limit,'RESOURCE_LIMIT')
    chunks.push(part)
  }
  return Buffer.concat(chunks,size)
}

function json(parts) {
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes(parts)))
}

// The exact successful response made this tool call. A failed provider
// request in the same step remains addressable but is never its author.
function planner(attempt, tool) {
  const calls = [...attempt.modelAttempts()]
  unique(calls,m => uuid(m.invocationId))
  const generators = calls.filter(m => m.step === tool.step)
  const model = one(generators,m => m.statusCode === '200')
  check(model.outcome === 'OK' && generators.at(-1) === model &&
    model.attemptId === attempt.attemptId && model.turnExecutionId === attempt.turnExecutionId)
  for (const [i,m] of generators.entries()) {
    check(m.attemptOrdinal === String(i+1) && m.retryOf === (i ? generators[i-1].invocationId : null))
    if (m !== model) check(m.outcome === 'ERROR' && m.statusCode === '503')
  }
  const plan = providerReply(bytes(model.response(),2*1024*1024))
  check(plan.finish === 'tool_calls' && plan.id === tool.callId && plan.name === tool.toolName &&
    Buffer.from(plan.args).equals(bytes(tool.arguments())),'DIGEST_MISMATCH')
  const next = one(calls,m => m.step !== tool.step && m.statusCode === '200')
  const shown = json(tool.presented())
  const [block] = array(shown.content,1)
  const actual = json(next.request()).messages.at(-1)
  check(actual.role === 'tool')
  check(shown.source.callId === tool.callId && block.type === 'tool-result' && !block.isError &&
    block.toolCallId === tool.callId && actual.tool_call_id === tool.callId &&
    block.content.map(c => { check(c.type === 'text'); return c.text }).join('') === actual.content)
  return {model,generators:Object.freeze(generators),following:next}
}

function toolIndex(view) {
  const causes = []
  for (const session of view.sessions()) {
    for (const attempt of session.attempts()) {
      for (const tool of attempt.toolCalls()) {
        check(tool.callId === attempt.callId && tool.attemptId === attempt.attemptId &&
          tool.turnExecutionId === attempt.turnExecutionId && tool.generation === attempt.generation)
        const sends = [...tool.transports()]
        const applied = one(sends,s => s.statusCode === '200')
        check(applied.routeId === 'POST /internal/v1/workflow-instances/' + view.manifest.root[2] + '/transitions')
        check(applied === sends.at(-1))
        const operation = sends.filter(s => s.operationId === applied.operationId)
        for (const [i,s] of operation.entries()) {
          check(s.attemptOrdinal === String(i+1) && s.retryOf === (i ? operation[i-1].invocationId : null))
          if (s !== applied) check(s.statusCode === '401' && bytes(s.request()).equals(bytes(applied.request())))
        }
        causes.push({session,attempt,tool,sends:Object.freeze(sends),applied,...planner(attempt,tool)})
      }
    }
  }
  check(String(causes.length) === view.coverage.toolCalls,'INDEX_LAG')
  return unique(causes,c => uuid(c.applied.launchId))
}

function verifySubmission(view, item) {
  const {submission,event,decision,session,attempt,tool,applied} = item
  via(submission,event)
  via(event,decision)
  const n = submission.native
  const root = view.manifest.root[2]
  const actor = session.participant.actorPrincipalId
  const visit = attempt.nodeVisitId
  const row = json(view.original(submission,'SUBMISSION'))
  const committed = json(view.original(event,'EVENT'))
  const receipt = json(view.original(decision,'RECEIPT'))
  const answer = json(applied.response())
  check(n.nodeVisitId === visit && n.eventId === event.native.eventId && event.native.commandId === n.commandId &&
    event.native.submissionId === n.submissionId && decision.native.commandId === n.commandId &&
    decision.native.outcome === 'APPLIED' && decision.native.entryId === applied.launchId)
  check(row.workflow_instance_id === root && committed.workflow_instance_id === root && answer.workflowInstanceId === root)
  check(row.source_node_visit_id === visit && committed.source_node_visit_id === visit && answer.sourceNodeVisitId === visit)
  check(row.author_principal_id === actor && receipt.principal_id === actor && committed.actor_principal_id === actor)
  check(row.submission_id === n.submissionId && committed.submission_id === n.submissionId && answer.submissionId === n.submissionId)
  check(committed.event_id === n.eventId && committed.command_id === n.commandId && receipt.command_id === n.commandId)
  check(receipt.receipt_status === 'COMPLETED' && receipt.response_status === 200)
  identical(receipt.response_body,{...answer,returnPolicyEscalation:null})
  const posted = json(applied.request())
  check(posted.transitionDefinitionId === row.transition_id)
  identical(posted.submissionPayload,row.payload)
  const args = {workflowInstanceId:root,...posted}
  identical(json(tool.arguments()),{operation:'transition',...args})
  identical(json(tool.input()),{agentId:session.agentId,turnExecutionId:attempt.turnExecutionId,
    callId:tool.callId,params:{capabilityId:tool.toolName,operation:'transition',args}})
  const returned = json(tool.returned())
  identical(returned,{ok:true,result:answer})
  identical(json(tool.output()),{ok:true,result:returned})
}

// An opening Visit and its activation identify the source of a submission.
// The event committing that submission points to the next Visit.
function executionIndex(view, select) {
  const [origin] = array(select('ORIGIN'),1)
  const creation = json(view.original(origin,'ORIGINAL'))
  const visits = unique(select('SVC_VISIT').filter(e => e.stage === 'OPENED'),v => uuid(v.native.nodeVisitId))
  const activations = unique(select('SVC_ACTIVATION').filter(e => e.stage === 'OPENED'),v => uuid(v.native.activationId))
  const intents = unique(select('DISPATCH').filter(e => e.native.eventType === 'CANDIDATE'),e => uuid(e.native.dispatchIntentId))
  const plans = unique(select('EXECUTION').filter(e => e.native.eventType === 'attempt_planned'),e => string(e.native.attemptId))
  check(String(plans.size) === view.coverage.workflowAttempts,'INDEX_LAG')
  function resolve({session,attempt}) {
    const {nodeVisitId,dispatchIntentId} = attempt
    const actor = session.participant.actorPrincipalId
    const visit = visits.get(nodeVisitId)
    const activation = activations.get(dispatchIntentId)
    const intent = intents.get(dispatchIntentId)
    check(visit && activation && intent && [origin,visit,activation,intent].every(e => same(e.root,view.manifest.root)))
    via(activation,visit)
    check(creation.definitionVersionId === uuid(visit.native.definitionVersionId) &&
      activation.native.nodeVisitId === nodeVisitId && visit.native.assigneePrincipalId === actor &&
      activation.native.assigneePrincipalId === actor && intent.native.ownerPrincipalId === actor &&
      intent.native.nodeVisitId === nodeVisitId && intent.native.agentId === session.agentId)
    const history = []
    for (const turn of session.attempts()) {
      if (turn.nodeVisitId !== nodeVisitId) continue
      const plan = plans.get(turn.attemptId)
      check(plan && same(plan.root,view.manifest.root) && plan.native.generation === turn.generation &&
        turn.nodeVisitId === nodeVisitId && turn.dispatchIntentId === dispatchIntentId,'ATTEMPT_MISMATCH')
      const raw = json(view.original(plan,'LEDGER'))
      check(raw.kind === 'attempt_planned' && raw.workflowInstanceId === view.manifest.root[2] &&
        raw.attemptId === turn.attemptId && String(raw.generation ?? 1) === turn.generation &&
        raw.ownerPrincipalId === actor && raw.dispatchIntentId === dispatchIntentId && raw.nodeVisitId === nodeVisitId)
      plans.delete(turn.attemptId)
      history.push(plan)
    }
    const plan = one(history,p => p.native.attemptId === attempt.attemptId)
    intents.delete(dispatchIntentId)
    activations.delete(dispatchIntentId)
    return {origin,visit,activation,intent,plan,plans:Object.freeze(history)}
  }
  return {resolve, done:() => check(!plans.size && !intents.size && !activations.size,'INDEX_LAG')}
}

export function submissionIndex(view, live) {
  live()
  const events = [...view.execution()]
  const select = kind => events.filter(e => e.kind === kind)
  const submissions = select('SVC_SUBMISSION')
  const transitions = select('SVC_EVENT').filter(e => e.native.eventType === 'WORKFLOW_TRANSITION_COMMITTED')
  const decisions = select('SVC_DECISION').filter(d => d.native.commandType === 'EXECUTE_WORKFLOW_TRANSITION')
  const committed = unique(transitions,e => uuid(e.native.submissionId))
  const applied = unique(decisions,d => uuid(d.native.commandId))
  const sources = executionIndex(view,select)
  const causes = toolIndex(view)
  const index = new Map()
  for (const submission of submissions) {
    live()
    const {submissionId:id,commandId} = submission.native
    const event = committed.get(uuid(id))
    const decision = applied.get(uuid(commandId))
    check(!index.has(id) && event && decision,'INDEX_LAG')
    const launch = uuid(decision.native.entryId)
    const cause = causes.get(launch)
    check(cause && [submission,event,decision].every(e => same(e.root,view.manifest.root)),'INDEX_LAG')
    const item = Object.freeze({submissionId:id,submission,event,decision,...cause,...sources.resolve(cause)})
    verifySubmission(view,item)
    index.set(id,item)
    causes.delete(launch)
    committed.delete(id)
    applied.delete(commandId)
  }
  sources.done()
  check(!causes.size && !committed.size && !applied.size && index.size === view.participants.length,'INDEX_LAG')
  return Object.freeze({
    *submissions() {
      live()
      for (const item of index.values()) {
        live()
        yield item
      }
    },
    submission(id) {
      live()
      check(typeof id === 'string' && index.has(id),'NOT_FOUND_OR_DENIED')
      return index.get(id)
    },
  })
}
