/** Offline comparison of bundle() at its in-memory projection boundary.
 * Synthetic tables exercise selection, order and opaque bytes only. They
 * are deliberately not packets, cannot be signed and never reach a service. */
import { bundle } from '../../../packages/execution-history/src/workflow-trace-reader/bundle.js'
import { verifyMemberOrder, verifyMembers } from '../../../packages/execution-history/src/workflow-trace-reader/snapshots.js'
import { packObject } from '../../../packages/broker/src/capabilities/workflow/trace-wire/objects.js'
import { objectKey, objectVerifier } from '../../../packages/execution-history/src/workflow-trace-reader/content.js'
import { TraceError, canonical, check, hash, hashBytes } from '../../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'

function* arrangements(available) {
  if (!available.length) yield []
  for (const first of available) {
    for (const rest of arrangements(available.filter(item => item !== first))) yield [first,...rest]
  }
}

// Labels are exact, fixed-width byte strings. Split storage in the middle
// of a UTF-8 code point. The field cases include non-text bytes.
const labels = Array.from({length:6},(_,i) => Buffer.from('{"sample":"字' + i + '"}\n'))
const binary = labels.map((b,i) => Buffer.concat([b,Buffer.from([0,255,i])]))
function decode(parts,dictionary,count=1) {
  const data = Buffer.concat([...parts])
  const size = dictionary[0].length
  check(data.length === size * count)
  return Array.from({length:count},(_,i) => {
    const bytes = data.subarray(i*size,(i+1)*size)
    const index = dictionary.findIndex(b => b.equals(bytes))
    check(index >= 0)
    return index
  }).join('')
}

// Orthogonal to what an iterator would expose on an arbitrary table.
// Check native sequence positions per stream, before any projection.
function streamKey(agentId,seq) {
  return ['harness',agentId,'1',String(seq),'0']
}
function checkStreams(entries) {
  for (const [owner,streamId] of ['A','B'].entries()) {
    const original = [1,2,3].map(i => [streamKey(streamId,i),hashBytes(labels[owner*3+i-1])])
    const partition = {streamId,writerEpoch:'1',firstSeq:'1',lastSeq:'3',count:'3',membersDigest:hash(original)}
    const rows = []
    for (const [eventKey,bytes] of entries) {
      if (eventKey[1] !== streamId) continue
      verifyMemberOrder({eventKey},rows.length,rows.at(-1)?.[0],partition)
      rows.push([eventKey,hashBytes(bytes)])
    }
    verifyMembers(rows,partition)
  }
}

// Pin each detached object at its own native field, independent of which
// bytes are presented to that field. The fixture supplies no signing key.
function checkFields(order) {
  for (const [i,label] of order.entries()) {
    const metadata = {objectId:String(i),sourceVersion:'1',stage:'FIELD-'+i,mediaType:'application/octet-stream',
      classification:'CONTROLLED',expiresAt:'10'}
    const expected = packObject(metadata,binary[i],false)
    const verifier = objectVerifier(expected,0)
    const piece = {...expected.chunkMap[0],data:binary[label].toString('base64url')}
    verifier.add(piece)
    verifier.finish()
  }
}

function verdict(action,reason) {
  try { action(); return '1' }
  catch (e) {
    if (!(e instanceof TraceError) || e.code !== reason) throw e
    return '0'
  }
}

function sample() {
  const events = new Map()
  const objects = new Map()
  const participants = ['A','B'].map(agentId => ({
    agentId,sessionId:'main',trajectoryEpoch:'epoch-'+agentId,
    nodeVisitId:'visit-'+agentId,dispatchIntentId:'dispatch-'+agentId,
    turns:['1','2'].map(turn => ({turn,generation:turn,turnExecutionId:agentId+'-'+turn,
      attemptId:'try-'+agentId+'-'+turn,messageId:'request-'+agentId+'-'+turn})),
  }))
  function add(agent,kind,stage,bytes,extra={},seq=100+events.size) {
    const {agentId,sessionId,trajectoryEpoch} = participants[agent]
    const native = {agentId,sessionId,trajectoryEpoch,...extra}
    const id = String(events.size)
    const eventKey = streamKey(agentId,seq)
    const metadata = {objectId:id,sourceVersion:'1',stage}
    check(!events.has(canonical(eventKey)))
    events.set(canonical(eventKey),{eventKey,native,stage,kind,objects:[metadata]})
    const boundary = Math.max(1,bytes.indexOf(0xe5) + 1)
    const parts = [bytes.subarray(0,boundary),bytes.subarray(boundary)]
    objects.set(objectKey('harness',metadata),{finished:true,metadata,parts})
    return [eventKey,bytes]
  }
  const view = bundle({participants},{harness:{events,objects}},() => {})
  function sessions() {
    const result = [...view.sessions()]
    check(result.length === 2)
    for (const [i,s] of result.entries()) {
      const owner = i?'B':'A'
      check(s.agentId === owner && s.sessionId === 'main' && s.trajectoryEpoch === 'epoch-'+owner)
      const attempts = [...s.attempts()]
      check(attempts.length === 2)
      for (const [index,t] of attempts.entries()) {
        const turn = String(index+1)
        const key = owner+'-'+turn
        check(t.nodeVisitId === 'visit-'+owner && t.dispatchIntentId === 'dispatch-'+owner &&
          t.turn === turn && t.generation === turn && t.turnExecutionId === key &&
          t.attemptId === 'try-'+key && t.messageId === 'request-'+key,'ATTEMPT_MISMATCH')
      }
    }
    return result
  }
  return {add,sessions}
}

