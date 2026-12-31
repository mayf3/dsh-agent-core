import { createHash } from 'node:crypto'
import { check, array, hashBytes, hash, uuid, same, unique, string } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { facts, one, byId, identical } from './facts.js'
import { exactTape } from '../workflow-trace-validation/conservation.js'
import { verifyModels } from './verify-model.js'

function readNative(stream, h, process, job) {
  const { sessionSha256, rows, objects, ledgerDigest, censusDigest, ...worker } = process
  const raw = createHash('sha256')
  const ledger = []
  const events = []
  const delivered = []
  let turn = null
  let step = null
  let seq = null
  let flushed = 0
  const { reply, cwd } = job.prompt
  let messageId
  array(stream, objects.length)
  for (const [i,e] of stream.entries()) {
    const n = e.native
    const { kind, stage } = e
    check(n.agentId === worker.agentId && n.trajectoryEpoch === worker.trajectoryEpoch && n.sessionId === 'main')
    check(same(e.eventKey, ['harness',worker.streamId,'1',String(i+1),'0']))
    const [{ byteLength, sha256, chunkMap, ...rest }] = array(e.objects,1)
    identical(objects[i], {kind, stage, invocationId:n.invocationId, byteLength, sha256})
    const bytes = h.bytes(e,stage)
    check(sha256 === hashBytes(bytes))
    const data = chunkMap.map(p => ({...p,data:bytes.subarray(Number(p.offset),Number(p.offset)+Number(p.byteLength)).toString('base64url')}))
    ledger.push([e.eventKey,hash({...e, objects:[{...rest, byteLength, sha256, chunkMap:data}]})])
    if (kind === 'TRANSFER' && stage === 'RECEIVE') {
      if (i) check(events.length === flushed && events.at(-1)?.type === 'turn/end')
      messageId = string(n.messageId)
      turn = step = null
    }
    if (kind === 'SESSION') {
      const item = h.json(e,stage)
      const ids = []
      check(n.outcome === 'OK' && n.invocationId === null)
      if (stage === 'OPEN' || stage === 'EVENT') {
        check(bytes.at(-1) === 10 && bytes.indexOf(10) === bytes.length-1)
        raw.update(bytes)
        if (stage === 'OPEN') {
          check(i === 1 && item.type === 'session' && item.version === 0 && item.id === 'main' &&
            item.cwd === cwd && !item.parentSession && !item.seedLength && n.eventType === 'session')
        } else {
          const {type,data} = item
          check(item.seq === events.length && n.eventType === type)
          seq = String(item.seq)
          if (data.turn !== undefined) turn = String(data.turn)
          if (data.step !== undefined) step = String(data.step)
          if (type === 'agent/inbox/spliced') ids.push(...data.inserted.map(m => m.id))
          else if (type === 'user/message') ids.push(data.id)
          else if (data.message?.id) ids.push(data.message.id)
          delivered.push([seq,{seq,eventType:type,sha256}])
          events.push(item)
        }
      } else if (stage === 'FLUSH') {
        check(events.length > flushed && n.eventType === null)
        flushed = events.length
        identical(item,{rowDigest:raw.copy().digest('hex'),count:String(flushed),messageId})
      } else {
        check(stage === 'CLOSE' && i === stream.length-2 && n.eventType === null && flushed === events.length)
        identical(item, { exitCode:0, signal:null, process:worker, replyDigest:hashBytes(Buffer.from(reply)) })
      }
      identical(n.messageIds,ids)
    }
    check(n.turn === turn && n.step === step && n.seq === seq)
  }
  check(stream[1].stage === 'OPEN' && stream.at(-2).stage === 'CLOSE')
  check(exactTape(rows.map(row => [row.seq,row]),delivered),'DIGEST_MISMATCH')
  check(hash(ledger) === ledgerDigest && raw.digest('hex') === sessionSha256 && events.length === rows.length, 'DIGEST_MISMATCH')
  return events
}

