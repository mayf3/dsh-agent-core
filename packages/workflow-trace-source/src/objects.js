import { CHUNK_BYTES, hashBytes } from './wire.js'

export function packObject({ objectId, sourceVersion, stage, mediaType, classification, expiresAt }, raw, inline = true) {
  const data = Buffer.from(raw)
  const chunkMap = []
  for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
    const piece = data.subarray(offset, offset + CHUNK_BYTES)
    chunkMap.push({ offset: String(offset), byteLength: String(piece.length), sha256: hashBytes(piece),
      data: inline ? piece.toString('base64url') : null })
  }
  return { objectId, sourceVersion, stage, mediaType, encoding: 'base64url', classification,
    expiresAt, byteLength: String(data.length), sha256: hashBytes(data), chunkMap }
}