function histories(order) {
  const {add,sessions} = sample()
  // Near neighbours differ in just one identity field, kind or stage.
  for (const extra of [{agentId:'B'},{sessionId:'other'},{trajectoryEpoch:'old'}]) {
    add(0,'SESSION','EVENT',labels[0],extra)
  }
  add(0,'SESSION','FLUSH',labels[0])
  add(0,'OTHER','EVENT',labels[0])
  const rows = order.map(i => add(i<3?0:1,'SESSION',i%3?'EVENT':'OPEN',labels[i],{},i%3+1))
  const validated = verdict(() => checkStreams(rows),'INDEX_LAG')
  return {validated,labels:sessions().map(s => decode(s.history(),labels,3)).join('')}
}

function identity(item,invocation,ordinal,prior,outcome) {
  check(item.turn === '2' && item.step === '1' && item.generation === '2' &&
    item.attemptId === 'try-A-2' && item.turnExecutionId === 'A-2' &&
    item.invocationId === invocation && item.attemptOrdinal === ordinal &&
    item.retryOf === prior && item.outcome === outcome,'ATTEMPT_MISMATCH')
}

function tools(order) {
  const {add,sessions} = sample()
  const base = {turn:'2',step:'1',invocationId:'tool',callId:'same',toolName:'local',
    attemptOrdinal:'1',retryOf:null,outcome:'OK'}
  add(1,'TOOL','INPUT',binary[5],base)
  add(0,'TOOL','INPUT',binary[5],{...base,turn:'1',invocationId:'previous'})
  const stages = ['ARGUMENTS','INPUT','OUTPUT','RETURN','PRESENT']
  stages.forEach((stage,i) => add(0,'TOOL',stage,binary[order[i]],base))
  const turn = [...sessions()[0].attempts()][1]
  const calls = [...turn.toolCalls()]
  check(calls.length === 1)
  const [call] = calls
  identity(call,'tool','1',null,'OK')
  check(call.callId === 'same' && call.toolName === 'local')
  return [call.arguments,call.input,call.output,call.returned,call.presented]
    .map(read => decode(read(),binary)).join('')
}

function retries(order) {
  const {add,sessions} = sample()
  const base = {turn:'2',invocationId:'first',attemptOrdinal:'1',retryOf:null,step:'1'}
  add(1,'MODEL','SEND',binary[5],base)
  add(0,'MODEL','SEND',binary[5],{...base,turn:'1',invocationId:'previous'})
  for (const i of [0,1]) {
    const id = i ? {...base,invocationId:'second',attemptOrdinal:'2',retryOf:'first'} : base
    const code = i?'200':'503'
    add(0,'MODEL','SEND',binary[order[2*i]],id)
    add(0,'MODEL','RECEIVE',Buffer.from(code),id)
    const body = binary[order[2*i+1]]
    for (const part of [body.subarray(0,5),body.subarray(5)]) add(0,'MODEL','CHUNK',part,id)
    add(0,'MODEL','SETTLE',binary[5],{...id,statusCode:code,outcome:i?'OK':'ERROR'})
  }
  const turn = [...sessions()[0].attempts()][1]
  const calls = [...turn.modelAttempts()]
  check(calls.length === 2)
  identity(calls[0],'first','1',null,'ERROR')
  identity(calls[1],'second','2','first','OK')
  return calls.map((m,i) => {
    const code = i?'200':'503'
    check(m.statusCode === code)
    check(Buffer.concat([...m.responseHeader()]).equals(Buffer.from(code)))
    return decode(m.request(),binary) + decode(m.response(),binary)
  }).join('')
}

export function projections() {
  const run = (width,read) => {
    let labels = ''
    let validated = ''
    for (const order of arrangements([...Array(width).keys()])) {
      const sample = read === histories ? read(order) : {
        validated:verdict(() => checkFields(order),'DIGEST_MISMATCH'),labels:read(order),
      }
      labels += sample.labels
      validated += sample.validated
    }
    return {labels,validated}
  }
  return {histories:run(6,histories),tools:run(5,tools),retries:run(4,retries)}
}
