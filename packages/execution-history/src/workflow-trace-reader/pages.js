import { openSync, closeSync, fstatSync, readSync, writeSync, unlinkSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { encode, parse, hashBytes, check, PAGE_BYTES } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

function immutable(value) {
  if (value && typeof value === 'object') {
    for (const part of Object.values(value)) immutable(part)
    Object.freeze(value)
  }
  return value
}

/** Scratch only. An unlinked descriptor cannot turn into a durable download URL. */
export function openPageStore(privateDir, capacity) {
  const stat = lstatSync(privateDir)
  check(stat.isDirectory() && !stat.isSymbolicLink() && !(stat.mode & 0o077) && stat.uid === process.getuid(), 'RESTRICTED')
  check(Number.isSafeInteger(capacity) && capacity > 0, 'RESOURCE_LIMIT')
  const path = join(privateDir, randomUUID())
  const fd = openSync(path, 'wx+', 0o600)
  try {
    unlinkSync(path)
    check(fstatSync(fd).nlink === 0)
  } catch (error) {
    closeSync(fd)
    throw error
  }
  let position = 0
  let closed = false
  const locations = new Map()
  // Inspection often reads many objects in one page. Reuse only a few
  // parsed, deeply immutable pages. Every lookup still checks the original
  // scratch bytes, and every actual disclosure obtains a new authorization.
  const parsed = new Map()
  return Object.freeze({
    put(page) {
      const bytes = encode(page)
      check(!closed && bytes.length <= PAGE_BYTES && bytes.length + position <= capacity, 'RESOURCE_LIMIT')
      const id = randomUUID()
      let written = 0
      while (written < bytes.length) {
        const n = writeSync(fd, bytes, written, bytes.length - written, position + written)
        check(n > 0, 'INTERRUPTED')
        written += n
      }
      locations.set(id, { offset: position, length: written, digest: hashBytes(bytes) })
      position += written
      return id
    },
    read(id) {
      check(!closed && locations.has(id), 'SNAPSHOT_EXPIRED')
      const { length, offset, digest } = locations.get(id)
      const bytes = Buffer.alloc(length)
      let read = 0
      while (read < length) {
        const n = readSync(fd, bytes, read, length - read, offset + read)
        check(n > 0, 'INTERRUPTED')
        read += n
      }
      check(hashBytes(bytes) === digest, 'DIGEST_MISMATCH')
      const page = parsed.get(id) ?? immutable(parse(bytes))
      parsed.delete(id)
      if (parsed.size === 3) parsed.delete(parsed.keys().next().value)
      parsed.set(id,page)
      return page
    },
    close() {
      if (closed) return
      closed = true
      parsed.clear()
      locations.clear()
      closeSync(fd)
    },
  })
}
