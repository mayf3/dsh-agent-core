import { isDeepStrictEqual } from 'node:util'
import { check, array, unique, uuid, hashBytes, hash, digest, string, canonical, same, ordered } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { material } from './snapshots.js'

export function facts(source) {
  const list = [...source.events.values()]
  const select = (kind, stage) => list.filter(row => row.kind === kind && (!stage || row.stage === stage))
  function bytes(event, stage) {
    const part = one(event.objects, m => m.stage === stage)
    return material(source, part, 16 * 1024 * 1024)
  }
  const json = (e, stage) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes(e, stage)))
  return { bytes, json, list, select }
}

export const one = (rows, predicate) => array(rows.filter(predicate), 1)[0]
export const identical = (a,b) => check(isDeepStrictEqual(a,b), 'DIGEST_MISMATCH')
export const via = (row, source) => check(row.parents.some(p => same(source.eventKey,p[1])), 'INDEX_LAG')

export function bijection(rows, ids, value, key = canonical) {
  const left = rows.map(value)
  unique(ids, key)
  unique(left, key)
  check(same(ordered(left), ordered(ids)), 'INDEX_LAG')
  return unique(rows, v => key(value(v)))
}
export const byId = (rows, ids, value) => bijection(rows, ids, value, k => k)

export function subgraph(rows, predicate, ids, field) {
  return byId(rows.filter(predicate), ids, row => row.native[field])
}

export function requireMaterials(row, stages) {
  check(same(row.objects.map(o => o.stage), stages.split(' ').filter(Boolean)), 'INDEX_LAG')
}

export function controlCensus(source, expected) {
  const actual = source.manifest.partitions.map(({ streamId, writerEpoch, count, membersDigest }) =>
    ({ streamId, writerEpoch, count, membersDigest }))
  check(array(expected).length === source.producers.size && same(actual, expected), 'INDEX_LAG')
}

// Necessary constraints only. Neither the selected profile nor the independent
// denominator may be inferred from the last successful submission or response.
export function verifyVisitChain(chain, highWater) {
  check(array(chain).length > 0 && String(chain.length) === highWater,'INDEX_LAG')
  for (const key of ['eventId','commandId','nodeVisitId']) unique(chain,e => uuid(e[key]))
  unique(chain.slice(1),e => uuid(e.submissionId))
  for (const [i,row] of chain.entries()) {
    check(row.eventSequence === String(i + 1) && row.workflowStateVersion === String(i + 1))
    if (!i) {
      check(row.eventType === 'INSTANCE_CREATED' && row.sourceNodeVisitId == null && row.submissionId == null)
    } else {
      check(row.eventType === 'WORKFLOW_TRANSITION_COMMITTED' &&
        row.sourceNodeVisitId === chain[i - 1].nodeVisitId)
    }
  }
}

// One turn, in source order. The caller binds the worker, turn and session,
// and independently checks whether a retry was allowed and why it occurred.
export function verifyAttemptChain(starts) {
  check(array(starts).length > 0,'INDEX_LAG')
  const ids = unique(starts,s => uuid(s.invocationId))
  let step = 0
  let ordinal = 0
  for (const [i,row] of starts.entries()) {
    if (row.step === String(step + 1)) {
      step++
      ordinal = 1
      check(row.retryOf === null)
    } else {
      check(i > 0 && row.step === String(step) && row.retryOf === starts[i - 1].invocationId)
      ordinal++
    }
    check(row.attemptOrdinal === String(ordinal))
  }
  return ids
}

// Final serialized bytes before send and response bytes before parsing.
// EOF here is a transport fact. A complete stream also needs its protocol
// terminator and a valid receipt, checked by the profile-specific reader.
export function verifyExchange(payload, chunks, status, eof, observed, read = part => part) {
  check(observed && eof === true && typeof status === 'string' && /^[2-5][0-9]{2}$/.test(status),'OUTCOME_UNKNOWN')
  check(status === observed.status && payload instanceof Uint8Array && payload.length > 0 &&
    hashBytes(payload) === observed.request && String(payload.length) === observed.inputLength,'DIGEST_MISMATCH')
  let size = 0
  const raw = Buffer.concat(array(chunks).map(row => {
    const { offset, bytes } = read(row)
    check(offset === String(size) && bytes instanceof Uint8Array && bytes.length > 0,'INTERRUPTED')
    size += bytes.length
    check(size <= 2 * 1024 * 1024,'RESOURCE_LIMIT')
    return bytes
  }))
  check(String(size) === observed.outputLength && hashBytes(raw) === observed.response,'DIGEST_MISMATCH')
  return raw
}

// The profile and its exact path are pinned before creation. Visits count
// independently of agents, sessions, model retries and transport attempts.
function authorPath(record) {
  if (record.fixture !== 'AuthorReview') {
    check(record.profile === undefined && record.edges === undefined)
    return
  }
  check(record.profile === 'AuthorReview' || record.profile === 'AuthorReturn')
  return record.profile === 'AuthorReturn' ? [0,1,2,3,5,6] : [0,1,2,3,4]
}

