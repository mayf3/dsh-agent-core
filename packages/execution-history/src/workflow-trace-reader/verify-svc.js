/** Independent replay of the pinned private installation. The DB
 * custodian supplies the denominator over its control channel. Never infer
 * empty sets from a missing page, a terminal node or an HTTP success. */
import { array, check, hash, string, uuid, unique } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { deriveRoute } from '../workflow-trace-validation/conservation.js'
import { actorFor, taskCount, verifySerialGraph, verifyVisitChain, facts, one, byId, identical, via, requireMaterials, controlCensus } from './facts.js'

// Generate obligations from committed events and effective activations.
// Neither outbox rows nor their delivery census can define this denominator.
export function expectedOutbox(root, chain, active, transitions) {
  const required = new Map()
  const add = (key,row) => {
    check(!required.has(key))
    required.set(key,row)
  }
  for (const [i,e] of chain.entries()) {
    const {eventId,nodeVisitId} = e.native
    if (!i) add('wf_created:'+root,{eventId,eventType:'workflow_created'})
    else add('transition_committed:'+eventId,{eventId,eventType:'transition_committed',
      transitionDefinitionId:transitions[i-1],sourceNodeVisitId:chain[i-1].native.nodeVisitId,targetNodeVisitId:nodeVisitId})
    if (i === chain.length-1) add('workflow_completed:'+root,{eventId,eventType:'workflow_completed',finalNodeVisitId:nodeVisitId})
  }
  for (const [id,activation] of active) {
    const {eventId,nodeVisitId} = activation.native
    add('kick:'+id,{eventId,activation,nodeVisitId,activationId:id})
  }
  return required
}

export function matchQueued(required,queued,row) {
  const key = string(row.event_key)
  const expected = required.get(key)
  check(expected && expected.eventId === queued.native.eventId,'INDEX_LAG')
  const {activation,eventId,...data} = expected
  if (activation) {
    check(row.outbox_kind === 'EXECUTION_KICK' && queued.native.nodeVisitId === data.nodeVisitId &&
      queued.native.activationId === data.activationId)
    via(queued,activation)
    identical(row.payload,{workflowInstanceId:row.workflow_instance_id,
      nodeVisitId:data.nodeVisitId,dispatchIntentId:data.activationId})
  } else {
    check(row.outbox_kind === 'FORUM_EVENT' && !queued.native.activationId && !queued.native.nodeVisitId)
    for (const [field,value] of Object.entries(data)) check(row.payload[field] === value)
    check(row.payload.workflowInstanceId === row.workflow_instance_id)
  }
  required.delete(key)
}

