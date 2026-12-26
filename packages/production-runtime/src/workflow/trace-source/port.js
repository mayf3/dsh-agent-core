import { randomUUID } from 'node:crypto'
import {
  PROFILE, PAGE_BYTES, encode, fields, check, hash, clone, digest, hashBytes, same, canonical,
} from '../../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { summarizeManifest, validateRequest, responseFor, scopeOf, pageRange, validateVector } from '../../../../broker/src/capabilities/workflow/trace-wire/protocol.js'

/** Build an immutable cursor map. Object bytes are re-read from custody by id
 * only after validating the page authorization. Retain neither paths nor cleartext in cursors.
 */
function preparePages(sourceSnapshotId, frozen, previousSealDigest) {
  const catalog = clone(frozen.catalog)
  const pages = new Map()
  const allowed = new Set()
  const partitions = []
  function register(key, partition, pos, nextCursor, load) {
    check(!pages.has(key))
    pages.set(key, { partition, materialize() {
      const items = load()
      const row = { sourceSnapshotId, partition, firstOrdinal: String(pos), itemCount: String(items.length), nextCursor, items }
      return { ...row, pageDigest: hash(row) }
    } })
  }
  const objects = new Set()
  function registerObject(object) {
    if (objects.has(object.objectId) || !object.chunkMap.length || object.chunkMap[0].data !== null) return
    objects.add(object.objectId)
    const ids = object.chunkMap.map((_, i) => i ? randomUUID() : object.objectId)
    const partition = ['object', object.objectId, object.sourceVersion]
    for (const [i, part] of object.chunkMap.entries()) {
      register(ids[i], partition, i, ids[i + 1] ?? null, () => {
        const bytes = frozen.getObject(object.objectId, object.sourceVersion)
        const offset = Number(part.offset)
        const piece = bytes.subarray(offset, offset + Number(part.byteLength))
        check(hashBytes(piece) === part.sha256, 'DIGEST_MISMATCH')
        return [{ ...part, data: piece.toString('base64url') }]
      })
    }
  }
  for (const { streamId, writerEpoch } of catalog.producers) {
    const partition = [streamId, writerEpoch]
    const rows = frozen.events.filter(e => e.eventKey[1] === streamId && e.eventKey[2] === writerEpoch).map(event => ({
      ...event, objects: event.objects.map(metadata => {
        if (metadata.chunkMap.length !== 1 || Number(metadata.byteLength) > 64 * 1024) return metadata
        const bytes = frozen.getObject(metadata.objectId, metadata.sourceVersion)
        check(hashBytes(bytes) === metadata.sha256)
        return { ...metadata, chunkMap: [{ ...metadata.chunkMap[0], data: bytes.toString('base64url') }] }
      }),
    }))
    const members = rows.map(e => [e.eventKey, hash(e)])
    const cursor = randomUUID()
    allowed.add(cursor)
    let id = cursor
    for (let pos = 0; pos < rows.length || pos === 0;) {
      const entries = []
      let size = 0
      while (pos + entries.length < rows.length) {
        const row = rows[pos + entries.length]
        size += encode(row).length + 1
        if (size > PAGE_BYTES - 4096) break
        entries.push(row)
        row.objects.forEach(registerObject)
      }
      check(entries.length || !rows.length, 'RESOURCE_LIMIT')
      const next = pos + entries.length < rows.length ? randomUUID() : null
      register(id, partition, pos, next, () => entries)
      if (!next) break
      id = next
      pos += entries.length
    }
    partitions.push({ streamId, writerEpoch, firstSeq: '1', lastSeq: rows.at(-1)?.eventKey[3] ?? '0',
      count: String(members.length), membersDigest: hash(members), previousSealDigest, cursor })
  }
  check(partitions.reduce((n, part) => n + Number(part.count), 0) === frozen.events.length)
  const read = new Map()
  return {
    catalog, partitions, read, pages,
    get(args) {
      const page = pages.get(args.cursor)
      check(page && allowed.has(args.cursor) && same(page.partition, args.partition))
      const value = page.materialize()
      if (value.nextCursor !== null) allowed.add(value.nextCursor)
      if (value.partition.length === 2) {
        for (const event of value.items) for (const object of event.objects) {
          if (object.chunkMap.length) allowed.add(object.objectId)
        }
      }
      const range = pageRange('core', value)
      const prior = read.get(args.cursor)
      check(!prior || same(prior, range))
      read.set(args.cursor, range)
      return value
    },
  }
}

