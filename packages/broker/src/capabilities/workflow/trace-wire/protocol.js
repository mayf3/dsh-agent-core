import { randomUUID } from 'node:crypto'
import {
  PROFILE, SOURCES, PAGE_BYTES, check, canonical, encode, string, digest, uuid,
  fields, array, same, hash, ordinal, ordered, unique, rootKey, withinWindow,
} from './wire.js'

const actions = Object.freeze({
  openInstanceSnapshot: ['workflowInstanceId rootRevision mode upstream', 'candidate manifest'],
  readPartition: ['sourceSnapshotId partition cursor', 'sourceSnapshotId partition firstOrdinal itemCount items nextCursor pageDigest'],
  seal: ['sourceSnapshotId mode catalogDigest manifestDigest vector barrierVectorDigest closureDigest', 'seal'],
  hold: ['sourceSnapshotId snapshotId manifestDigest range', 'holdId expiresAt'],
  release: ['sourceSnapshotId holdId outcome', 'released'],
})

export function scopeOf(context) {
  const { releaseId, ...scope } = context
  uuid(releaseId)
  return scope
}

export function validateContext(ctx) {
  fields(ctx, 'tenantId environmentId actorPrincipalId clientId sourceClientId agentId recipient channelId purpose runId view authEpoch deliveryId releaseId')
  for (const value of Object.values(ctx)) string(value)
  check(ctx.clientId !== ctx.sourceClientId && /^agt_[A-Za-z0-9_-]+$/.test(ctx.agentId), 'RESTRICTED')
  uuid(ctx.actorPrincipalId)
  uuid(ctx.deliveryId)
  uuid(ctx.releaseId)
  check(['FULL', 'CAUSAL', 'SUMMARY'].includes(ctx.view))
  return ctx
}

/** Each new transmission gets two unrelated single-use coordinates. */
export function requestFor({ sourceId, action, args, barrierId, scope, clock = Date.now, lifetimeMs = 15_000 }) {
  const now = clock()
  const body = {
    wireProfile: PROFILE, sourceId, action, args, barrierId, requestId: randomUUID(),
    context: { ...scope, releaseId: randomUUID() }, issuedAt: String(now), expiresAt: String(now + lifetimeMs),
  }
  validateRequest(body, sourceId, now)
  return body
}

export function validateRequest(body, owner, now) {
  fields(body, 'wireProfile action sourceId barrierId requestId context issuedAt expiresAt args')
  check(body.wireProfile === PROFILE && body.sourceId === owner && SOURCES.includes(owner))
  withinWindow(body, now)
  validateContext(body.context)
  const ids = [body.barrierId, body.requestId, body.context.deliveryId, body.context.releaseId]
  check(new Set(ids.map(uuid)).size === 4)
  const { args, action } = body
  check(Object.hasOwn(actions, action))
  fields(args, actions[action][0])
  if (action === 'openInstanceSnapshot') {
    uuid(args.workflowInstanceId)
    if (args.rootRevision === 'CURRENT') check(owner === 'svc')
    else ordinal(args.rootRevision, 1)
    unique(array(args.upstream).map(digest))
  } else string(args.sourceSnapshotId)
  if (action === 'openInstanceSnapshot' || action === 'seal') check(['FINAL', 'LIVE'].includes(args.mode))
  if (action === 'readPartition') {
    const p = array(args.partition)
    if (p.length === 2) {
      string(p[0])
      ordinal(p[1], 1)
    } else check(array(p, 3)[0] === 'object' && string(p[1]) && string(p[2]))
    if (args.cursor !== null) string(args.cursor)
  }
  if (action === 'seal') {
    digest(args.catalogDigest)
    digest(args.manifestDigest)
    digest(args.closureDigest)
    check(args.barrierVectorDigest === hash(args.vector))
  }
  if (action === 'hold') {
    digest(args.snapshotId)
    digest(args.manifestDigest)
    const r = fields(args.range, 'partition firstOrdinal itemCount pageDigest')
    ordinal(r.firstOrdinal)
    ordinal(r.itemCount)
    digest(r.pageDigest)
    if (typeof r.partition === 'string') {
      check(['manifest', 'finished'].includes(r.partition) && r.firstOrdinal === '0' && r.itemCount === '1')
    } else {
      const p = array(r.partition)
      check(p[0] === 'source' && SOURCES.includes(p[1]))
      check((p.length === 4 && string(p[2]) && ordinal(p[3], 1)) ||
        (p.length === 5 && p[2] === 'object' && string(p[3]) && string(p[4])))
    }
  }
  if (action === 'release') {
    string(args.holdId)
    check(['DELIVERED', 'ABORTED', 'UNKNOWN'].includes(args.outcome))
  }
  return body
}

export function responseFor(signed, result) {
  const { sourceId, action, barrierId, requestId } = signed.body
  fields(result, actions[action][1])
  return { wireProfile: PROFILE, sourceId, action, barrierId, requestId, requestDigest: hash(signed), result }
}

export function verifyResponse(trust, sent, signed, now) {
  const req = sent.body
  const result = trust.verify(req.sourceId, 'RESPONSE', signed)
  check(same(result, responseFor(sent, result.result)))
  withinWindow(req, now)
  check(encode(signed).length <= PAGE_BYTES, 'RESOURCE_LIMIT')
  return result.result
}

export const pageRange = (source, page) => ({
  partition: ['source', source, ...page.partition], firstOrdinal: page.firstOrdinal,
  itemCount: page.itemCount, pageDigest: page.pageDigest,
})

export function validatePage(page, args, firstOrdinal) {
  fields(page, actions.readPartition[1])
  const { pageDigest, ...payload } = page
  check(pageDigest === hash(payload), 'DIGEST_MISMATCH')
  check(page.sourceSnapshotId === args.sourceSnapshotId && same(page.partition, args.partition))
  check(page.firstOrdinal === String(firstOrdinal) && page.itemCount === String(array(page.items).length))
  if (page.nextCursor !== null) check(string(page.nextCursor) && page.items.length > 0 && page.nextCursor !== args.cursor)
  return page
}

export function validateVector(vector, barrierId, root, sourceId, candidate) {
  array(vector, 4)
  check(vector[0] === PROFILE && vector[1] === barrierId && same(vector[2], [rootKey(root)]))
  const rows = array(vector[3], SOURCES.length)
  check(same(ordered(rows), rows))
  const ids = new Set()
  for (const [i, item] of rows.entries()) {
    const [name, snapshot, proof] = array(item, 3)
    check(SOURCES[i] === name && !ids.has(string(snapshot)))
    ids.add(snapshot)
    digest(proof)
    if (name === sourceId) check(proof === hash(candidate) && snapshot === candidate.body.sourceSnapshotId)
  }
  return vector
}

export function summarizeManifest(manifest) {
  const { catalog, partitions, obligations, closure } = manifest
  return { catalogDigest: hash(catalog), manifestDigest: hash(manifest), cutDigest: hash([partitions, obligations, closure]) }
}

export function validateCatalog(catalog) {
  fields(catalog, 'version sourceVersion policyVersion producers')
  check(catalog.version === '1')
  string(catalog.sourceVersion)
  string(catalog.policyVersion)
  check(array(catalog.producers).length > 0)
  for (const p of catalog.producers) {
    fields(p, 'routeId streamId writerEpoch allowedFactKinds')
    string(p.routeId)
    string(p.streamId)
    ordinal(p.writerEpoch, 1)
    check(unique(array(p.allowedFactKinds).map(string)).size > 0)
  }
  return unique(catalog.producers, p => canonical([p.streamId, p.writerEpoch]))
}