function checkOutbox(s, cp, events, chain, active, transitions, expectedEdges) {
  const root = cp.workflowInstanceId
  const required = expectedOutbox(root, chain, active, transitions)
  for (const [id,edge] of expectedEdges) {
    Object.assign(required.get('transition_committed:'+id),{
      effect:edge.transition_effect,transitionKey:edge.transition_key,sourceNodeId:edge.source_node_id,
      targetNodeId:edge.target_node_id,returnCountPerEdge:edge.transition_effect === 'RETURN' ? 1 : null,
    })
  }
  check(cp.outbox.length === required.size,'INDEX_LAG')
  const queue = byId(s.select('SVC_OUTBOX','QUEUED'), [root,...cp.outbox.map(o => o.outboxId)], r => r.native.recordId)
  const ids = cp.deliveries.map(d => d.launchId)
  const starts = byId(s.select('SVC_OUTBOX','RESERVED'), ids, row => row.native.launchId)
  const ends = byId(s.select('SVC_OUTBOX','SETTLED'), ids, row => row.native.launchId)
  const mothers = [{ outboxId: root, outboxKind: 'FORUM_BINDING', delivered: true }, ...cp.outbox]
  unique([...starts.values()], e => uuid(e.native.invocationId))
  const used = new Set()
  let thread
  for (const { outboxId, outboxKind, delivered } of mothers) {
    const queued = queue.get(outboxId)
    const { commandId, eventId } = queued.native
    const event = events.get(eventId)
    check(delivered && event && event.native.commandId === commandId && queued.native.outboxKind === outboxKind)
    via(queued, event)
    requireMaterials(queued,'OUTBOX')
    const row = s.json(queued,'OUTBOX')
    check(row.workflow_instance_id === root)
    if (outboxId !== root) {
      check(row.outbox_id === outboxId && row.outbox_kind === outboxKind && queued.native.outboxId === outboxId)
      matchQueued(required,queued,row)
    } else check(outboxKind === 'FORUM_BINDING' && event === chain[0])
    const group = cp.deliveries.filter(d => d.motherId === outboxId)
    check(group.length === (outboxId === root ? 2 : 1), 'OUTCOME_UNKNOWN')
    const order = new Set()
    for (const { launchId, routeId, inputDigest, outputDigest, statusCode } of group) {
      const send = starts.get(launchId)
      const result = ends.get(launchId)
      via(send, queued)
      via(result, send)
      requireMaterials(send, 'REQUEST')
      requireMaterials(result, 'RESPONSE ACK')
      check(send.objects[0].sha256 === inputDigest && result.objects[0].sha256 === outputDigest)
      const n = send.native
      check((n.outboxId ?? root) === outboxId && n.outboxKind === outboxKind && n.routeId === routeId)
      check(['1','2'].slice(0,group.length).includes(n.sendOrdinal) && !order.has(n.sendOrdinal))
      order.add(n.sendOrdinal)
      for (const key of ['routeId','outboxKind','outboxId','sendOrdinal','invocationId','activationId','nodeVisitId']) {
        check(result.native[key] === n[key] && (key !== 'activationId' && key !== 'nodeVisitId' || n[key] === queued.native[key]))
      }
      const ack = s.json(result,'ACK')
      check(result.native.outcome === 'DELIVERED' && statusCode === result.native.statusCode && /^2\d\d$/.test(statusCode))
      check(ack.launch === launchId && ack.route === routeId && String(ack.status) === statusCode && ack.processed_at &&
        ack.input_hash === inputDigest && ack.output_hash === outputDigest)
      if (n.outboxKind === 'EXECUTION_KICK') {
        check(routeId === 'POST /workflow-execution/kicks')
        identical(s.json(send,'REQUEST'), { workflowInstanceId:root, nodeVisitId:n.nodeVisitId, dispatchIntentId:n.activationId })
        identical(s.json(result,'RESPONSE'),{kicked:true})
      } else if (n.outboxKind === 'FORUM_EVENT') {
        check(thread && routeId === 'POST /api/threads/'+thread+'/messages')
        const request = s.json(send,'REQUEST')
        check(request.kind === 'comment' && string(request.content))
        identical(request.metadata,{workflowInstanceId:root,eventKey:row.event_key,eventType:row.payload.eventType})
        identical(s.json(result,'RESPONSE'),{accepted:true})
      } else if (n.sendOrdinal === '1') {
        check(routeId === 'GET /api/threads?contextType=workflow_instance&contextId='+root+'&limit=1')
        check(!s.bytes(send,'REQUEST').length)
        identical(s.json(result,'RESPONSE'),{items:[]})
      } else {
        const request = s.json(send,'REQUEST')
        check(routeId === 'POST /api/threads' && request.type === 'discussion' &&
          request.contextType === 'workflow_instance' && request.contextId === root)
        thread = uuid(s.json(result,'RESPONSE').thread.id)
      }
      used.add(launchId)
    }
  }
  check(thread && used.size === ids.length && !required.size, 'INDEX_LAG')
}