function capture({ body, frozen, domainId, signers, now, leaseMs, previous }) {
  const { args, context, barrierId } = body
  const { root, closed, checkpointDigest, gaps, obligations } = frozen
  check(root && args.workflowInstanceId === root[2] && args.rootRevision === root[3])
  check(args.mode === 'LIVE' || closed, 'OUTCOME_UNKNOWN')
  const sourceSnapshotId = randomUUID()
  const pages = preparePages(sourceSnapshotId, frozen, previous)
  const protectedFromStart = frozen.protectedFromStart === true
  const closure = { protectedFromStart, admissionClosed: closed, drained: closed, fenced: closed, checkpointDigest }
  const manifest = { catalog: pages.catalog, partitions: pages.partitions, obligations, closure, gaps }
  const expiresAt = frozen.events.reduce((ttl, e) =>
    e.objects.reduce((min, o) => Math.min(min, Number(o.expiresAt)), ttl), now + leaseMs)
  check(expiresAt > now && protectedFromStart, 'UNFENCED_ROUTE')
  const candidate = signers.CANDIDATE.sign({
    wireProfile: PROFILE, sourceId: 'core', sourceSnapshotId, barrierId, roots: [root], domainId,
    mode: args.mode, view: context.view, purpose: context.purpose, ...summarizeManifest(manifest),
    policyVersion: pages.catalog.policyVersion, scopeDigest: hash(scopeOf(context)),
    closed, issuedAt: String(now), expiresAt: String(expiresAt),
  })
  return { candidate, manifest, pages, root, expiresAt, input: hash(args) }
}

function release(cut, args, now, audit) {
  check(cut.hold && cut.hold.holdId === args.holdId && Number(cut.hold.expiresAt) > now, 'INTERRUPTED')
  audit({ action: 'RELEASED', holdId: args.holdId, outcome: args.outcome })
  cut.hold = null
  return { released: true }
}

function hold(cut, body, audit) {
  check(cut.seal && !cut.hold)
  const { range, snapshotId, manifestDigest } = body.args
  if (range.partition[1] === 'core') check([...cut.pages.read.values()].some(prior => same(prior, range)))
  cut.global ??= hash([snapshotId, manifestDigest])
  check(cut.global === hash([snapshotId, manifestDigest]))
  const value = { holdId: randomUUID(), expiresAt: String(Math.min(cut.expiresAt, Number(body.expiresAt))) }
  audit({ action: 'HELD', ...value, range, snapshotId, manifestDigest })
  cut.hold = value
  return value
}

function seal(cut, body, signers, audit, previous) {
  const { candidate, pages } = cut
  const c = candidate.body
  const { args } = body
  check(c.closed && !cut.manifest.gaps.length && pages.read.size === pages.pages.size, 'INDEX_LAG')
  check(args.catalogDigest === c.catalogDigest && args.manifestDigest === c.manifestDigest && c.mode === args.mode)
  validateVector(args.vector, body.barrierId, cut.root, 'core', candidate)
  const proof = { candidate, localProofDigest: hash(candidate), barrierVectorDigest: args.barrierVectorDigest,
    closureDigest: digest(args.closureDigest) }
  if (cut.seal) check(same(cut.seal.body, proof))
  else {
    check(cut.manifest.partitions.length && cut.manifest.partitions.every(p => p.previousSealDigest === previous), 'CUT_UNSTABLE')
    const value = signers.SEAL.sign(proof)
    audit({ action: 'SEALED', proof: hash(proof), barrierId: body.barrierId, previous, sealDigest: hash(value) })
    cut.seal = value
  }
  return { seal: cut.seal }
}

