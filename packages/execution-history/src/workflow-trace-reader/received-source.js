/** The managed reader builds an independent index, using the member lists in
 * the sealed source manifests. Only authenticated in-order pages can supply
 * bytes. Cursor EOF alone never certifies a member or an object. */
import { check, array, fields, hash, same, string, canonical, unique, ordinal } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { validatePage } from '../../../broker/src/capabilities/workflow/trace-wire/protocol.js'
import { verifyMemberOrder, verifyMembers } from './snapshots.js'
import { objectKey, objectVerifier } from './content.js'

export function receiveSource({ sourceId, manifest, sourceSnapshotId, root, expiresAt, clock, classes }) {
  const events = new Map()
  const memberProofs = new Map()
  const objects = new Map()
  const partitions = new Map()
  const used = new Set()
  const seen = new Map()
  let verifiedBytes = 0n
  let complete = false
  const producers = unique(manifest.catalog.producers,p => canonical([p.streamId,p.writerEpoch]))
  const slot = partition => canonical(partition)
  function expect(partition, cursor, consume) {
    const key = slot(partition)
    check(!partitions.has(key) && !used.has(cursor))
    partitions.set(key,{ cursor,consume, position:0 })
  }

  function capture(object) {
    check(classes.includes(object.classification) && ordinal(object.expiresAt) >= BigInt(expiresAt),'RESTRICTED')
    const key = objectKey(sourceId,object)
    const known = objects.get(key)
    const verifier = objectVerifier(object,clock())
    const meta = { ...object, chunkMap:object.chunkMap.map(piece => ({...piece,data:null})) }
    if (known) {
      check(same(known.metadata,meta) && known.inline === verifier.inline)
      if (verifier.inline) {
        object.chunkMap.forEach(piece => verifier.add(piece))
        verifier.finish()
      }
      return known.metadata
    }
    const parts = []
    const state = {metadata:meta, inline:verifier.inline, parts, finished:false}
    objects.set(key,state)
    function add(list, last) {
      check(!state.finished)
      for (const piece of list) parts.push(verifier.add(piece))
      if (last) {
        verifiedBytes += verifier.finish()
        state.finished = true
      }
    }
    if (verifier.inline) add(object.chunkMap,true)
    else expect(['object',object.objectId,object.sourceVersion],object.objectId,add)
    return meta
  }

  for (const p of manifest.partitions) {
    const partition = [p.streamId,p.writerEpoch]
    const producer = producers.get(slot(partition))
    check(producer,'UNFENCED_ROUTE')
    const entries = []
    expect(partition,p.cursor,(members,last) => {
      for (const raw of members) {
        fields(raw,'eventKey root kind stage native parents handoff objects')
        check(raw.eventKey[0] === sourceId && same(raw.root,root) && producer.allowedFactKinds.includes(raw.kind))
        verifyMemberOrder(raw,entries.length,entries.at(-1)?.[0],p)
        const key = canonical(raw.eventKey)
        const memberDigest = hash(raw)
        entries.push([raw.eventKey,memberDigest])
        check(!events.has(key))
        const record = {...raw,objects:array(raw.objects).map(capture)}
        memberProofs.set(key,{memberDigest,recordDigest:hash(record)})
        events.set(key,record)
      }
      if (last) verifyMembers(entries,p)
      else check(BigInt(entries.length) < ordinal(p.count),'INTERRUPTED')
    })
  }
  check(partitions.size === producers.size && producers.size)
  function page(cursor, value) {
    check(!complete && clock() < expiresAt,'SNAPSHOT_EXPIRED')
    const { partition, nextCursor } = value
    const part = partitions.get(slot(partition))
    check(part)
    const address = canonical([partition,string(cursor)])
    if (seen.has(address)) {
      check(seen.get(address) === hash(value),'DIGEST_MISMATCH')
      return false
    }
    check(part.cursor === cursor && !used.has(cursor), 'INTERRUPTED')
    validatePage(value,{ sourceSnapshotId, partition, cursor },part.position)
    used.add(cursor)
    seen.set(address,hash(value))
    if (nextCursor !== null) check(!used.has(nextCursor),'INTERRUPTED')
    part.consume(value.items,nextCursor === null)
    part.position += value.items.length
    part.cursor = nextCursor
    return true
  }

  function requireEndOfPartitions() {
    check([...partitions.values()].every(p => p.cursor === null),'INTERRUPTED')
  }

  function finish() {
    check(!complete && clock() < expiresAt,'INTERRUPTED')
    requireEndOfPartitions()
    check([...objects.values()].every(v => v.finished),'INTERRUPTED')
    complete = true
    return { events, memberProofs, objects, verifiedBytes, manifest }
  }
  return Object.freeze({ page,finish })
}