function checkTraffic(s, cp, pairs, local, record) {
  const ids = cp.calls.map(c => c.launchId)
  const traffic = byId(pairs.filter(p => p.body.recipient === 'svc'), ids, p => p.body.launchId)
  const witness = byId(local.svc, ids, c => c.launchId)
  const decisions = byId([...s.select('SVC_DECISION'), ...s.select('SVC_DISPATCH_READ')], ids, e => e.native.entryId)
  const writes = new Map()
  const dues = []
  const base = '/internal/v1/workflow-instances'
  const instance = base + '/' + cp.workflowInstanceId
  for (const { launchId, requestDigest, responseDigest, statusCode } of cp.calls) {
    const { receive, result, body, send } = traffic.get(launchId)
    const { actorPrincipalId, routeId } = body
    const observed = witness.get(launchId)
    check(observed.request === requestDigest && observed.response === responseDigest && String(observed.status) === statusCode)
    check(body.inputDigest === requestDigest && result.objects[0].sha256 === responseDigest && result.native.statusCode === statusCode)
    const decision = decisions.get(launchId)
    const n = decision.native
    via(decision, receive)
    via(result, decision)
    requireMaterials(receive, 'REQUEST')
    requireMaterials(result, 'RESPONSE')
    const response = s.json(result,'RESPONSE')
    const dispatch = routeId === 'GET /internal/v1/dispatch-intents/ready?limit=100'
    check(dispatch === (decision.kind === 'SVC_DISPATCH_READ'))
    if (routeId.startsWith('POST ')) {
      const creation = routeId === 'POST ' + base
      check(creation || routeId === 'POST ' + instance + '/transitions')
      if (statusCode === '401') {
        check(!creation && record.svc.transportCase === 'FirstTransition' &&
          actorPrincipalId === record.agents[0].principalId && n.outcome === 'REJECTED')
        continue // verifyToolTransfers pairs this refusal with its sole authorized retry.
      }
      check(n.outcome === 'APPLIED' && statusCode === (creation ? '201' : '200'))
      check(result.native.commandId === uuid(n.commandId) && !writes.has(n.commandId))
      requireMaterials(decision,'RECEIPT')
      const receipt = s.json(decision,'RECEIPT')
      check(receipt.command_id === n.commandId && receipt.command_type === n.commandType &&
        receipt.principal_id === actorPrincipalId && receipt.response_status === 200 &&
        receipt.receipt_status === 'COMPLETED')
      check(n.commandType === (creation ? 'CREATE_WORKFLOW_INSTANCE' : 'EXECUTE_WORKFLOW_TRANSITION'))
      // The command completes with 200 even when creation returns HTTP 201.
      // The transition DTO omits the database's explicit null escalation.
      check(!Object.hasOwn(response,'returnPolicyEscalation'))
      identical(receipt.response_body,creation ? response : { ...response, returnPolicyEscalation:null })
      check(response.workflowInstanceId === cp.workflowInstanceId && String(response.workflowStateVersion) === n.workflowStateVersion)
      writes.set(n.commandId, { actorPrincipalId, response, request:s.json(receive,'REQUEST'), decision, result, send, creation })
    } else {
      check(s.bytes(receive,'REQUEST').length === 0 && !n.commandId && !result.native.commandId)
      requireMaterials(decision,'')
      if (dispatch) {
        check(actorPrincipalId === record.schedulerPrincipalId && statusCode === '200')
        if (array(response.items).length) {
          const [item] = array(response.items,1)
          check(n.outcome === 'APPLIED' && item.readinessStatus === 'READY' && item.workflowInstanceId === cp.workflowInstanceId &&
            item.dispatchIntentId === n.activationId && item.nodeVisitId === n.nodeVisitId && item.ownerPrincipalId === n.assigneePrincipalId)
          dues.push({item, decision, result, send})
        } else check(n.outcome === 'NOOP' && !n.activationId)
      } else {
        check(record.agents.some(a => a.principalId === actorPrincipalId && a.agentId === send.native.agentId))
        if (routeId === 'GET ' + instance + '/owner-obligation') check(n.outcome === 'REJECTED' && statusCode === '404')
        else {
          check(routeId === 'GET ' + instance && n.outcome === 'NOOP' && statusCode === '200')
          const v = response.detail.instance
          check(v.workflow_instance_id === cp.workflowInstanceId && v.domain_id === record.domainId &&
            v.definition_version_id === record.definitionVersionId)
        }
      }
    }
  }
  check(writes.size === cp.commandIds.length && cp.commandIds.every(id => writes.has(id)))
  unique(cp.commandIds)
  return { writes, dues }
}

// A RETURN goes back to the first discover node, never to its original
// Visit. Match the original cause separately from the fresh target and
// compare all three independent serializations (request, submission, event).
function verifyAuthorSubmission(edge, ev, sub, causeVisitId) {
  const payload = edge.transition_effect === 'RETURN' ? {
    rootCauseNodeVisitId:causeVisitId,reasonCode:'NEEDS_REVISION',reason:'synthetic review',
  } : { result:'ok' }
  identical(sub.payload,payload)
  check(sub.payload_digest === hash(payload) && sub.context_revision_id === ev.context_revision_id)
  identical(ev.event_data,{
    transition_definition_id:edge.transition_id,transition_key:edge.transition_key,
    transition_effect:edge.transition_effect,source_node_id:edge.source_node_id,target_node_id:edge.target_node_id,
    source_node_visit_id:ev.source_node_visit_id,target_node_visit_id:ev.target_node_visit_id,
    context_revision_id:ev.context_revision_id,submission_payload_digest:sub.payload_digest,
  })
  check(hash(ev.event_data) === ev.event_data_digest)
}

export function verifyEventMaterials(s,event,root,index,version) {
  check(version === '2','UNPAIRED_BUILD')
  const common = 'EVENT INSTANCE DEFINITION CONTEXT'
  requireMaterials(event,index === 0 ? common+' CUSTODY_BIRTH' : common)
  if (index === 0) {
    check(event.objects.at(-1).sourceVersion === '1')
    identical(s.json(event,'CUSTODY_BIRTH'),{
      workflow_instance_id:root,remaining:2,human_reset_at:null,resumed_visit_id:null,resumed_at:null,
    })
  }
}

