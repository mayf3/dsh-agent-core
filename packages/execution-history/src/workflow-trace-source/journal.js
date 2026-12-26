import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createPrivate, createSegment, publish, recoverFrames, readObject } from './storage.js'
import { packObject } from './objects.js'
import {
  check, string, hashBytes, hash, same, rootKey, uuid, canonical, encode, clone, ordinal, PROFILE, unique,
} from './wire.js'
import { validateHandoff } from './trust.js'
import { resolutionState } from './resolution.js'

export const kinds = Object.freeze(['ORIGIN', 'TRANSFER', 'DISPATCH', 'EXECUTION', 'ROUTER', 'BROKER', 'CHECKPOINT'])

export function coreCatalog(streamId, writerEpoch, version) {
  return { version: '1', sourceVersion: string(version), policyVersion: '1',
    producers: [{ routeId: 'workflow-execution', streamId: uuid(streamId), writerEpoch, allowedFactKinds: [...kinds] }] }
}

export function applicationBytes(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value)
  const text = JSON.stringify(value)
  check(text !== undefined, 'POLICY_EXCLUDED')
  return Buffer.from(text)
}

/** A protected writer exists only for the lifetime of an installed, fenced root.
 * Its file is independent of the WEC WAL. Recovery never executes a reservation.
 */
