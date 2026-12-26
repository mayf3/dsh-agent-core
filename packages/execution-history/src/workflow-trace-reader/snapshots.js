import { randomUUID } from 'node:crypto'
import {
  PROFILE, fields, check, array, string, digest, rootKey, eventKey,
  canonical, same, hash, ordinal, unique, withinWindow,
} from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import {
  requestFor, verifyResponse, summarizeManifest, validateCatalog, validatePage, pageRange,
} from '../../../broker/src/capabilities/workflow/trace-wire/protocol.js'
import { objectKey, objectVerifier, chunkBytes } from './content.js'

const stream = p => canonical([p.streamId, p.writerEpoch])
const day = 86_400_000
const slot = (source, id, version) => canonical([source, id, version])

/** Catalog and closure anchors come from the deployment and native owners,
 * independently of this query, including streams expected to have no members. */
export function verifyManifest(manifest, installed, closed) {
  fields(manifest, 'catalog partitions obligations closure gaps')
  check(same(manifest.catalog, installed.catalog), 'UNFENCED_ROUTE')
  const producers = validateCatalog(installed.catalog)
  const partitions = unique(array(manifest.partitions), stream)
  check(partitions.size === producers.size, 'INDEX_LAG')
  for (const [key, part] of partitions) {
    fields(part, 'streamId writerEpoch firstSeq lastSeq count membersDigest previousSealDigest cursor')
    check(producers.has(key), 'UNFENCED_ROUTE')
    const count = ordinal(part.count)
    const last = ordinal(part.lastSeq)
    check(part.firstSeq === '1' && (count ? last > 0n && last <= count : last === 0n))
    check(part.previousSealDigest === (installed.predecessors?.get(key) ?? null))
    if (part.previousSealDigest !== null) digest(part.previousSealDigest)
    digest(part.membersDigest)
    string(part.cursor)
  }
  unique([...partitions.values()], p => p.cursor)
  array(manifest.obligations)
  array(manifest.gaps).forEach(string)
  const c = fields(manifest.closure, 'protectedFromStart admissionClosed drained fenced checkpointDigest')
  for (const k of ['protectedFromStart', 'admissionClosed', 'drained', 'fenced']) check(typeof c[k] === 'boolean')
  digest(c.checkpointDigest)
  if (closed) {
    check(c.protectedFromStart && c.admissionClosed && c.drained && c.fenced && !manifest.gaps.length, 'OUTCOME_UNKNOWN')
    check(c.checkpointDigest === digest(installed.checkpointDigest), 'UNFENCED_ROUTE')
  }
  return producers
}

export function verifyCandidate({ trust, sourceId, barrierId, scope, installed, root, mode, now }, { candidate, manifest }) {
  const body = trust.verify(sourceId, 'CANDIDATE', candidate)
  fields(body, 'wireProfile sourceId sourceSnapshotId barrierId roots domainId mode view purpose catalogDigest cutDigest manifestDigest policyVersion scopeDigest closed issuedAt expiresAt')
  withinWindow(body, now, day)
  check(body.wireProfile === PROFILE && body.sourceId === sourceId && body.barrierId === barrierId)
  string(body.sourceSnapshotId)
  check(body.domainId === installed.domainId && body.policyVersion === installed.catalog.policyVersion)
  check(body.view === scope.view && body.purpose === scope.purpose && body.mode === mode && body.scopeDigest === hash(scope))
  const actual = rootKey(array(body.roots, 1)[0])
  check(actual[0] === trust.tenantId && actual[1] === trust.environmentId)
  check(same(actual.slice(0, 3), root.slice(0, 3)) && (root[3] === 'CURRENT' ? sourceId === 'svc' : same(actual, root)))
  check(typeof body.closed === 'boolean')
  for (const [key, value] of Object.entries(summarizeManifest(manifest))) check(body[key] === value, 'DIGEST_MISMATCH')
  const producers = verifyManifest(manifest, installed, body.closed)
  return { actual, producers, expiresAt: Number(body.expiresAt), sourceSnapshotId: body.sourceSnapshotId }
}

export function verifyMemberOrder(member, position, previous, partition) {
  const [, name, epoch, seq, sub] = eventKey(member.eventKey)
  check(name === partition.streamId && epoch === partition.writerEpoch)
  if (position === 0) check(seq === partition.firstSeq && sub === '0', 'INDEX_LAG')
  else if (seq === previous[3]) check(ordinal(sub) === ordinal(previous[4]) + 1n, 'INDEX_LAG')
  else check(ordinal(seq) === ordinal(previous[3]) + 1n && sub === '0', 'INDEX_LAG')
}

export function verifyMembers(entries, part) {
  check(BigInt(entries.length) === ordinal(part.count), 'INDEX_LAG')
  check((entries.at(-1)?.[0][3] ?? '0') === part.lastSeq, 'INDEX_LAG')
  check(hash(entries) === part.membersDigest, 'DIGEST_MISMATCH')
}

export function sourceRequest({ scope, barrierId, signer, trust, clock, guard }, sourceId, installed) {
  return async (action, args) => {
    const body = requestFor({ sourceId, action, args, barrierId, scope, clock })
    const request = signer.sign(body)
    trust.verify('core', 'REQUEST', request)
    // Authorization is per request, including requests issued behind a cache.
    const signed = await guard({ sourceId, action, request }, () => installed.request(request))
    return verifyResponse(trust, request, signed, clock())
  }
}

