import { createHash } from 'node:crypto'
import {
  CHUNK_BYTES, array, fields, ordinal, check, string, base64, digest, hashBytes, same, canonical,
} from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

export function validateObject(object, now) {
  fields(object, 'objectId sourceVersion stage mediaType encoding byteLength sha256 chunkMap classification expiresAt')
  for (const key of ['objectId', 'sourceVersion', 'stage', 'mediaType', 'classification']) string(object[key])
  check(object.encoding === 'base64url')
  digest(object.sha256)
  const bytes = ordinal(object.byteLength)
  check(ordinal(object.expiresAt, 1) > BigInt(now), 'EXPIRED')
  let offset = 0n
  let inline
  for (const piece of array(object.chunkMap)) {
    fields(piece, 'offset byteLength sha256 data')
    check(ordinal(piece.offset) === offset)
    const size = ordinal(piece.byteLength, 1)
    check(size <= BigInt(CHUNK_BYTES), 'RESOURCE_LIMIT')
    digest(piece.sha256)
    inline ??= piece.data !== null
    check(inline === (piece.data !== null))
    offset += size
  }
  check(bytes === offset)
  return inline ?? true
}

export function chunkBytes(piece, expected = piece) {
  const { data, ...metadata } = fields(piece, 'offset byteLength sha256 data')
  const { data: original, ...wanted } = expected
  check(same(metadata, wanted))
  const bytes = base64(data, Number(ordinal(piece.byteLength, 1)))
  check(bytes.length <= CHUNK_BYTES && hashBytes(bytes) === piece.sha256, 'DIGEST_MISMATCH')
  return bytes
}

/** A stream verifier is used at both release boundaries. Never hash a decoded string. */
export function objectVerifier(object, now) {
  const inline = validateObject(object, now)
  const hash = createHash('sha256')
  let index = 0
  let length = 0n
  return {
    inline,
    add(piece) {
      check(index < object.chunkMap.length)
      const bytes = chunkBytes(piece, object.chunkMap[index++])
      hash.update(bytes)
      length += BigInt(bytes.length)
      return bytes
    },
    finish() {
      check(index === object.chunkMap.length && length === BigInt(object.byteLength), 'INTERRUPTED')
      check(hash.digest('hex') === object.sha256, 'DIGEST_MISMATCH')
      return length
    },
  }
}

export const objectKey = (sourceId, object) => canonical([sourceId, object.objectId, object.sourceVersion])

export function inlineBytes(object, now = Date.now()) {
  const verifier = objectVerifier(object, now)
  check(verifier.inline)
  const bytes = Buffer.concat(object.chunkMap.map(piece => verifier.add(piece)))
  verifier.finish()
  return bytes
}
