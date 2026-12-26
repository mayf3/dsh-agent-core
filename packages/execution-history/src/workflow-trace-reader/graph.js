import {
  check, fields, canonical, ordered, same, ordinal, string, array, uuid, eventKey, SOURCES, unique, hash,
} from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { validateHandoff } from '../../../broker/src/capabilities/workflow/trace-wire/trust.js'

const coreFields = 'routeId actorPrincipalId statusCode outcome operationId invocationId attemptOrdinal retryOf entryId eventType commandId nodeVisitId dispatchIntentId ownerPrincipalId generation attemptId requestId agentId sessionId trajectoryEpoch turnExecutionId messageId processGeneration callId toolName reconciliationHandle'
const svcFields = 'routeId entryId actorPrincipalId commandId commandType outcome statusCode eventId eventSequence eventType definitionVersionId nodeVisitId activationId assigneePrincipalId submissionId contextRevisionId workflowStateVersion outboxId outboxKind sendOrdinal invocationId launchId'
const harnessFields = 'version agentId sessionId trajectoryEpoch seq turn step invocationId outcome'
const harnessKeys = {
  SESSION: 'eventType messageIds', TRANSFER: 'messageId turnExecutionId',
  MODEL: 'provider model attemptOrdinal retryOf statusCode offset',
  TOOL: 'callId toolName channel offset attemptOrdinal retryOf',
}
const stages = {
  core: { ORIGIN: 'ACCEPTED', TRANSFER: 'SEND RECEIVE SETTLE', DISPATCH: 'OBSERVED',
    EXECUTION: 'LEDGER', ROUTER: 'ADMIT RESULT', BROKER: 'INVOKE RETURN', CHECKPOINT: 'FENCED' },
  svc: { SVC_INGRESS: 'RECEIVED', SVC_DECISION: 'RESULT', SVC_DISPATCH_READ: 'RESULT',
    SVC_EVENT: 'COMMITTED', SVC_SUBMISSION: 'COMMITTED', SVC_RESPONSE: 'GENERATED',
    SVC_VISIT: 'OPENED CLOSED', SVC_ACTIVATION: 'OPENED CLOSED',
    SVC_OUTBOX: 'QUEUED RESERVED SETTLED', SVC_CHECKPOINT: 'FENCED' },
  harness: { SESSION: 'OPEN EVENT FLUSH CLOSE', TRANSFER: 'RECEIVE SEND SETTLE',
    MODEL: 'PREPARE SEND RECEIVE CHUNK SETTLE', TOOL: 'ARGUMENTS POLICY ENTER INPUT OUTPUT RETURN PRESENT SETTLE' },
}

export function requireStage(id, row) {
  const { kind, stage, native: n, objects } = row
  check(Object.hasOwn(stages[id], kind) && stages[id][kind].split(' ').includes(stage), 'UNFENCED_ROUTE')
  if (id === 'harness') {
    fields(n, harnessFields + ' ' + harnessKeys[kind])
    check(n.version === '1' && ['OPEN', 'OK', 'ERROR'].includes(n.outcome), 'OUTCOME_UNKNOWN')
    check(objects.length === 1 && objects[0].stage === stage)
  } else {
    fields(n, 'recordId recordVersion', id === 'core' ? coreFields : svcFields)
    check(n.recordVersion === '1' && string(n.recordId) && Object.values(n).every(v => string(v)))
  }
  check((kind === 'TRANSFER' || kind === 'SVC_INGRESS') === (row.handoff !== null))
  unique(objects, o => o.stage)
}

function index(cut) {
  const nodes = new Map()
  for (const id of SOURCES) {
    const source = cut.sources[id]
    const registered = new Set()
    for (const [key, event] of source.events) {
      check(same(event.root, cut.root) && key === canonical(eventKey(event.eventKey)))
      check(!nodes.has(key) && event.eventKey[0] === id)
      requireStage(id, event)
      if (id !== 'harness') {
        const identity = canonical([event.kind, event.stage, event.native.recordId])
        check(!registered.has(identity))
        registered.add(identity)
      }
      nodes.set(key, event)
    }
  }
  return nodes
}

/** Enumerate every edge before consuming any vertices. Shared parents and
 * repeated endpoints cannot be lost to a vertex-level visited set. */
export function verifyGraph(cut, nodes = index(cut)) {
  const successors = new Map()
  const degree = new Map()
  const ordinals = new Map()
  const edges = []
  const ready = []
  for (const [to, row] of nodes) {
    const parents = unique(array(row.parents))
    degree.set(to, parents.size)
    if (!parents.size) ready.push(to)
    let ingress = 0
    for (const edge of parents.values()) {
      const [a, left, b, right, kind, launch, invocation, seq] = array(edge, 8)
      const from = canonical(eventKey(left))
      const parent = nodes.get(from)
      check(parent && same(a, cut.root) && same(b, cut.root) && same(right, row.eventKey), 'INDEX_LAG')
      if (kind === 'HANDOFF') {
        const h = row.handoff?.body
        check(parent.kind === 'TRANSFER' && parent.stage === 'SEND' && h &&
          (row.stage === 'RECEIVE' || row.kind === 'SVC_INGRESS') && same(h.senderKey, left) &&
          same(parent.handoff, row.handoff) && launch === h.launchId && invocation === h.invocationId && seq === '0')
        ingress++
      } else {
        check(null === launch && null === invocation && left[0] === right[0])
        if (right[0] === 'harness') check(kind === 'NEXT' && left[1] === right[1] && seq === '0' &&
          ordinal(left[3]) + 1n === ordinal(right[3]))
        else check(kind === 'CAUSE')
      }
      const slot = canonical([left, kind])
      if (!ordinals.has(slot)) ordinals.set(slot, new Set())
      const set = ordinals.get(slot)
      check(!set.has(ordinal(seq)))
      set.add(ordinal(seq))
      if (!successors.has(from)) successors.set(from, [])
      successors.get(from).push(to)
      edges.push(edge)
    }
    const incoming = row.kind === 'SVC_INGRESS' || (row.kind === 'TRANSFER' && row.stage === 'RECEIVE')
    check(ingress === Number(incoming))
    if (row.eventKey[0] === 'harness') check(parents.size === 1)
  }
  for (const set of ordinals.values()) for (const seq of set) check(seq < BigInt(set.size), 'INDEX_LAG')
  check(ready.length === 1 && nodes.get(ready[0]).kind === 'ORIGIN', 'INDEX_LAG')
  for (let pos = 0; pos < ready.length; pos++) {
    for (const key of successors.get(ready[pos]) ?? []) {
      const count = degree.get(key) - 1
      degree.set(key, count)
      if (!count) ready.push(key)
    }
  }
  check(ready.length === nodes.size, 'CAUSAL_CYCLE')
  return { nodes, edges }
}

