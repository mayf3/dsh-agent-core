// No profile or fixture counts. Compare one independently enumerated
// partition at a time. Rows are [canonical slot, lossless value] pairs.
// Admission, authorization and final receipt are separate obligations.
import { isDeepStrictEqual } from 'node:util'
import { array, canonical, check, string, unique, uuid } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

export function exactTape(expected, delivered) {
  if (!Array.isArray(expected) || !Array.isArray(delivered) || expected.length !== delivered.length) return false
  const keys = new Set()
  for (const [i,row] of expected.entries()) {
    if (!Array.isArray(row) || row.length !== 2 || !isDeepStrictEqual(row,delivered[i])) return false
    const key = canonical(row[0])
    if (keys.has(key)) return false
    keys.add(key)
  }
  return true
}

// A route may use an edge repeatedly. The edge ID is not the Visit ID.
// This pass never turns a supported effect into permission to run a graph.
export function deriveRoute(definitionId,graph,transitions,owners) {
  check(graph.version.definition_version_id === uuid(definitionId))
  const nodes = unique(array(graph.nodes),n => uuid(n.node_id))
  const edges = unique(array(graph.transitions),e => uuid(e.transition_id))
  for (const node of nodes.values()) check(node.definition_version_id === definitionId)
  for (const edge of edges.values()) {
    check(edge.definition_version_id === definitionId &&
      nodes.get(edge.source_node_id)?.node_type === 'TASK' && nodes.has(edge.target_node_id) &&
      ['ADVANCE','RETURN','TERMINATE'].includes(edge.transition_effect))
  }
  const [entry] = array(graph.nodes.filter(n => n.order_index === 0),1)
  const route = [entry.node_id]
  check(array(transitions).length > 0 && array(owners).length === transitions.length)
  for (const [i,id] of transitions.entries()) {
    const edge = edges.get(uuid(id))
    const current = nodes.get(route[i])
    check(edge && edge.source_node_id === route[i] &&
      current.fixed_principal_id === uuid(owners[i]) && current.assignee_ref_type === 'FIXED_PRINCIPAL')
    const target = nodes.get(edge.target_node_id)
    check(target.node_type === (i+1 === transitions.length ? 'TERMINAL' : 'TASK'))
    if (edge.transition_effect === 'RETURN') check(target.node_type === 'TASK' && route.includes(target.node_id))
    if (edge.transition_effect === 'TERMINATE') check(target.node_type === 'TERMINAL')
    route.push(target.node_id)
  }
  return route
}

// Physical failures must remain in the ledger. A retry binds to the
// immediately preceding failed send and the same exact request bytes.
// This decoder has no retry budget or HTTP error allow-list. The installed
// adapter separately verifies its own policy and the application protocol.
export function verifyModelResults(calls) {
  check(array(calls).length > 0)
  for (const [i,c] of calls.entries()) {
    const {status,request,native} = c
    check(/^[2-5][0-9]{2}$/.test(string(status)) && string(request))
    const next = calls[i+1]
    const success = status.startsWith('2')
    if (success) check(!next || next.native.retryOf === null)
    else check(next && next.native.retryOf === native.invocationId &&
      next.native.step === native.step && next.request === request, 'OUTCOME_UNKNOWN')
  }
}

export function verifyOperations(frames) {
  check(array(frames).length > 0)
  const operations = new Set()
  unique(frames, f => uuid(f.invocationId))
  for (const [i,f] of frames.entries()) {
    const last = frames[i-1]
    const id = uuid(f.operationId)
    if (operations.has(id)) {
      check(last.operationId === id && f.retryOf === last.invocationId &&
        f.attemptOrdinal === String(Number(last.attemptOrdinal)+1) &&
        f.inputDigest === last.inputDigest && f.routeId === last.routeId &&
        !isDeepStrictEqual(last.senderKey,f.senderKey),'ATTEMPT_MISMATCH')
    } else {
      check(f.attemptOrdinal === '1' && f.retryOf === null,'ATTEMPT_MISMATCH')
      operations.add(id)
    }
  }
  return operations
}
