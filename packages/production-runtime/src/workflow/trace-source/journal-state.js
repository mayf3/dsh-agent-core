import { check, digest, fields, rootKey, same, uuid } from '../../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { resolutionState } from './resolution.js'

const creation = 'POST /internal/v1/workflow-instances'

function object(record,stage) {
  check(record.objects.length === 1 && record.objects[0].stage === stage)
  return digest(record.objects[0].sha256)
}

/** Both the live fence and cold replay use this reducer. It tracks physical
 * obligations only, and never instructs WEC or any other source to retry. */
export function journalState() {
  const seen = new Set()
  const outgoing = new Map()
  const incoming = new Map()
  const resolutions = resolutionState()
  const wal = new Set()
  let ready
  let checkpoint
  let first
  let root
  let closed = false
  let count = 0
  let origin

  const pending = () => outgoing.size + incoming.size + resolutions.pending() + Number(Boolean(ready))

  function ledger(record) {
    const {recordId,nodeVisitId,attemptId} = record.native
    check(ready && !ready.key && ready.id === recordId && ready.nodeVisitId === nodeVisitId &&
      ready.attemptId === (attemptId ?? null) && record.stage === 'LEDGER' && ready.digest === object(record,'LEDGER'))
    ready.key = [...record.eventKey]
  }

  function transfer(record) {
    const {body} = record.handoff
    const id = uuid(body.launchId)
    const entry = outgoing.get(id)
    if (record.stage === 'RECEIVE') {
      check(root && !seen.has(id) && body.recipient === 'core' && body.inputDigest === object(record,'REQUEST'))
      seen.add(id)
      incoming.set(id,record.handoff)
    } else if (record.stage === 'SEND') {
      check(entry?.state === 'RESERVED' && same(entry.senderKey,record.eventKey) &&
        same(body.senderKey,record.eventKey) && body.sender === 'core' && body.recipient === entry.recipient &&
        body.inputDigest === entry.inputDigest && body.inputDigest === object(record,'REQUEST'))
      if (!root) {
        check(!origin && body.routeId === creation && body.recipient === 'svc')
        origin = id
      }
      entry.handoff = record.handoff
      entry.state = 'PREPARED'
    } else {
      check(record.stage === 'SETTLE')
      const sha = object(record,'RESPONSE')
      if (entry) {
        check(['RECEIVED','REFUSED'].includes(entry.state) && record.native.outcome === entry.state &&
          same(entry.handoff,record.handoff) && entry.responseDigest === sha)
        entry.state = 'OBSERVED'
        entry.key = [...record.eventKey]
      } else {
        check(incoming.has(id) && same(incoming.get(id),record.handoff) &&
          ['RECEIVED','REFUSED'].includes(record.native.outcome))
        incoming.delete(id)
      }
    }
  }

  function witness(event) {
    const [{streamId,writerEpoch,allowedFactKinds}] = first.catalog.producers
    check(allowedFactKinds.includes(event.kind) && same(event.eventKey,['core',streamId,writerEpoch,String(++count),'0']))
    if (event.kind === 'EXECUTION') ledger(event)
    if (event.kind === 'TRANSFER') transfer(event)
    if (event.kind === 'CHECKPOINT') {
      check(root && !pending() && event.stage === 'FENCED' && event.native.outcome === 'SETTLED','OUTCOME_UNKNOWN')
      checkpoint = object(event,'CHECKPOINT')
    }
    resolutions.add(event)
  }

  function add(data) {
    const {type,launchId:id} = data
    if (!first) {
      check(type === 'BEGIN')
      first = data
      return
    }
    check(!closed && (!checkpoint || type === 'FENCED'))
    const entry = outgoing.get(id)
    switch (type) {
      case 'EVENT':
        return witness(data.record)
      case 'WAL_READY':
        fields(data,'type id nodeVisitId attemptId digest')
        check(root && !ready && !wal.has(uuid(data.id)) && uuid(data.nodeVisitId) && digest(data.digest))
        wal.add(data.id)
        ready = {...data}
        return
      case 'WAL_COMMIT':
        fields(data,'type id eventKey')
        check(ready?.key && ready.id === data.id && same(ready.key,data.eventKey))
        ready = null
        return
      case 'RESERVED':
        check(!seen.has(uuid(id)) && (root || (!origin && !outgoing.size)))
        seen.add(id)
        outgoing.set(id,{...data,state:type})
        return
      case 'READY_TO_SEND':
        check(entry?.state === 'PREPARED')
        entry.state = type
        return
      case 'SEND_STARTED':
        check(entry?.state === 'READY_TO_SEND')
        entry.state = type
        return
      case 'BOUND':
        check(!root && origin === id && entry?.state === 'SEND_STARTED')
        root = rootKey(data.root)
        check(root[0] === first.tenantId && root[1] === first.environmentId)
        return
      case 'RECEIVED':
      case 'REFUSED':
      case 'UNKNOWN':
        check(entry?.state === 'SEND_STARTED')
        if (type !== 'UNKNOWN') entry.responseDigest = digest(data.responseDigest)
        entry.state = type
        return
      case 'SETTLED':
        check(entry?.state === 'OBSERVED' && same(entry.key,data.eventKey))
        outgoing.delete(id)
        return
      case 'FENCED':
        check(checkpoint && root && !pending() && same(root,data.root) && checkpoint === data.nativeDigest)
        closed = true
        return
      default:
        check(false)
    }
  }
  return { add,pending,root:()=>root,closed:()=>closed,settled:id=>seen.has(id) && !outgoing.has(id) && !incoming.has(id) }
}
