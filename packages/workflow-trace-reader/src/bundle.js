import { check, same, string, hashBytes, SOURCES, canonical } from '../../workflow-trace-source/src/wire.js'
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
  function* sessions() {
    for (const participant of manifest.participants) {
      live()
      const { agentId, sessionId, trajectoryEpoch } = participant
      const match = e => e.native.agentId === agentId && e.native.sessionId === sessionId &&
        e.native.trajectoryEpoch === trajectoryEpoch
      yield { agentId,sessionId,trajectoryEpoch,events:() => members('harness',match),
        messages:() => members('harness',e => match(e) && e.kind === 'SESSION' && ['OPEN','EVENT'].includes(e.stage)),
        modelAttempts:() => members('harness',e => match(e) && e.kind === 'MODEL' && e.stage === 'SEND'),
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

/** Independent consumer smoke. Read the complete original JSONL of each
 * involved agent and every separate tool presentation. Never emit material. */
export function exerciseBundle(view) {
  let members = 0
  let bytes = 0n
  let objects = 0
  let attempts = 0
  let tools = 0
  let rows = 0
  for (const {sourceId,metadata} of view.objects()) {
    const raw = Buffer.concat([...view.bytes(sourceId,metadata)])
    check(hashBytes(raw) === metadata.sha256 && String(raw.length) === metadata.byteLength)
    objects++
    bytes += BigInt(raw.length)
  }
  for (const row of view.execution()) {
    check(same(row.root,view.manifest.root))
    members++
  }
  for (const s of view.sessions()) {
    const participant = one(view.participants,p => s.trajectoryEpoch === p.trajectoryEpoch)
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
      if (e.kind === 'TRANSFER') check(e.native.turnExecutionId === participant.turnExecutionId && e.native.messageId === participant.messageId)
      members++
    }
    for (const e of s.modelAttempts()) {
      check(string(e.native.invocationId) && Buffer.concat([...view.original(e,'SEND')]).length)
      attempts++
    }
    for (const e of s.tools()) {
      check(e.native.callId === participant.callId)
      const raw = Buffer.concat([...view.original(e,e.stage)])
      if (e.stage === 'INPUT') {
        const call = JSON.parse(raw)
        check(call.turnExecutionId === participant.turnExecutionId && call.params.args.workflowInstanceId === view.manifest.root[2])
        tools++
      }
      if (e.stage === 'OUTPUT') check(JSON.parse(raw).ok === true)
    }
  }
  const counts = { members:String(members),objects:String(objects),bytes:String(bytes),
    modelRequests:String(attempts),toolCalls:String(tools) }
  for (const [k,v] of Object.entries(counts)) check(view.coverage[k] === v, 'INDEX_LAG')
  return { ...counts, sessionRows:String(rows),sessions:String(view.participants.length) }
}