function session(events, job, {turn,defer}) {
  const of = type => events.filter(e => e.type === type)
  const order = events.map(e => e.type).filter(t => !['assistant/chunk','llm/retry','llm/retry-started'].includes(t))
  identical(order, ['agent/inbox/spliced','turn/start','agent/inbox/spliced','step/start','user/message',
    ...(turn === 1 ? ['request/header','request/context'] : []),'assistant/message',
    ...(defer ? [] : ['tool/call','tool/result','step/end','step/start','assistant/message']),'step/end','turn/end'])
  const [inbox, taken] = of('agent/inbox/spliced').map(e => e.data)
  check(inbox.target === 'next-turn' && !inbox.removedCount && taken.target === 'next-turn' &&
    taken.removedCount === 1 && !taken.inserted.length && !taken.outcome)
  const [{data:user}] = of('user/message')
  identical(inbox.inserted,[user])
  identical(user.source,job.prompt.origin)
  check(user.id === job.prompt.messageId && user.role === 'user')
  identical(user.content,[{type:'text',text:job.prompt.message}])
  const [first,second] = of('assistant/message').map(e => e.data.message)
  for (const type of ['step/start','step/end']) identical(of(type).map(e => e.data.step),defer ? [1] : [1,2])
  check(of('turn/end')[0].data.reason.kind === 'completed')
  if (defer) {
    const [block] = array(first.content,1)
    check(block.type === 'text' && block.text === job.prompt.reply)
    return
  }
  const call = of('tool/call')[0].data
  const planned = one(first.content,b => b.type === 'tool-call')
  check(planned.id === job.tool.callId && planned.name === 'workflow_execute' && planned.id === call.callId &&
    planned.arguments === call.arguments && call.name === planned.name)
  const output = second.content.map(b => {
    check(b.type === 'text')
    return b.text
  }).join('')
  check(output === job.prompt.reply)
  return { call, message:of('tool/result')[0].data.message }
}

function presentation(message,callId) {
  const [block] = array(message.content,1)
  check(message.source.callId === callId && block.type === 'tool-result' && block.toolCallId === callId && !block.isError)
  return block.content.map(s => { check(s.type === 'text'); return s.text }).join('')
}

// Rebuild the expected provider messages from a single native session. This
// projection is only an oracle for comparison with the captured wire bytes.
function transcript(prompt,{call,message}) {
  const { callId:id, name, arguments:args } = call
  return [
    {role:'user',content:prompt.message},
    {role:'assistant',content:'',tool_calls:[{id,type:'function',function:{name,arguments:args}}]},
    {role:'tool',tool_call_id:id,content:presentation(message,id)},
    {role:'assistant',content:prompt.reply},
  ]
}

function tools(h, stream, job, native, model) {
  const { call, message } = native
  const { callId, pair, response } = job.tool
  const stages = ['ARGUMENTS','POLICY','ENTER','INPUT','OUTPUT','RETURN','PRESENT','SETTLE']
  const outcomes = ['OPEN','OK','OPEN','OPEN','OK','OK','OK','OK']
  const tools = stream.filter(e => e.kind === 'TOOL')
  identical(tools.map(e => e.stage),stages)
  const [args,policy,enter,input,output,result,present,end] = tools
  const invocation = uuid(args.native.invocationId)
  check(pair.body.operationId === invocation)
  for (const [i,e] of tools.entries()) {
    const n = e.native
    const channel = e === input ? 'rpc.request' : e === output ? 'rpc.response' : null
    check(n.outcome === outcomes[i] && n.invocationId === invocation && n.toolName === 'workflow_execute' &&
      n.callId === callId && n.retryOf === null && n.attemptOrdinal === '1' &&
      n.channel === channel && n.offset === (channel ? '0' : null))
  }
  check(call.arguments === model.plan.args && h.bytes(args,'ARGUMENTS').equals(Buffer.from(call.arguments)))
  const parameters = h.json(args,'ARGUMENTS')
  identical(parameters,{ operation:'transition',...job.transition })
  identical(h.json(policy,'POLICY'), { allowed:true,callId })
  identical(h.json(enter,'ENTER'),parameters)
  check(input.objects[0].sha256 === pair.body.inputDigest && output.objects[0].sha256 === pair.reply.objects[0].sha256)
  const value = h.json(result,'RETURN')
  identical(value,response)
  identical(h.json(present,'PRESENT'),message)
  identical(h.json(end,'SETTLE'),{ callId,messageId:string(message.id) })
  const content = presentation(message,callId)
  // Recompute the installed Broker renderer without invoking a tool or any
  // code contained in a message. The model sees this representation.
  const rendered = Object.entries(parameters).filter(([k]) => k !== 'operation')
    .map(([,v]) => typeof v === 'string' ? v : JSON.stringify(v)).join(', ')
  check(content === model.shown && content === 'workflow_execute: transition(' + rendered + ') = ' +
    JSON.stringify(value.result) + ' (ok: true)', 'DIGEST_MISMATCH')
  return invocation
}