export function taskCount(record) {
  const path = authorPath(record)
  if (record.fixture === undefined) return 2
  const count = path?.length ?? 5
  check((path || record.fixture === 'SerialFive') && record.model.tasks === count &&
    !record.model.retryDelayMs && !record.model.exhaust && !record.svc.transportCase)
  digest(record.graphDigest)
  const agents = array(record.agents,path ? 2 : 5)
  unique(agents,a => uuid(a.principalId))
  unique(agents,a => string(a.agentId))
  if (path) {
    check(record.alternativeEdges === undefined && agents.every(a => a.sessionId === 'main'))
    unique(array(record.edges,11),id => uuid(id))
    identical(array(record.transitions,count),path.map(i => record.edges[i]))
  } else {
    unique([...array(record.transitions,5),...array(record.alternativeEdges,6)],id => uuid(id))
  }
  return count
}

export function actorFor(record,index) {
  check(Number.isSafeInteger(index) && index >= 0 && index < taskCount(record))
  const slot = record.fixture === 'AuthorReview' ? (index === 4 ? 1 : 0) : index
  return record.agents[slot]
}

// Mirror the Svc canonical definition document for this bounded fixture.
// Its fields are only ASCII, integers and null, so WTI canonical encoding
// agrees with native JCS. Source IDs are verified separately below.
function authorDigest({version, nodes, transitions},definitionKey) {
  const node = id => one(nodes,n => n.node_id === id).node_key
  const edge = id => id === null ? null : one(transitions,t => t.transition_id === id).transition_key
  const by = key => (a,b) => a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0
  const {version_number,json_schema_dialect,validator_version,context_schema} = version
  return hash({
    definition_key:string(definitionKey),version_number,json_schema_dialect,validator_version,context_schema,
    nodes:nodes.map(n => ({
      node_key:n.node_key,display_name:n.display_name,order_index:n.order_index,node_type:n.node_type,
      assignee_ref_type:n.assignee_ref_type,fixed_principal_id:n.fixed_principal_id,
      assignee_input_key:n.assignee_input_key,instructions:n.instructions,metadata:n.metadata,
      primary_advance_transition_key:edge(n.primary_advance_transition_id),
    })).sort(by('node_key')),
    transitions:transitions.map(t => ({
      transition_key:t.transition_key,display_name:t.display_name,transition_effect:t.transition_effect,
      source_node_key:node(t.source_node_id),target_node_key:node(t.target_node_id),
      metadata:t.metadata,submission_schema:t.submission_schema,
    })).sort(by('transition_key')),
  })
}

export function verifySerialGraph(record, graph) {
  check(taskCount(record) >= 5 && graph.version.definition_digest === record.graphDigest &&
    graph.version.definition_version_id === record.definitionVersionId)
  const path = authorPath(record)
  const all = path ? record.edges : [...record.transitions,...record.alternativeEdges]
  const nodes = array(graph.nodes,7)
  unique(nodes,n => uuid(n.node_id))
  const order = ['discover','locate','annotate','transfer','verify','checked','stopped']
  const ids = order.map((key,i) => {
    const n = one(nodes,node => node.node_key === key)
    const principal = i < 5 ? actorFor(record,i).principalId : undefined
    check(n.definition_version_id === record.definitionVersionId && n.node_type === (i<5 ? 'TASK' : 'TERMINAL') &&
      (n.fixed_principal_id ?? undefined) === principal)
    if (path) {
      check(n.order_index === i && n.assignee_ref_type === (i < 5 ? 'FIXED_PRINCIPAL' : null) &&
        n.primary_advance_transition_id === (i < 5 ? all[i] : null))
      identical(n.metadata,i === 4 ? {sod_must_differ_from:'submitter_principal_id'} : null)
    }
    return n.node_id
  })
  const edges = byId(array(graph.transitions,11),all,e => e.transition_id)
  function bind(id,src,dst,effect,key) {
    const e = edges.get(id)
    check(e.definition_version_id === record.definitionVersionId && e.transition_effect === effect &&
      e.source_node_id === ids[src] && e.target_node_id === ids[dst] && (!path || e.transition_key === key))
  }
  for (let i = 0; i < 5; i++) {
    bind(all[i],i,i+1,'ADVANCE','advance-'+(i+1))
    bind(all[i+6],i,6,'TERMINATE','stop-'+(i+1))
  }
  bind(all[5],4,0,'RETURN','review-again')
  if (!path) return ids
  check(graph.version.version_status === 'PUBLISHED' && graph.version.semantic_model_version === 3 &&
    graph.version.version_number === 1 && authorDigest(graph,record.definitionKey) === record.graphDigest,'DIGEST_MISMATCH')
  return [ids[0],...record.transitions.map(id => edges.get(id).target_node_id)]
}