async function* readPages(source, partition, cursor, limit) {
  const seen = new Set()
  let ordinal = 0
  do {
    check(!seen.has(cursor) && seen.size < limit, 'INTERRUPTED')
    seen.add(cursor)
    const args = { sourceSnapshotId: source.sourceSnapshotId, partition, cursor }
    const page = validatePage(await source.request('readPartition', args), args, ordinal)
    const id = source.store.put(page)
    source.pages.push({ id, cursor, range: pageRange(source.sourceId, page) })
    ordinal += page.items.length
    cursor = page.nextCursor
    yield { id, page }
  } while (cursor !== null)
}

function withoutPayload(object) {
  return { ...object, chunkMap: object.chunkMap.map(piece => ({ ...piece, data: null })) }
}

async function captureObject(source, object, location, clock) {
  const key = objectKey(source.sourceId, object)
  const existing = source.objects.get(key)
  const verifier = objectVerifier(object, clock())
  if (existing) {
    check(same(existing.metadata, withoutPayload(object)))
    if (verifier.inline) {
      object.chunkMap.forEach(part => verifier.add(part))
      verifier.finish()
    }
    return existing.metadata
  }
  check(source.installed.classes.includes(object.classification), 'RESTRICTED')
  source.expiresAt = Math.min(source.expiresAt, Number(object.expiresAt))
  const parts = []
  if (verifier.inline) {
    object.chunkMap.forEach(part => verifier.add(part))
    parts.push(location)
  } else {
    const partition = ['object', object.objectId, object.sourceVersion]
    for await (const { id, page } of readPages(source, partition, object.objectId, object.chunkMap.length + 1)) {
      page.items.forEach(piece => verifier.add(piece))
      parts.push({ id })
    }
  }
  const metadata = withoutPayload(object)
  source.verifiedBytes += verifier.finish()
  source.objects.set(key, { metadata, parts })
  return metadata
}

export function* readBytes(source, object) {
  const item = source.objects.get(slot(source.sourceId, object.objectId, object.sourceVersion))
  check(item && same(object, item.metadata))
  let count = 0
  for (const { id, row, index } of item.parts) {
    const items = source.store.read(id).items
    const pieces = row === undefined ? items : items[row].objects[index].chunkMap
    for (const piece of pieces) yield chunkBytes(piece, object.chunkMap[count++])
  }
  check(count === object.chunkMap.length, 'INTERRUPTED')
}

export function material(source, object, limit = 4 * 1024 * 1024) {
  check(ordinal(object.byteLength) <= BigInt(limit), 'RESOURCE_LIMIT')
  return Buffer.concat([...readBytes(source, object)])
}

async function capturePartition(source, partition, clock) {
  const producer = source.producers.get(stream(partition))
  const entries = []
  const p = [partition.streamId, partition.writerEpoch]
  for await (const { id, page } of readPages(source, p, partition.cursor, Number(partition.count) + 1)) {
    for (const [row, raw] of page.items.entries()) {
      fields(raw, 'eventKey root kind stage native parents handoff objects')
      check(same(source.root, raw.root) && raw.eventKey[0] === source.sourceId)
      check(producer.allowedFactKinds.includes(string(raw.kind)), 'UNFENCED_ROUTE')
      verifyMemberOrder(raw, entries.length, entries.at(-1)?.[0], partition)
      const key = canonical(raw.eventKey)
      check(!source.events.has(key))
      const memberDigest = hash(raw)
      entries.push([raw.eventKey,memberDigest])
      const objects = []
      for (const [index, object] of array(raw.objects).entries()) {
        objects.push(await captureObject(source, object, { id, row, index }, clock))
      }
      const record = { ...raw, objects }
      source.memberProofs.set(key,{memberDigest,recordDigest:hash(record)})
      source.events.set(key, record)
    }
  }
  verifyMembers(entries, partition)
}

export async function openSources({ workflowInstanceId, scope, trust, installed, store, signer, guard,
  clock = Date.now, mode = 'FINAL', barrierId = randomUUID() }) {
  const sources = {}
  let root = [trust.tenantId, trust.environmentId, workflowInstanceId, 'CURRENT']
  const upstream = new Set()
  for (const sourceId of ['svc', 'core', 'harness']) {
    const config = installed[sourceId]
    check(config && typeof config.request === 'function' && config.domainId === installed.svc.domainId, 'SOURCE_UNAVAILABLE')
    const common = { scope, trust, barrierId, signer, guard, clock }
    const request = sourceRequest(common, sourceId, config)
    const args = { workflowInstanceId, rootRevision: root[3], mode, upstream: [...upstream].sort() }
    const opened = await request('openInstanceSnapshot', args)
    const state = verifyCandidate({ ...common, installed: config, mode, now: clock(), sourceId, root }, opened)
    root = state.actual
    const source = {
      ...opened, ...state, installed: config, store, sourceId, request, root,
      events: new Map(), memberProofs: new Map(), pages: [], objects: new Map(), verifiedBytes: 0n,
    }
    for (const partition of source.manifest.partitions) await capturePartition(source, partition, clock)
    check(clock() < source.expiresAt, 'SNAPSHOT_EXPIRED')
    for (const event of source.events.values()) if (event.handoff) upstream.add(hash(event.handoff))
    sources[sourceId] = source
  }
  return { sources, root, barrierId, mode, scope, trust, clock, store }
}