function verifyTransfers(stream, job) {
  const { prompt, tool } = job
  const expected = [prompt.pair.receive,...(tool ? [tool.pair.send,tool.pair.reply] : []),prompt.pair.result]
  const actual = stream.filter(e => e.kind === 'TRANSFER')
  array(actual,expected.length)
  for (const [i,e] of actual.entries()) {
    check(e === expected[i] && e.native.messageId === prompt.messageId && e.native.turnExecutionId === prompt.turnExecutionId &&
      e.native.outcome === (tool && i === 1 ? 'OPEN' : 'OK'))
  }
  check(stream[0] === actual[0] && stream.at(-1) === actual.at(-1))
}

function indexSession(h,worker,part,allowed,tasks) {
  const stream = h.list.filter(e => e.eventKey[1] === allowed.streamId)
  check(allowed.workerId === worker.workerId && worker.processGeneration === '1' &&
    worker.agentId === allowed.agentId && worker.trajectoryEpoch === allowed.trajectoryEpoch)
  check(worker.censusDigest === part.membersDigest && part.count === String(stream.length))
  const starts = stream.flatMap((row,i) => row.kind === 'TRANSFER' && row.stage === 'RECEIVE' ? [i] : [])
  check(starts[0] === 0 && tasks.length > 0 && starts.length === tasks.length)
  const last = tasks.at(-1)
  const events = readNative(stream,h,worker,last)
  const header = one(events,e => e.type === 'request/header').data.header
  let cursor = 0
  const history = []
  const entries = tasks.map((task,i) => {
    const { prompt } = task
    check(prompt.agentId === worker.agentId && prompt.trajectoryEpoch === worker.trajectoryEpoch &&
      prompt.cwd === last.prompt.cwd && prompt.pair.send.native.processGeneration === worker.processGeneration)
    const segment = stream.slice(starts[i],starts[i+1])
    verifyTransfers(segment,task)
    const count = segment.filter(e => e.kind === 'SESSION' && e.stage === 'EVENT').length
    const rows = events.slice(cursor,cursor+count)
    cursor += count
    return [task,{segment,rows,header,turn:i+1,keep:i+1 < tasks.length,history}]
  })
  check(cursor === events.length)
  return entries
}

export function verifyHarness(cut, jobs, { harnessCheckpoint: cp, record, permits, local }) {
  const source = cut.sources.harness
  check(cp.checkpointDigest === source.manifest.closure.checkpointDigest)
  const h = facts(source)
  const ids = permits.sessions.map(s => s.streamId)
  const streams = byId(cp.streams,ids,s => s.streamId)
  const parts = byId(source.manifest.partitions,ids,p => p.streamId)
  unique(cp.streams,s => s.pid)
  unique(cp.streams,s => s.workerId)
  unique(cp.streams,s => s.trajectoryEpoch)
  unique(permits.sessions,s => s.agentId)
  const observations = [...local.model]
  const invocations = h.select('TRANSFER').filter(e => e.stage !== 'SETTLE').map(e => e.native.invocationId)
  const pair = record.profile === 'AuthorReview' || record.profile === 'AuthorReturn'
  check(jobs.every(j => j.tool && !j.previous?.tool))
  if (pair) {
    array(ids,2)
    array(jobs,record.profile === 'AuthorReview' ? 5 : 6)
    check(jobs.every(j => !j.previous))
  } else array(jobs,ids.length)
  // Partition sessions by worker, but consume physical observations in Visit
  // order. A return to the author must not move ahead of the reviewer's call.
  const tasks = jobs.flatMap(job => job.previous ? [job.previous,job] : [job])
  const indexed = new Map(permits.sessions.flatMap((allowed,i) => {
    const turns = tasks.filter(t => t.prompt.agentId === allowed.agentId)
    if (!pair) check(turns.at(-1) === jobs[i])
    return indexSession(h,streams.get(ids[i]),parts.get(ids[i]),allowed,turns)
  }))
  check(indexed.size === tasks.length)
  let offset = 0
  for (const task of tasks) {
    const {segment,rows,header,turn,keep,history} = indexed.get(task)
    const context = {defer:!task.tool,prior:task.previous?.prompt,turn,keep,offset,header}
    const native = session(rows,task,context)
    if (pair) {
      check(history.length === 4 * (turn-1))
      history.push(...transcript(task.prompt,native))
      context.transcript = history
    }
    const model = verifyModels(h,segment,rows,task,record.model,observations,context)
    invocations.push(...model.attempts)
    if (task.tool) invocations.push(tools(h,segment,task,native,model))
    offset += context.defer ? 1 : 2
  }
  check(!observations.length,'INDEX_LAG')
  unique(invocations)
}