export function verifyService(cut, pairs, { record, svcCheckpoint: cp, local }) {
  const count = taskCount(record)
  const source = cut.sources.svc
  const s = facts(source)
  const root = cut.root[2]
  check(cp.workflowInstanceId === root && cp.fenced && cp.checkpointDigest === source.manifest.closure.checkpointDigest)
  controlCensus(source,cp.census)
  const { writes, dues } = checkTraffic(s, cp, pairs, local, record)
  const events = byId(s.select('SVC_EVENT'), array(cp.eventIds,count+1), e => e.native.eventId)
  const opened = byId(s.select('SVC_VISIT','OPENED'), array(cp.nodeVisitIds,count+1), e => e.native.nodeVisitId)
  const active = byId(s.select('SVC_ACTIVATION','OPENED'), array(cp.activationIds,count), e => e.native.activationId)
  const closed = byId(s.select('SVC_ACTIVATION','CLOSED'),cp.activationIds,e => e.native.activationId)
  const tasks = byId(s.select('SVC_ACTIVATION','OPENED'), s.select('SVC_VISIT','CLOSED').map(v => v.native.nodeVisitId),
    e => e.native.nodeVisitId)
  const submitted = byId(s.select('SVC_SUBMISSION'), array(cp.submissionIds,count), e => e.native.submissionId)
  const chain = [...events.values()].sort((a,b) => Number(a.native.eventSequence) - Number(b.native.eventSequence))
  const [checkpoint] = array(s.select('SVC_CHECKPOINT'),1)
  const visits = []
  byId(chain,cp.commandIds,e => e.native.commandId)
  byId(chain,cp.nodeVisitIds,e => e.native.nodeVisitId)
  byId(chain.slice(1),cp.submissionIds,e => e.native.submissionId)
  const expectedEdges = new Map()
  let graph,route
  const jobs = []
  for (const [i, event] of chain.entries()) {
    const n = event.native
    const command = writes.get(n.commandId)
    const response = command.response
    const sender = i ? actorFor(record,i-1) : undefined
    const actor = i ? sender.principalId : record.creatorPrincipalId
    check(command.creation === (i === 0) && actor === command.actorPrincipalId)
    via(event, command.decision)
    via(command.result, event)
    verifyEventMaterials(s,event,root,i,source.manifest.catalog.sourceVersion)
    const ev = s.json(event,'EVENT')
    visits.push({ ...n,sourceNodeVisitId:ev.source_node_visit_id })
    const state = s.json(event,'INSTANCE')
    const def = s.json(event,'DEFINITION')
    if (!i) {
      route = deriveRoute(record.definitionVersionId,def,record.transitions,
        record.transitions.map((_,k) => actorFor(record,k).principalId))
      if (record.fixture) identical(route,verifySerialGraph(record,def).slice(0,route.length))
    }
    graph ??= def
    identical(graph,def)
    check(def.version.definition_version_id === record.definitionVersionId)
    const context = s.json(event,'CONTEXT')
    check(state.workflow_instance_id === root && ev.workflow_instance_id === root && context.workflow_instance_id === root)
    check(n.definitionVersionId === record.definitionVersionId && state.definition_version_id === record.definitionVersionId &&
      state.domain_id === record.domainId && state.created_by_principal_id === record.creatorPrincipalId)
    check(ev.event_id === n.eventId && ev.command_id === n.commandId && ev.actor_principal_id === actor &&
      n.eventType === ev.event_type && n.eventType === (i ? 'WORKFLOW_TRANSITION_COMMITTED' : 'INSTANCE_CREATED'))
    check(n.eventSequence === String(i+1) && ev.event_sequence === i+1 && response.eventSequence === i+1 &&
      n.workflowStateVersion === String(i+1) && state.workflow_state_version === i+1 &&
      ev.new_workflow_state_version === i+1 && response.workflowStateVersion === i+1)
    check(ev.context_revision_id === n.contextRevisionId && context.context_revision_id === n.contextRevisionId &&
      state.current_context_revision_id === n.contextRevisionId && response.currentContextRevisionId === n.contextRevisionId)
    const visit = opened.get(uuid(n.nodeVisitId))
    check(ev.target_node_visit_id === n.nodeVisitId && state.current_node_visit_id === n.nodeVisitId &&
      response.currentNodeVisitId === n.nodeVisitId && visit.native.eventId === n.eventId)
    via(visit,event)
    requireMaterials(visit,'VISIT')
    const v = s.json(visit,'VISIT')
    const nodeId = i ? ev.to_node_id : ev.event_data.initial_node_id
    if (route) {
      check(nodeId === route[i] && (!i || ev.from_node_id === route[i-1]))
      if (record.fixture === 'AuthorReview') {
        check(v.visit_number === route.slice(0,i+1).filter(id => id === nodeId).length &&
          v.entered_by_transition_id === (i ? record.transitions[i-1] : null))
        if (i) {
          const edge = one(graph.transitions,r => r.transition_id === record.transitions[i-1])
          check(ev.transition_effect === edge.transition_effect && ev.old_workflow_state_version === i &&
            command.send.native.agentId === sender.agentId && command.send.native.nodeVisitId === ev.source_node_visit_id)
          expectedEdges.set(n.eventId,edge)
        }
      } else if (i) check(ev.transition_effect === 'ADVANCE')
    }
    check(v.workflow_instance_id === root && v.node_visit_id === n.nodeVisitId && v.node_id === uuid(nodeId) &&
      visit.native.definitionVersionId === n.definitionVersionId && visit.native.contextRevisionId === n.contextRevisionId)
    const assigned = i < count ? actorFor(record,i).principalId : undefined
    check((v.assignee_principal_id ?? undefined) === assigned && visit.native.assigneePrincipalId === assigned)
    if (!i) {
      check(!ev.source_node_visit_id && !ev.submission_id && !n.submissionId)
      identical(context.payload, command.request.contextPayload)
    } else {
      const sourceId = chain[i-1].native.nodeVisitId
      const completed = one(s.select('SVC_VISIT','CLOSED'), row => row.native.nodeVisitId === sourceId)
      via(completed,event)
      via(completed,opened.get(sourceId))
      check(completed.native.eventId === n.eventId && completed.native.assigneePrincipalId === actor)
      identical(s.json(completed,'VISIT'),s.json(opened.get(sourceId),'VISIT'))
      const activation = tasks.get(sourceId)
      const { activationId } = activation.native
      const done = closed.get(activationId)
      via(activation, opened.get(sourceId))
      via(done, completed)
      via(done, activation)
      check(active.get(activationId) === activation && activation.native.eventId === chain[i-1].native.eventId &&
        done.native.eventId === n.eventId && done.native.nodeVisitId === sourceId && done.native.assigneePrincipalId === actor)
      const { closure, ...row } = s.json(done,'ACTIVATION')
      identical(row,s.json(activation,'ACTIVATION'))
      check(row.workflow_instance_id === root && row.node_visit_id === sourceId && row.activation_id === activationId &&
        row.owner_principal_id === actor && activation.native.assigneePrincipalId === actor && closure.command_id === n.commandId)
      check(ev.source_node_visit_id === sourceId && response.sourceNodeVisitId === sourceId &&
        response.submissionId === n.submissionId && ev.submission_id === n.submissionId)
      const submission = submitted.get(n.submissionId)
      via(submission,event)
      requireMaterials(submission,'SUBMISSION')
      const sub = s.json(submission,'SUBMISSION')
      check(sub.workflow_instance_id === root && sub.submission_id === n.submissionId && sub.author_principal_id === actor &&
        sub.source_node_visit_id === sourceId && sub.transition_id === record.transitions[i-1] &&
        submission.native.nodeVisitId === sourceId && submission.native.commandId === n.commandId && submission.native.eventId === n.eventId)
      identical(command.request, { transitionDefinitionId:sub.transition_id, expectedWorkflowStateVersion:i, submissionPayload:sub.payload })
      if (record.fixture === 'AuthorReview') {
        check(submission.native.contextRevisionId === n.contextRevisionId)
        verifyAuthorSubmission(expectedEdges.get(n.eventId),ev,sub,chain[0].native.nodeVisitId)
      }
      const reads = dues.filter(d => d.item.dispatchIntentId === activationId)
      for (const read of array(reads,record.model.retryDelayMs && i === 1 ? 4 : 2)) {
        via(read.decision, activation)
        check(read.item.nodeVisitId === sourceId && read.item.ownerPrincipalId === actor)
      }
      jobs.push({ command, activationId, reads, sourceId, actor, version:i })
    }
  }
  check(dues.length === jobs.reduce((n,j) => n+j.reads.length,0) && jobs.length === count && array(record.transitions,count))
  checkOutbox(s,cp,events,chain,active,record.transitions,expectedEdges)
  verifyVisitChain(visits,checkpoint.native.workflowStateVersion)
  check(checkpoint.native.recordId === root && checkpoint.native.workflowStateVersion === String(count+1))
  requireMaterials(checkpoint,'')
  return { jobs, origin:writes.get(chain[0].native.commandId) }
}
