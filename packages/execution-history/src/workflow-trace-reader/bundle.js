import { createHash } from 'node:crypto'
import { check, same, string, SOURCES, canonical } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { objectKey } from './content.js'
import { one } from './facts.js'

/** Available only inside the provisioned recipient. Original bytes are
 * opaque. No content may choose a handler, filename, executable or network
 * destination. Iterate before the authorization gate closes. */
export function bundle(manifest, sources, live) {
  function* members(id, predicate) {
    live()
    for (const row of sources[id].events.values()) {
      live()
      if (predicate(row)) yield row
    }
  }
  function* execution() {
    for (const id of ['svc','core']) yield* members(id,() => true)
  }
  function* history(messages) {
    for (const row of messages()) yield* original(row,row.stage)
  }
  function* calls(match,kind,participant) {
    const groups = new Map()
    for (const e of members('harness',r => match(r) && r.kind === kind)) {
      const id = string(e.native.invocationId)
      if (!groups.has(id)) groups.set(id,[])
      groups.get(id).push(e)
    }
    for (const [invocationId,rows] of groups) {
      live()
      const {step,turn,attemptOrdinal,retryOf,callId} = rows[0].native
      const stage = name => original(one(rows,r => r.stage === name),name)
      const ticket = one(participant.turns,t => t.turn === turn)
      const common = {invocationId,step,turn,attemptOrdinal,retryOf,outcome:rows.at(-1).native.outcome,
        turnExecutionId:ticket.turnExecutionId,attemptId:ticket.attemptId,generation:ticket.generation}
      if (kind === 'MODEL') yield {
        ...common,statusCode:rows.at(-1).native.statusCode,
        request:() => stage('SEND'),responseHeader:() => stage('RECEIVE'),
        *response() {
          for (const e of rows) if (e.stage === 'CHUNK') yield* original(e,'CHUNK')
        },
      }
      else yield {
        ...common,callId,toolName:rows[0].native.toolName,
        arguments:() => stage('ARGUMENTS'),input:() => stage('INPUT'),output:() => stage('OUTPUT'),
        returned:() => stage('RETURN'),presented:() => stage('PRESENT'),
        *transports() {
          const matches = e => e.kind === 'TRANSFER' && e.native.callId === callId &&
            e.native.turnExecutionId === ticket.turnExecutionId && e.handoff.body.recipient === 'svc'
          const frames = [...members('core',matches)]
          for (const send of frames.filter(e => e.stage === 'SEND')) {
            live()
            const {launchId,operationId,invocationId,attemptOrdinal,retryOf,routeId} = send.handoff.body
            const result = one(frames,e => e.stage === 'SETTLE' && e.handoff.body.launchId === launchId)
            yield {launchId,operationId,invocationId,attemptOrdinal,retryOf,routeId,statusCode:result.native.statusCode,
              request:() => original(send,'REQUEST'),response:() => original(result,'RESPONSE')}
          }
        },
      }
    }
  }
  function* sessions() {
    const grouped = new Map()
    for (const p of manifest.participants) {
      const {trajectoryEpoch:key} = p
      if (!grouped.has(key)) grouped.set(key,[])
      grouped.get(key).push(p)
    }
    for (const visits of grouped.values()) {
      live()
      const first = visits[0]
      check(visits.every(v => v.agentId === first.agentId && v.sessionId === first.sessionId &&
        v.actorPrincipalId === first.actorPrincipalId))
      const participant = visits.length === 1 ? first : {
        agentId:first.agentId,sessionId:first.sessionId,actorPrincipalId:first.actorPrincipalId,
        trajectoryEpoch:first.trajectoryEpoch,turns:visits.flatMap(v => v.turns),
      }
      const { agentId, sessionId, trajectoryEpoch } = participant
      const match = e => e.native.agentId === agentId && e.native.sessionId === sessionId &&
        e.native.trajectoryEpoch === trajectoryEpoch
      const messages = () => members('harness',e => match(e) && e.kind === 'SESSION' && ['OPEN','EVENT'].includes(e.stage))
      yield { agentId,sessionId,trajectoryEpoch,participant,events:() => members('harness',match),
        messages,history:() => history(messages),modelAttempts:() => calls(match,'MODEL',participant),
        *attempts() {
          for (const visit of visits) for (const t of visit.turns) {
            live()
            const within = e => match(e) && e.native.turn === t.turn
            yield { ...t, nodeVisitId:visit.nodeVisitId,dispatchIntentId:visit.dispatchIntentId,
              modelAttempts:() => calls(within,'MODEL',participant),toolCalls:() => calls(within,'TOOL',participant) }
          }
        },
        toolCalls:() => calls(match,'TOOL',participant),
        tools:() => members('harness',e => match(e) && e.kind === 'TOOL') }
    }
  }
  function* objects() {
    for (const sourceId of SOURCES) for (const {metadata} of sources[sourceId].objects.values()) {
      live()
      yield {sourceId,metadata}
    }
  }
  function* bytes(sourceId,metadata) {
    live()
    const obj = sources[sourceId]?.objects.get(objectKey(sourceId,metadata))
    check(obj?.finished && same(obj.metadata,metadata))
    for (const part of obj.parts) {
      live()
      yield Buffer.from(part)
    }
  }
  function* original(row,stage) {
    const id = row.eventKey[0]
    check(sources[id]?.events.get(canonical(row.eventKey)) === row)
    yield* bytes(id,one(row.objects, o => o.stage === stage))
  }
  return Object.freeze({ manifest,execution,participants:manifest.participants,sessions,objects,bytes,original,coverage:manifest.coverage })
}