function one(list, filter) {
  const result = list.filter(filter)
  return array(result, 1)[0]
}

function paired(send, receive, result, returnToSender) {
  const { inputDigest, sender, recipient, actorPrincipalId, senderKey, operationId, invocationId,
    attemptOrdinal, routeId, parentEventIds, rootSet, retryOf } = send.handoff.body
  check(same(senderKey, send.eventKey) && send.eventKey[0] === sender &&
    receive.eventKey[0] === recipient && result.eventKey[0] === recipient && returnToSender.eventKey[0] === sender)
  for (const e of [send, receive, result, returnToSender]) {
    array(e.objects, 1)
    const n = e.native
    if (e.eventKey[0] === 'core') {
      check(n.routeId === routeId && n.actorPrincipalId === actorPrincipalId && n.operationId === operationId &&
        n.invocationId === invocationId && n.attemptOrdinal === attemptOrdinal && (n.retryOf ?? null) === retryOf)
    }
    if (e.eventKey[0] === 'harness') check(n.invocationId === invocationId)
  }
  if (rootSet.length) check(same(ordered(send.parents.map(e => e.slice(0, 2))), ordered(parentEventIds)))
  check(send.objects[0].sha256 === inputDigest && receive.objects[0].sha256 === inputDigest &&
    result.objects[0].sha256 === returnToSender.objects[0].sha256, 'DIGEST_MISMATCH')
  if (recipient === 'svc') {
    const code = result.native.statusCode
    check(actorPrincipalId === receive.native.actorPrincipalId && routeId === receive.native.routeId)
    check(code === returnToSender.native.statusCode && returnToSender.native.outcome ===
      (Number(code) < 400 ? 'RECEIVED' : 'REFUSED'))
  }
}

export function verifyTransfers(cut, nodes) {
  const obligations = { svc: [], core: [], harness: [] }
  const groups = new Map()
  const results = new Map()
  const used = new Set()
  const logical = new Map()
  const pairs = []
  for (const row of nodes.values()) {
    if (row.kind === 'SVC_RESPONSE') {
      check(!results.has(row.native.entryId))
      results.set(row.native.entryId, row)
    }
    if (!row.handoff) continue
    const id = uuid(row.handoff.body.launchId)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(row)
  }
  for (const [launchId, list] of groups) {
    const send = one(list, e => e.stage === 'SEND')
    const { sender, recipient } = send.handoff.body
    const h = validateHandoff(cut.trust.verify(sender, 'HANDOFF', send.handoff), cut.root)
    check(Number(h.expiresAt) - Number(h.issuedAt) <= 60_000 && Number(h.issuedAt) <= cut.clock())
    check(!used.has(h.invocationId) && !groups.has(h.invocationId))
    used.add(h.invocationId)
    check(list.every(e => same(e.handoff, send.handoff)))
    array(list, recipient === 'svc' ? 3 : 4)
    const receive = one(list, e => ['RECEIVE','RECEIVED'].includes(e.stage))
    const settled = id => one(list, e => e.stage === 'SETTLE' && e.eventKey[0] === id)
    const result = recipient === 'svc' ? results.get(launchId) : settled(recipient)
    check(result && (recipient !== 'svc' || receive.native.entryId === launchId), 'OUTCOME_UNKNOWN')
    const reply = settled(sender)
    paired(send, receive, result, reply)
    const obligation = { launchId, from: [cut.root, send.eventKey], to: null, status: 'SETTLED' }
    obligations[sender].push(obligation)
    if (recipient === 'svc') obligations.svc.push({ ...obligation, to: [cut.root, receive.eventKey] })
    const key = canonical([sender, h.operationId])
    if (!logical.has(key)) logical.set(key, [])
    logical.get(key).push(h)
    pairs.push({ send, receive, result, reply, body: h })
  }
  for (const attempts of logical.values()) {
    attempts.sort((a,b) => Number(a.attemptOrdinal) - Number(b.attemptOrdinal))
    for (const [i,h] of attempts.entries()) {
      check(h.attemptOrdinal === String(i + 1) && h.retryOf === (attempts[i - 1]?.invocationId ?? null))
      for (const key of ['routeId','recipient','actorPrincipalId','inputDigest']) check(h[key] === attempts[0][key])
    }
  }
  check(results.size === obligations.svc.length)
  for (const id of SOURCES) check(same(ordered(obligations[id]), ordered(cut.sources[id].manifest.obligations)), 'INDEX_LAG')
  return pairs
}