/** Dedicated in-process Core port. authorize() is a synchronous check of the
 * source's pinned policy, root and each proposed release. A new process
 * requires a new registration, epoch, request key and snapshot set. */
export function createCorePort({ trust, signers, domainId, observe, authorize, writeAudit,
  clock = Date.now, leaseMs = 30 * 60_000, maxSnapshots = 64 }) {
  check(Number.isSafeInteger(leaseMs) && leaseMs > 0 && leaseMs <= 86400000)
  const cuts = new Map()
  let previous = null
  const used = new Set()
  let suspended = false
  let busy = false
  const audit = row => check(writeAudit(row) === true, 'INTERRUPTED')
  function read(signed) {
    check(!suspended && !busy, 'INTERRUPTED')
    busy = true
    try {
      const body = validateRequest(trust.verify('core', 'REQUEST', signed), 'core', clock())
      const { requestId, barrierId, context, action, args } = body
      check(!used.has(requestId) && !used.has(context.releaseId))
      used.add(requestId)
      used.add(context.releaseId)
      let cut = cuts.get(barrierId)
      const frozen = observe()
      check(!!frozen.root && context.tenantId === frozen.root[0] && context.environmentId === frozen.root[1])
      check(authorize({ body, root: frozen.root, catalog: frozen.catalog }) === true, 'NOT_FOUND_OR_DENIED')
      if (!cut) {
        check(action === 'openInstanceSnapshot' && cuts.size < maxSnapshots, 'RESOURCE_LIMIT')
        cut = capture({ body, frozen, domainId, signers, now: clock(), leaseMs, previous })
        cuts.set(barrierId, cut)
      }
      const { sourceSnapshotId, scopeDigest } = cut.candidate.body
      check(scopeDigest === hash(scopeOf(context)) && same(frozen.root, cut.root), 'RESTRICTED')
      check(cut.expiresAt > clock() && frozen.checkpointDigest === cut.manifest.closure.checkpointDigest, 'SNAPSHOT_EXPIRED')
      if (action !== 'openInstanceSnapshot') check(args.sourceSnapshotId === sourceSnapshotId)
      audit({ action, requestId, releaseId: context.releaseId, scopeDigest, sourceSnapshotId, requestDigest: hash(signed) })
      let result
      if (action === 'openInstanceSnapshot') {
        check(hash(args) === cut.input)
        result = { candidate: cut.candidate, manifest: cut.manifest }
      } else if (action === 'readPartition') result = cut.pages.get(args)
      else if (action === 'seal') {
        const replay = !!cut.seal
        result = seal(cut, body, signers, audit, previous)
        if (!replay) previous = hash(result.seal)
      }
      else if (action === 'hold') result = hold(cut, body, audit)
      else {
        result = release(cut, args, clock(), audit)
        if (args.outcome === 'UNKNOWN') suspended = true
      }
      const reply = signers.RESPONSE.sign(responseFor(signed, result))
      check(encode(reply).length <= PAGE_BYTES, 'RESOURCE_LIMIT')
      check(clock() < Math.min(Number(body.expiresAt), cut.expiresAt) &&
        authorize({ body, root: frozen.root, catalog: frozen.catalog, result }) === true, 'RESTRICTED')
      return reply
    } catch (error) {
      if ([...cuts.values()].some(c => c.hold)) suspended = true
      throw error
    } finally { busy = false }
  }
  return Object.freeze({
    request: read,
    active: () => !suspended,
    stop() {
      suspended = true
      for (const cut of cuts.values()) if (cut.hold) audit({ action: 'UNKNOWN', holdId: cut.hold.holdId })
      cuts.clear()
    },
  })
}