/** Fixed consumer inside the managed receiver. Verify complete original
 * JSONL, physical attempts and downstream results without emitting content. */
export function exerciseBundle(view) {
  let members = 0
  let bytes = 0n
  let objects = 0
  let attempts = 0
  let tools = 0
  let retries = 0
  let failures = 0
  let downstream = 0
  let plans = 0
  let rows = 0
  for (const {sourceId,metadata} of view.objects()) {
    const hash = createHash('sha256')
    let length = 0n
    for (const part of view.bytes(sourceId,metadata)) {
      hash.update(part)
      length += BigInt(part.length)
    }
    check(hash.digest('hex') === metadata.sha256 && String(length) === metadata.byteLength)
    objects++
    bytes += length
  }
  for (const row of view.execution()) {
    check(same(row.root,view.manifest.root))
    if (row.kind === 'EXECUTION' && row.native.eventType === 'attempt_planned') plans++
    members++
  }
  let sessions = 0
  for (const s of view.sessions()) {
    sessions++
    const participants = view.participants.filter(p => s.trajectoryEpoch === p.trajectoryEpoch)
    const turns = [...s.attempts()]
    check(same(turns.map(t=>t.attemptId),participants.flatMap(p => p.turns.map(t=>t.attemptId))))
    for (const t of turns) {
      const models = [...t.modelAttempts()]
      check(models.length && models.every(m => m.attemptId === t.attemptId && m.turnExecutionId === t.turnExecutionId))
      const tools = [...t.toolCalls()]
      check(t.callId === null ? !tools.length : tools.length === 1 && t.callId === tools[0].callId)
    }
    let seq = -1
    let last
    for (const e of s.messages()) {
      const line = JSON.parse(Buffer.concat([...view.original(e,e.stage)]))
      check(seq < 0 ? line.type === 'session' && line.id === s.sessionId : line.seq === seq)
      last = line.type
      seq++
      rows++
    }
    check(last === 'turn/end' && seq > 0)
    for (const e of s.events()) {
      check(e.native.agentId === s.agentId)
      if (e.kind === 'TRANSFER') {
        const t = one(turns,t => t.turnExecutionId === e.native.turnExecutionId)
        check(e.native.messageId === t.messageId)
      }
      members++
    }
    const history = createHash('sha256')
    for (const part of s.history()) history.update(part)
    const flush = [...s.events()].filter(e => e.kind === 'SESSION' && e.stage === 'FLUSH').at(-1)
    check(JSON.parse(Buffer.concat([...view.original(flush,'FLUSH')])).rowDigest === history.digest('hex'))
    let prior
    for (const attempt of s.modelAttempts()) {
      check(Buffer.concat([...attempt.request()]).length && Buffer.concat([...attempt.response()]).length)
      check(String(JSON.parse(Buffer.concat([...attempt.responseHeader()])).status) === attempt.statusCode)
      if (attempt.retryOf !== null) {
        check(prior && prior.invocationId === attempt.retryOf && prior.step === attempt.step && prior.outcome === 'ERROR')
        retries++
      }
      if (attempt.outcome === 'ERROR') failures++
      attempts++
      prior = attempt
    }
    for (const tool of s.toolCalls()) {
      check(tool.callId === one(turns,t => t.attemptId === tool.attemptId).callId)
      const call = JSON.parse(Buffer.concat([...tool.input()]))
      check(call.turnExecutionId === tool.turnExecutionId && call.params.args.workflowInstanceId === view.manifest.root[2])
      check(JSON.parse(Buffer.concat([...tool.output()])).ok === true)
      check(JSON.parse(Buffer.concat([...tool.arguments()])).operation === 'transition')
      check(Buffer.concat([...tool.returned()]).length && Buffer.concat([...tool.presented()]).length)
      tools++
      for (const send of tool.transports()) {
        check([...send.request()].length || send.routeId.startsWith('GET '))
        check(Buffer.concat([...send.response()]).length && string(send.statusCode))
        downstream++
      }
    }
  }
  const counts = { members:String(members),objects:String(objects),bytes:String(bytes),
    modelRequests:String(attempts),modelRetries:String(retries),modelFailures:String(failures),toolCalls:String(tools),
    toolTransports:String(downstream),workflowAttempts:String(plans),sessionRows:String(rows),sessions:String(sessions) }
  for (const [k,v] of Object.entries(counts)) check(view.coverage[k] === v, 'INDEX_LAG')
  return counts
}
