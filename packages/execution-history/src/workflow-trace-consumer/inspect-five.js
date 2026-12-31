import { createHash } from 'node:crypto'

/**
 * Isolated serial and author-review consumer. Use the already granted, single-use view synchronously.
 * Only the batch commitment and checked counts can leave the managed receiver.
 */
export function inspectDelivery(trace,fixture) {
  class Mismatch extends Error { constructor() { super('DELIVERY_MISMATCH') } }
  const check = ok => { if (!ok) throw new Mismatch() }
  try {
    const sha = bytes => createHash('sha256').update(bytes).digest('hex')
    const pair = fixture === 'AuthorReview'
    check(pair || fixture === 'SerialFive')
    const hash = createHash('sha256').update(pair ? 'WTI/author-review/observed/1\n' : 'WTI/podcast-five/observed/1\n')
    const stable = v => JSON.stringify(v, (_, x) => x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.keys(x).sort().map(k => [k,x[k]])) : x)
    const equal = (a,b) => check(stable(a) === stable(b))
    const include = (...tuple) => hash.update(stable(tuple)).update('\n')
    const bytes = parts => {
      const chunks = []
      let size = 0
      for (const b of parts) {
        check(Buffer.isBuffer(b) && (size += b.length) <= 16*1024*1024)
        chunks.push(b)
      }
      return Buffer.concat(chunks,size)
    }
    const utf8 = b => new TextDecoder('utf-8',{fatal:true}).decode(b)
    const json = b => JSON.parse(utf8(b))
    const one = (rows,match = () => true) => {
      const hits = rows.filter(match)
      check(hits.length === 1)
      return hits[0]
    }
    const distinct = new Set()
    function fresh(group,id) {
      const key = group + '/' + id
      check(typeof id === 'string' && id.length && !distinct.has(key))
      distinct.add(key)
    }
    function original(row,stage = row.stage) {
      const obj = one(row.objects,x => x.stage === stage)
      const b = bytes(trace.original(row,stage))
      check(String(b.length) === obj.byteLength && sha(b) === obj.sha256)
      return b
    }
    const bind = (a,b,keys) => { for (const k of keys.split(' ')) check(a[k] !== undefined && a[k] === b[k]) }
    const project = (a,b,methods) => {
      for (const method of methods.split(' ')) check(bytes(a[method]()).equals(bytes(b[method]())))
    }
    const root = trace.manifest.root
    const instance = root[2]
    check(root[3] === '1' && trace.finished.body.EOF === true)
    const history = [...trace.execution()]
    const select = kind => history.filter(e => e.kind === kind)
    const sessions = [...trace.sessions()]
    const rows = [...trace.submissions()].sort((x,y) => Number(x.event.native.eventSequence)-Number(y.event.native.eventSequence))
    const chain = select('SVC_EVENT').sort((x,y) => Number(x.native.eventSequence)-Number(y.native.eventSequence))
    const plans = select('EXECUTION').filter(e => e.native.eventType === 'attempt_planned')
    const transfers = select('TRANSFER').filter(e => e.handoff.body.recipient === 'svc' && e.native.callId)
    const tasks = chain.length - 1
    check((tasks === 5 || (pair && tasks === 6)) && chain[0].native.eventType === 'INSTANCE_CREATED' &&
      plans.length === tasks && sessions.length === (pair ? 2 : tasks) && trace.participants.length === tasks &&
      rows.length === tasks && select('SVC_SUBMISSION').length === tasks)
    const slot = i => pair ? (i === 4 ? 1 : 0) : i
    const count = {submissions:rows.length,sessions:sessions.length,workflowAttempts:0,sessionRows:0,
      modelSteps:0,modelRequests:0,modelRetries:0,modelFailures:0,toolCalls:0,toolStages:0,toolTransports:0,toolTransportRetries:0}
    function record(e) {
      equal(e.root,root)
      fresh('event',stable(e.eventKey))
      const objects = e.objects.map(o => [o.stage,o.byteLength,sha(original(e,o.stage))])
      include(e.eventKey,e.kind,e.stage,e.native,e.parents,e.handoff?.body ?? null,objects)
    }
    for (const e of history) record(e)
    for (const [i,e] of chain.entries()) {
      check(e.native.eventSequence === String(i+1) && e.native.workflowStateVersion === String(i+1))
      for (const k of ['nodeVisitId','commandId','eventId']) fresh(k,e.native[k])
    }
    function parseReply(body,first,tool) {
      let done=false, finish=null, id=null, name=null, args='', text=''
      for (const line of utf8(body).split(/\r?\n/)) {
        if (!line.trim()) continue
        check(!done && line.startsWith('data:'))
        const data=line.slice(5).trim()
        if (data==='[DONE]') { done=true; continue }
        const {choices}=JSON.parse(data)
        if (!choices.length) continue
        const choice=one(choices)
        check(!finish && choice.index===0)
        const delta=choice.delta ?? {}
        if (delta.content != null) { check(typeof delta.content==='string'); text+=delta.content }
        for (const part of delta.tool_calls ?? []) {
          check(part.index===0 && (!part.id || part.id===tool.callId) && (!part.function?.name || part.function.name===tool.toolName))
          id=part.id || id
          name=part.function?.name || name
          const fragment=part.function?.arguments ?? ''
          check(typeof fragment==='string')
          args+=fragment
        }
        if (choice.finish_reason) finish=choice.finish_reason
      }
      check(done && finish===(first?'tool_calls':'stop'))
      if (first) check(id===tool.callId && name===tool.toolName && !text && Buffer.from(args).equals(bytes(tool.arguments())))
      else check(!id && !name && !args && text.length)
      return {finish,args,text}
    }
    // Verify each native partition once. Split on signed delivery, since some
    // events (including the first inbox row) have no native turn coordinate.
    const streams=new Map()
    function open(session,index) {
      const {agentId:agent,trajectoryEpoch}=session
      fresh('agent',agent)
      fresh('epoch',trajectoryEpoch)
      fresh('actor',session.participant.actorPrincipalId)
      const turns=[...session.attempts()]
      const size=rows.filter((_,i)=>slot(i)===index).length
      check(turns.length===size)
      const events=[...session.events()]
      for (const [j,e] of events.entries()) {
        check(e.native.agentId===agent && e.native.sessionId==='main' && e.native.trajectoryEpoch===session.trajectoryEpoch)
        equal(e.eventKey,['harness',events[0].eventKey[1],'1',String(j+1),'0'])
        record(e)
      }
      const cuts=events.flatMap((e,j)=>e.kind==='TRANSFER' && e.stage==='RECEIVE' ? [j] : [])
      check(cuts[0]===0 && cuts.length===size)
      const flush=events.filter(e=>e.kind==='SESSION' && e.stage==='FLUSH').at(-1)
      const lines=[...session.messages()]
      const jsonl=lines.map((e,j)=>{
        const raw=original(e)
        const obj=json(raw)
        check(raw.at(-1)===10 && raw.indexOf(10)===raw.length-1 &&
          (j===0 ? obj.type==='session' && obj.id==='main' : obj.seq===j-1 && obj.type===e.native.eventType))
        return obj
      })
      count.sessionRows+=jsonl.length
      const whole=bytes(session.history())
      check(whole.equals(Buffer.concat(lines.map(e=>original(e)))) &&
        json(original(flush)).rowDigest===sha(whole))
      const header=one(jsonl,e=>e.type==='request/header').data.header
      equal([...session.modelAttempts()].map(m=>m.invocationId),turns.flatMap(t=>[...t.modelAttempts()].map(m=>m.invocationId)))
      return {events,cuts,turns,whole,header,prior:[],cursor:0}
    }
    for (const [i,row] of rows.entries()) {
      const {event,submission,decision,submissionId}=row
      const index=slot(i)
      const session=sessions[index]
      if (!streams.has(index)) streams.set(index,open(session,index))
      const state=streams.get(index)
      const {cuts,turns,header,whole}=state
      const j=state.cursor++
      const turn=turns[j]
      const participant=trace.participants[i]
      bind(session,participant,'agentId sessionId trajectoryEpoch')
      bind(session.participant,participant,'actorPrincipalId')
      const actor=participant.actorPrincipalId
      const agent=session.agentId
      const visit=turn.nodeVisitId
      check(session.sessionId==='main' && row===trace.submission(submissionId) && event===chain[i+1] &&
        submission===one(select('SVC_SUBMISSION'),e=>e.native.submissionId===submissionId))
      bind(row.session,session,'agentId sessionId trajectoryEpoch')
      bind(row.attempt,turn,'turn generation nodeVisitId attemptId turnExecutionId requestId dispatchIntentId messageId callId')
      bind(turn,participant,'turn generation nodeVisitId attemptId turnExecutionId requestId dispatchIntentId messageId callId')
      check(visit===chain[i].native.nodeVisitId && turn.generation==='1' && turn.turn===String(j+1) &&
        turn.attemptId==='wfeat-'+sha(visit.toLowerCase()).slice(0,24) && turn.requestId===turn.attemptId)
      for (const [key,id] of Object.entries({submissionId,turn:turn.turnExecutionId,
        attempt:turn.attemptId,message:turn.messageId,intent:turn.dispatchIntentId})) fresh(key,id)
      check(row.plan===one(plans,p=>p.native.attemptId===turn.attemptId) && one(row.plans)===row.plan)
      const plan=json(original(row.plan,'LEDGER'))
      check(plan.nodeVisitId===visit && plan.attemptId===turn.attemptId && plan.workflowInstanceId===instance &&
        plan.ownerPrincipalId===actor && plan.dispatchIntentId===turn.dispatchIntentId && (plan.generation ?? 1)===1)
      count.workflowAttempts++
      const events=state.events.slice(cuts[j],cuts[j+1])
      check(events.at(-1).stage==='SETTLE' && events.at(-1).kind==='TRANSFER')
      const jsonl=events.filter(e=>e.kind==='SESSION' && e.stage==='EVENT').map(e=>json(original(e)))
      const named=(kind,stage)=>events.filter(e=>e.kind===kind && e.stage===stage)
      const data=type=>one(jsonl,e=>e.type===type).data
      const user=data('user/message')
      const prompt=json(original(one(named('TRANSFER','RECEIVE'))))
      check(user.id===turn.messageId && user.source.nodeVisitId===visit && user.source.attemptId===turn.attemptId &&
        prompt.params.turnExecutionId===turn.turnExecutionId && prompt.agentId===agent &&
        prompt.transition.expectedWorkflowStateVersion===i+1 && prompt.transition.workflowInstanceId===instance)
      equal(user.source,prompt.params.messageOrigin)
      equal(user.content,prompt.params.contentBlocks)
      const tool=one([...turn.toolCalls()])
      count.toolCalls++
      fresh('invocation',tool.invocationId)
      check(tool.toolName==='workflow_execute' && tool.callId===turn.callId && tool.attemptOrdinal==='1' && tool.retryOf===null)
      bind(tool,turn,'turn generation attemptId turnExecutionId')
      bind(row.tool,tool,'invocationId callId turnExecutionId attemptId toolName')
      project(row.tool,tool,'arguments input output returned presented')
      const toolRows=[...session.tools()].filter(e=>e.native.turn===turn.turn)
      const stages=['ARGUMENTS','POLICY','ENTER','INPUT','OUTPUT','RETURN','PRESENT','SETTLE']
      equal(toolRows.map(e=>e.stage),stages)
      const t=Object.fromEntries(toolRows.map((e,k)=>{
        bind(e.native,tool,'invocationId callId toolName attemptOrdinal retryOf turn')
        check(e===one(named('TOOL',e.stage)) && e.native.outcome===([0,2,3].includes(k)?'OPEN':'OK'))
        count.toolStages++
        return [e.stage,original(e)]
      }))
      for (const [name,stage] of Object.entries({arguments:'ARGUMENTS',input:'INPUT',output:'OUTPUT',returned:'RETURN',presented:'PRESENT'}))
        check(bytes(tool[name]()).equals(t[stage]))
      const args=json(t.ARGUMENTS), shown=json(t.PRESENT), answer=json(t.RETURN)
      const {callId}=tool
      equal(args,{operation:'transition',...prompt.transition})
      equal(json(t.POLICY),{allowed:true,callId})
      equal(json(t.ENTER),args)
      equal(json(t.INPUT),{agentId:agent,turnExecutionId:turn.turnExecutionId,callId,
        params:{capabilityId:tool.toolName,operation:'transition',args:prompt.transition}})
      equal(json(t.OUTPUT),{ok:true,result:answer})
      equal(json(t.SETTLE),{callId,messageId:shown.id})
      equal(shown,data('tool/result').message)
      const block=one(shown.content)
      check(shown.source.callId===callId && !block.isError && block.type==='tool-result' && block.toolCallId===callId &&
        data('tool/call').callId===callId && Buffer.from(data('tool/call').arguments).equals(t.ARGUMENTS))
      const presentation=block.content.map(c=>{check(c.type==='text'); return c.text}).join('')
      const actual=[...turn.modelAttempts()]
      const starts=named('MODEL','PREPARE')
      check(actual.length===starts.length && events.filter(e=>e.kind==='TOOL').length===stages.length)
      const firstStep=actual.filter(m=>m.step==='1')
      const indexed=[...row.generators,row.following]
      const expected=i===0?['503','200','200']:i===4?['200','503','200']:['200','200']
      equal(actual.map(m=>m.statusCode),expected)
      check(firstStep.length===(i===0?2:1) && row.generators.length===firstStep.length)
      const retryEvents=jsonl.filter(l=>l.type==='llm/retry')
      const resumed=jsonl.filter(l=>l.type==='llm/retry-started')
      check(retryEvents.length===actual.length-2 && resumed.length===retryEvents.length)
      const modelRows=events.filter(e=>e.kind==='MODEL')
      const current=[{role:'user',content:one(user.content).text}]
      let consumed=0,prior=-1,planned
      for (const [k,m] of actual.entries()) {
        count.modelRequests++
        fresh('invocation',m.invocationId)
        bind(m,turn,'turn attemptId generation turnExecutionId')
        const first=k<firstStep.length
        const step=first?'1':'2'
        const retry=k>0 && actual[k-1].statusCode==='503'
        const failure=m.statusCode==='503'
        check(m.step===step && m.attemptOrdinal===(retry?'2':'1') && m.retryOf===(retry?actual[k-1].invocationId:null) &&
          m.outcome===(failure?'ERROR':'OK'))
        if (retry) {
          count.modelRetries++
          check(bytes(m.request()).equals(bytes(actual[k-1].request())))
          const scheduled=one(retryEvents).data
          const started=one(resumed).data
          check(scheduled.retryId===started.retryId && scheduled.failure.status===503 &&
            String(scheduled.step)===step && String(started.step)===step)
        } else count.modelSteps++
        const projection=first ? indexed[k] : !failure ? row.following : null
        if (projection) {
          bind(projection,m,'invocationId attemptId turnExecutionId statusCode step attemptOrdinal retryOf')
          project(projection,m,'request responseHeader response')
        }
        const segment=modelRows.filter(e=>e.native.invocationId===m.invocationId)
        const pos=events.indexOf(starts[k])
        check(segment.length>=5 && pos>prior && segment[0]===starts[k])
        const middle=segment.slice(3,-1)
        equal(segment.map(e=>e.stage),['PREPARE','SEND','RECEIVE',...middle.map(()=>'CHUNK'),'SETTLE'])
        for(const [j,e] of segment.entries()){
          check(events[pos+j]===e && e.native.statusCode===(j<2?null:m.statusCode))
          bind(e.native,m,'step turn invocationId attemptOrdinal retryOf')
        }
        consumed+=segment.length
        prior=pos+segment.length-1
        check(first?prior<events.indexOf(toolRows[0]):pos>events.indexOf(toolRows.at(-1)))
        const payload=bytes(m.request()), response=bytes(m.response()), meta=bytes(m.responseHeader())
        check(payload.equals(original(segment[1])) && meta.equals(original(segment[2])) &&
          String(json(meta).status)===m.statusCode)
        let offset=0
        for (const e of middle) {
          const part=original(e)
          check(e.native.offset===String(offset) && part.length && part.equals(response.subarray(offset,offset+part.length)))
          offset+=part.length
        }
        const end=json(original(segment.at(-1)))
        check(offset===response.length && end.eof===true && end.byteLength===String(offset) && end.done===!failure)
        const req=json(payload)
        check(req.model===header.config.model && req.stream===true && req.thinking.type==='disabled')
        equal(req.messages,[{role:'system',content:header.system},...state.prior,...current])
        const {name,description,parameters}=one(header.tools)
        equal(req.tools,[{type:'function',function:{name,description,parameters}}])
        include('model',i,k,m.invocationId,m.attemptOrdinal,m.retryOf,m.statusCode,sha(payload),sha(response))
        if (failure) { count.modelFailures++; check(end.finish===null && json(response).error.message==='retry once'); continue }
        const parsed=parseReply(response,first,tool)
        check(parsed.finish===end.finish)
        if (first) {
          planned=parsed
          current.push({role:'assistant',content:'',tool_calls:[{id:callId,type:'function',
            function:{name:tool.toolName,arguments:planned.args}}]}, {role:'tool',tool_call_id:callId,content:presentation})
          bind(row.model,m,'invocationId attemptId turnExecutionId statusCode step')
          project(row.model,m,'request responseHeader response')
        } else {
          const final=json(original(events.at(-1)))
          state.prior.push(...current,{role:'assistant',content:parsed.text})
          check(final.reply===parsed.text && final.turnExecutionId===turn.turnExecutionId && final.messageId===turn.messageId)
        }
      }
      check(consumed===modelRows.length)
      const servicePath='/internal/v1/workflow-instances/'+instance
      const sends=[...tool.transports()]
      const statuses=i===0 && trace.coverage.toolTransports==='11'?['404','401','200']:['404','200']
      equal(sends.map(s=>s.statusCode),statuses)
      check(row.sends.length===sends.length)
      const frames=transfers.filter(e=>e.native.turnExecutionId===turn.turnExecutionId)
      check(frames.length===2*sends.length)
      let applied
      for (const [j,send] of sends.entries()) {
        const [sent,received]=frames.slice(2*j,2*j+2)
        check(sent.stage==='SEND' && received.stage==='SETTLE')
        const h=sent.handoff.body
        const retry=j===2
        const keys='launchId invocationId operationId routeId attemptOrdinal retryOf'
        bind(h,send,keys)
        bind(row.sends[j],send,keys+' statusCode')
        project(row.sends[j],send,'request response')
        fresh('invocation',send.invocationId)
        fresh('launch',send.launchId)
        check(send.routeId===(j?'POST '+servicePath+'/transitions':'GET '+servicePath+'/owner-obligation') &&
          h.actorPrincipalId===actor && send.attemptOrdinal===(retry?'2':'1') &&
          send.retryOf===(retry?sends[1].invocationId:null))
        equal(received.handoff,sent.handoff)
        for (const e of [sent,received]) {
          bind(e.native,turn,'nodeVisitId attemptId turnExecutionId callId')
          check(e.native.agentId===agent && e.native.toolName===tool.toolName)
        }
        const incoming=one(select('SVC_INGRESS'),e=>e.native.entryId===send.launchId)
        const outgoing=one(select('SVC_RESPONSE'),e=>e.native.entryId===send.launchId)
        const result=one(select('SVC_DECISION'),e=>e.native.entryId===send.launchId)
        equal(incoming.handoff,sent.handoff)
        const body=bytes(send.request()),reply=bytes(send.response())
        check(body.equals(original(sent,'REQUEST')) && body.equals(original(incoming,'REQUEST')) &&
          reply.equals(original(received,'RESPONSE')) && reply.equals(original(outgoing,'RESPONSE')) &&
          h.inputDigest===sha(body) && received.native.statusCode===send.statusCode &&
          outgoing.native.statusCode===send.statusCode && reply.length)
        if (retry) {
          count.toolTransportRetries++
          check(send.operationId===sends[1].operationId && body.equals(bytes(sends[1].request())))
        } else fresh('operation',send.operationId)
        if (j) equal({workflowInstanceId:instance,...json(body)},prompt.transition)
        else check(!body.length)
        if (send.statusCode==='200') {
          check(result===decision && result.native.outcome==='APPLIED')
          bind(row.applied,send,keys+' statusCode')
          project(row.applied,send,'request response')
          applied=json(reply)
        } else check(result.native.outcome==='REJECTED')
        include('transport',i,j,h.invocationId,h.launchId,h.operationId,h.attemptOrdinal,h.retryOf,send.statusCode,
          sha(body),sha(reply))
        count.toolTransports++
      }
      const sub=json(original(submission,'SUBMISSION'))
      const committed=json(original(event,'EVENT'))
      const receipt=json(original(decision,'RECEIPT'))
      check(sub.workflow_instance_id===instance && sub.source_node_visit_id===visit &&
        sub.author_principal_id===actor && sub.submission_id===submissionId &&
        sub.transition_id===prompt.transition.transitionDefinitionId &&
        event.native.submissionId===submissionId && submission.native.nodeVisitId===visit &&
        committed.event_id===event.native.eventId && committed.source_node_visit_id===visit &&
        committed.target_node_visit_id===event.native.nodeVisitId && committed.submission_id===submissionId &&
        committed.command_id===receipt.command_id && receipt.command_id===decision.native.commandId &&
        receipt.response_status===200 && receipt.receipt_status==='COMPLETED' &&
        applied.workflowInstanceId===instance && applied.sourceNodeVisitId===visit &&
        applied.submissionId===submissionId && applied.workflowStateVersion===i+2 && applied.eventSequence===i+2)
      equal(sub.payload,prompt.transition.submissionPayload)
      if (pair) {
        const effect=tasks===6 && i>=4 ? (i===4 ? 'RETURN' : 'TERMINATE') : 'ADVANCE'
        const cause=chain[0].native.nodeVisitId
        const payload=effect==='RETURN' ?
          {rootCauseNodeVisitId:cause,reasonCode:'NEEDS_REVISION',reason:'synthetic review'} : {result:'ok'}
        equal(sub.payload,payload)
        check(committed.transition_effect===effect && committed.event_data.transition_effect===effect &&
          applied.currentNodeVisitId===event.native.nodeVisitId && receipt.principal_id===actor)
        if (effect==='RETURN') {
          const first=json(original(rows[0].visit,'VISIT'))
          const next=json(original(rows[i+1].visit,'VISIT'))
          check(first.node_visit_id===cause && first.visit_number===1 && first.node_id===next.node_id &&
            next.node_visit_id===applied.currentNodeVisitId && next.node_visit_id!==cause && next.visit_number===2 &&
            next.entered_by_transition_id===sub.transition_id && next.assignee_principal_id===trace.participants[0].actorPrincipalId)
        }
      }
      equal(answer,{ok:true,result:applied})
      equal(receipt.response_body,{...applied,returnPolicyEscalation:null})
      include('submission',i+1,submissionId,visit,turn.attemptId,turn.turnExecutionId,sha(whole))
    }
    check(transfers.length===2*count.toolTransports && count.toolStages===8*tasks && count.modelSteps===2*tasks &&
      count.modelRequests===2*tasks+2 && count.modelFailures===2 && count.modelRetries===2 &&
      count.workflowAttempts===tasks && count.toolCalls===tasks)
    const counts=Object.fromEntries(Object.entries(count).map(([k,v])=>[k,String(v)]))
    for(const k of ['workflowAttempts','sessions','sessionRows','modelRequests','modelFailures','modelRetries','toolCalls','toolTransports'])
      check(counts[k]===trace.coverage[k])
    include('counts',counts)
    check(trace.finished.body.EOF===true)
    return {digest:hash.digest('hex'),counts}
  } catch (error) {
    if (error instanceof Mismatch) throw error
    throw new Mismatch()
  }
}