export function createJournal({ dir, streamId, writerEpoch = '1', tenantId, environmentId, version, epoch, capacity,
  expiresAt, current, watermark, signer, routes, admitBytes, requireStart, clock = Date.now }) {
  ordinal(writerEpoch, 1)
  check(signer.kind === 'HANDOFF' && typeof admitBytes === 'function' && typeof requireStart === 'function')
  const catalog = coreCatalog(streamId, writerEpoch, version)
  const objectDir = createPrivate(join(dir, 'objects'))
  const segment = createSegment({ dir, epoch, capacity, current, clock, witness: watermark.record })
  const inflight = new Map()
  const allocated = new Map()
  const operations = new Map()
  const resolutions = resolutionState()
  let sequence = 0n
  let root = null
  let previous = null
  let sealed = false
  let failed = false
  let pendingCreation = null
  const append = data => {
    check(!sealed && !failed && clock() < expiresAt, 'UNFENCED_ROUTE')
    try { return segment.append(data) } catch (error) { failed = true; throw error }
  }
  append({ type: 'BEGIN', tenantId, environmentId, catalog, expiresAt: String(expiresAt) })

  function putObject({ stage, bytes, mediaType = 'application/json' }) {
    const data = applicationBytes(bytes)
    check(admitBytes({ stage, mediaType, bytes: Buffer.from(data) }) === true, 'POLICY_EXCLUDED')
    const metadata = packObject({ objectId: randomUUID(), sourceVersion: '1', stage, mediaType,
      classification: 'CONTROLLED', expiresAt: String(expiresAt) }, data, false)
    segment.charge(data.length)
    publish(objectDir, metadata.objectId, data)
    return metadata
  }

  function nextKey() { return ['core', streamId, writerEpoch, String(sequence + 1n), '0'] }

  function event({ kind, stage, native, materials = [], handoff = null, from = [], accept = false }) {
    check(kinds.includes(kind) && !sealed && !failed)
    const key = nextKey()
    const parents = []
    const parentKeys = [...unique([...(previous ? [previous] : []), ...from]
      .filter((k, i, all) => all.findIndex(x => same(x, k)) === i)).values()]
    for (const parent of parentKeys) {
      const id = canonical(parent)
      const pos = allocated.get(id) ?? 0
      parents.push({ parent, kind: 'CAUSE', ordinal: String(pos) })
    }
    if (accept) {
      check(root && handoff?.body.recipient === 'core')
      parents.push({ parent: handoff.body.senderKey, kind: 'HANDOFF', ordinal: '0' })
    }
    const objects = materials.map(putObject)
    const record = { eventKey: key, kind, stage, native: { recordId: randomUUID(), recordVersion: '1', ...native },
      handoff, parents, objects }
    try { resolutions.add(record) } catch (error) { failed = true; throw error }
    append({ type: 'EVENT', record })
    for (const edge of parents) if (edge.kind === 'CAUSE') allocated.set(canonical(edge.parent), Number(edge.ordinal) + 1)
    sequence++
    previous = key
    return key
  }

  /** A reservation can be released to exactly one physical send. */
  function reserve({ recipient, routeId, operationId, actorPrincipalId, bytes, native = {}, from = [] }) {
    const until = requireStart()
    check(routes(recipient, routeId, actorPrincipalId) === true, 'UNFENCED_ROUTE')
    check(root || (pendingCreation === null && routeId === 'POST /internal/v1/workflow-instances'))
    const raw = applicationBytes(bytes)
    const prior = operations.get(operationId)
    check(!prior || (prior.settled && prior.inputDigest === hashBytes(raw) && prior.routeId === routeId
      && prior.actorPrincipalId === actorPrincipalId && prior.recipient === recipient))
    const attemptOrdinal = String((prior?.attempt ?? 0) + 1)
    const invocationId = randomUUID()
    const launchId = randomUUID()
    const senderKey = nextKey()
    const retryOf = prior?.invocationId ?? null
    const now = clock()
    const parentEventIds = root ? [...new Map([previous, ...from].filter(Boolean).map(key => [canonical(key), [root, key]])).values()] : []
    const body = {
      wireProfile: PROFILE, schemaVersion: '1', tenantId, environmentId,
      rootSet: root ? [root] : [], parentEventIds, senderKey,
      launchId, operationId: string(operationId), invocationId, attemptOrdinal, producerEpoch: writerEpoch,
      retryOf, sender: 'core', recipient, routeId, actorPrincipalId, inputDigest: hashBytes(raw),
      issuedAt: String(now), expiresAt: String(Math.min(now + 60_000, until)),
    }
    validateHandoff(body, root ?? [tenantId, environmentId], { now })
    const signed = signer.sign(body)
    const base = { ...native, routeId, operationId, invocationId, attemptOrdinal, actorPrincipalId, ...(retryOf ? { retryOf } : {}) }
    append({ type: 'RESERVED', launchId, senderKey, inputDigest: body.inputDigest, recipient })
    event({ kind: 'TRANSFER', stage: 'SEND', native: base, handoff: signed, from,
      materials: [{ stage: 'REQUEST', bytes: raw }] })
    append({ type: 'READY_TO_SEND', launchId })
    if (!root) pendingCreation = launchId
    const row = { ...body, attempt: Number(attemptOrdinal), started: false, settled: false }
    operations.set(operationId, row)
    inflight.set(launchId, row)
    return Object.freeze({
      key: senderKey, launchId,
      start() {
        requireStart()
        check(!row.started && clock() < Number(body.expiresAt))
        append({ type: 'SEND_STARTED', launchId })
        requireStart()
        row.started = true
        return { handoff: clone(signed), bytes: Buffer.from(raw) }
      },
      settle({ outcome, response, statusCode, proof = {} }) {
        check(row.started && !row.settled && ['RECEIVED', 'REFUSED'].includes(outcome))
        const status = statusCode === undefined ? {} : { statusCode: String(statusCode) }
        append({ type: outcome, launchId, responseDigest: hashBytes(applicationBytes(response)) })
        const key = event({ kind: 'TRANSFER', stage: 'SETTLE', handoff: signed,
          native: { ...base, ...status, ...proof, outcome }, materials: [{ stage: 'RESPONSE', bytes: response }], from: [senderKey] })
        append({ type: 'SETTLED', launchId, eventKey: key })
        row.settled = true
        inflight.delete(launchId)
        return key
      },
      unknown() {
        check(row.started && !row.settled)
        append({ type: 'UNKNOWN', launchId })
        failed = true
      },
    })
  }

  function bind(launchId, workflowInstanceId, revision = '1') {
    check(!root && launchId === pendingCreation)
    const assigned = rootKey([tenantId, environmentId, workflowInstanceId, revision])
    append({ type: 'BOUND', launchId, root: assigned })
    root = Object.freeze(assigned)
    return root
  }
  function accept(signed, bytes, { trust, sender, routeId, actorPrincipalId, native }) {
    requireStart()
    const body = trust.verify(sender, 'HANDOFF', signed)
    validateHandoff(body, root, { now: clock(), sender, recipient: 'core', routeId, actorPrincipalId, inputDigest: hashBytes(bytes) })
    check(!operations.has(body.operationId) && !inflight.has(body.launchId))
    operations.set(body.operationId, body)
    return event({ kind: 'TRANSFER', stage: 'RECEIVE', accept: true, handoff: signed,
      native: { ...native, routeId, actorPrincipalId, operationId: body.operationId,
        invocationId: body.invocationId, attemptOrdinal: body.attemptOrdinal },
      materials: [{ stage: 'REQUEST', bytes }] })
  }
  function fence(nativeProof) {
    check(root && !inflight.size && !resolutions.pending() && !failed, 'OUTCOME_UNKNOWN')
    event({ kind: 'CHECKPOINT', stage: 'FENCED', native: { outcome: 'SETTLED' },
      materials: [{ stage: 'CHECKPOINT', bytes: nativeProof }] })
    const result = append({ type: 'FENCED', root, nativeDigest: hashBytes(applicationBytes(nativeProof)) })
    sealed = true
    segment.close()
    check(same(watermark.read(), result))
    return { point: result, checkpointDigest: hash(result) }
  }
  return Object.freeze({ event, reserve, accept, bind, fence, append, catalog, requireStart,
    pending: () => inflight.size+resolutions.pending(), root: () => root, close: () => segment.close() })
}

