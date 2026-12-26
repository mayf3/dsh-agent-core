import { randomUUID } from 'node:crypto'
import { check, uuid, same, string } from '../../../../broker/src/capabilities/workflow/trace-wire/wire.js'

/** A directory GET is a physical request even if admission subsequently
 * refuses the actor. It has no WTI peer and cannot claim a peer signature. */
export function reserveResolution(journal, input) {
  journal.requireStart()
  check(journal.root() && ['CANDIDATE','RESOLVED'].includes(input.purpose))
  const request = '/api/v1/agent-principals/'+uuid(input.ownerPrincipalId)+'/agent'
  const invocationId = randomUUID()
  const identity = {
    invocationId, operationId:randomUUID(), attemptOrdinal:'1', routeId:'GET '+request,
    ownerPrincipalId:input.ownerPrincipalId, actorPrincipalId:uuid(input.actorPrincipalId),
    dispatchIntentId:uuid(input.dispatchIntentId), nodeVisitId:uuid(input.nodeVisitId),
  }
  let key
  let state
  const write = (eventType,outcome,detail = {},materials = []) => {
    key = journal.event({ kind:'DISPATCH', stage:'OBSERVED', from:key?[key]:[],
      native:{ ...identity,eventType,outcome,...detail },materials })
    state = eventType
  }
  write('RESOLUTION_RESERVED','OPEN',{},[
    {stage:'RESOLUTION_REQUEST',bytes:{method:'GET',request,purpose:input.purpose}}])
  return Object.freeze({
    request, invocationId,
    start() {
      check(state === 'RESOLUTION_RESERVED')
      journal.requireStart()
      write('RESOLUTION_STARTED','OPEN')
      journal.requireStart()
    },
    receive(status,bytes) {
      check(state === 'RESOLUTION_STARTED' && Number.isInteger(status) && Buffer.isBuffer(bytes))
      if (status !== 200) {
        write('RESOLUTION_REFUSED','REFUSED',{statusCode:String(status)})
        return
      }
      write('RESOLUTION_RECEIVED','RECEIVED',{statusCode:'200'},[{stage:'RESOLUTION_RESPONSE',bytes}])
    },
    confirm(agentId) {
      check(state === 'RESOLUTION_RECEIVED')
      write('RESOLUTION_CONFIRMED','SETTLED',{agentId:string(agentId)})
    },
    abort() {
      if (state === 'RESOLUTION_RESERVED' || state === 'RESOLUTION_RECEIVED') write('RESOLUTION_REFUSED','REFUSED')
      else if (state === 'RESOLUTION_STARTED') write('RESOLUTION_UNKNOWN','UNKNOWN')
    },
  })
}

// Replay the same ordering constraints against the durable, private segment.
// In this profile a failed resolution is retained and can never close FINAL.
export function resolutionState() {
  const known = new Map()
  const open = new Set()
  const legal = {
    RESOLUTION_RESERVED:[undefined], RESOLUTION_STARTED:['RESOLUTION_RESERVED'],
    RESOLUTION_RECEIVED:['RESOLUTION_STARTED'], RESOLUTION_CONFIRMED:['RESOLUTION_RECEIVED'],
    RESOLUTION_UNKNOWN:['RESOLUTION_STARTED'],
    RESOLUTION_REFUSED:['RESOLUTION_RESERVED','RESOLUTION_STARTED','RESOLUTION_RECEIVED'],
  }
  function add(record) {
    if (record.kind !== 'DISPATCH' || !record.native.eventType.startsWith('RESOLUTION_')) return
    const { eventType,invocationId,agentId,outcome,recordId,recordVersion,statusCode,...binding } = record.native
    const prior = known.get(uuid(invocationId))
    check(Object.hasOwn(legal,eventType) && legal[eventType].includes(prior?.eventType))
    if (prior) check(same(prior.binding,binding))
    else open.add(invocationId)
    if (eventType === 'RESOLUTION_CONFIRMED') check(outcome === 'SETTLED' && string(agentId) && open.delete(invocationId))
    known.set(invocationId,{binding,eventType})
  }
  return {add,pending:()=>open.size}
}