/** Resolve pre-creation facts only via the durable launch binding. */
export function observeJournal(dir, point) {
  const rows = recoverFrames(join(dir, 'segment'), point)
  const first = rows[0]?.data
  check(first?.type === 'BEGIN')
  const pending = new Map()
  const states = new Map()
  const seen = new Set()
  let root
  const records = []
  const ledger = new Set()
  const resolutions = resolutionState()
  for (const { data } of rows) {
    const { type, launchId } = data
    if (type === 'BOUND') {
      check(!root && pending.has(launchId))
      root = rootKey(data.root)
      check(root[0] === first.tenantId && root[1] === first.environmentId)
    }
    if (type === 'RESERVED') {
      check(!seen.has(launchId))
      seen.add(launchId)
      pending.set(launchId, data)
      states.set(launchId, type)
    }
    const allowed = {
      READY_TO_SEND: ['RESERVED'], SEND_STARTED: ['READY_TO_SEND'], RECEIVED: ['SEND_STARTED'],
      REFUSED: ['SEND_STARTED'], UNKNOWN: ['SEND_STARTED'], SETTLED: ['RECEIVED', 'REFUSED'],
    }
    if (Object.hasOwn(allowed, type)) {
      check(allowed[type].includes(states.get(launchId)))
      states.set(launchId, type)
      if (type === 'SETTLED') pending.delete(launchId)
    }
    if (type === 'WAL_READY') ledger.add(data.id)
    if (type === 'WAL_COMMIT') check(ledger.delete(data.id))
    if (type === 'EVENT') {
      resolutions.add(data.record)
      records.push(data.record)
    }
  }
  const last = rows.at(-1).data
  const outstanding = pending.size+ledger.size+resolutions.pending()
  const closed = Boolean(root && last.type === 'FENCED' && same(last.root, root) && !outstanding)
  if (!root) return { closed: false, pending: pending.size, gaps: ['ORIGIN_UNRESOLVED'] }
  const events = records.map(r => ({
    ...r, root,
    parents: r.parents.map(({ parent, kind, ordinal }) => [
      root, parent, root, r.eventKey, kind, kind === 'HANDOFF' ? r.handoff.body.launchId : null,
      kind === 'HANDOFF' ? r.handoff.body.invocationId : null, ordinal,
    ]),
  }))
  const objects = new Map()
  for (const e of events) for (const object of e.objects) {
    readObject(join(dir, 'objects'), object)
    objects.set(canonical([object.objectId, object.sourceVersion]), object)
  }
  const obligations = records.filter(e => e.kind === 'TRANSFER' && e.stage === 'SEND').map(e => ({
    launchId: e.handoff.body.launchId, from: [root, e.eventKey], to: null,
    status: states.get(e.handoff.body.launchId) === 'SETTLED' ? 'SETTLED' : 'UNKNOWN',
  }))
  return { closed, root, catalog: first.catalog, events, obligations, pending: outstanding,
    checkpointDigest: hash(point), gaps: closed ? [] : ['OUTCOME_UNKNOWN'],
    getObject(id, version) {
      const meta = objects.get(canonical([id, version]))
      check(meta)
      return readObject(join(dir, 'objects'), meta)
    } }
}
