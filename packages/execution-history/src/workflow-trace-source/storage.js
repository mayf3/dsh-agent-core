import {
  constants as flags, closeSync, fsyncSync, fstatSync, mkdirSync, lstatSync, openSync,
  readFileSync, readSync, realpathSync, renameSync, writeFileSync, writeSync, statfsSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { check, encode, fields, hashBytes, parse, same, string, uuid, digest } from './wire.js'

const marker = Buffer.from('WTI1\n')
const frameLimit = 16 * 1024 * 1024
const headerSize = 4 + 32

export function sync(path) {
  const file = openSync(path, flags.O_RDONLY | flags.O_NOFOLLOW)
  try { fsyncSync(file) } finally { closeSync(file) }
}

export function privateDirectory(path) {
  const stat = lstatSync(path)
  check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077)
    && realpathSync(path) === resolve(path), 'RESTRICTED')
  return path
}

export function createPrivate(path) {
  privateDirectory(dirname(path))
  mkdirSync(path, { mode: 0o700 })
  sync(dirname(path))
  return privateDirectory(path)
}

/** All coordinates used as filenames are minted by the owner, never taken from a reader. */
export function publish(parent, name, bytes) {
  privateDirectory(parent)
  check(/^[A-Za-z0-9_-]+$/.test(name))
  const path = join(parent, name)
  const temp = join(parent, randomUUID() + '.pending')
  writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true })
  renameSync(temp, path)
  sync(parent)
}

export function readObject(dir, metadata) {
  const fd = openSync(join(privateDirectory(dir), uuid(metadata.objectId)), flags.O_RDONLY | flags.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    check(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077) && stat.uid === process.getuid())
    check(String(stat.size) === metadata.byteLength, 'DIGEST_MISMATCH')
    const raw = readFileSync(fd)
    check(hashBytes(raw) === metadata.sha256, 'DIGEST_MISMATCH')
    return raw
  } finally { closeSync(fd) }
}

function frame(bytes) {
  check(bytes.length <= frameLimit, 'RESOURCE_LIMIT')
  const header = Buffer.alloc(headerSize)
  header.writeUInt32BE(bytes.length)
  header.set(Buffer.from(hashBytes(bytes), 'hex'), 4)
  return Buffer.concat([header, bytes, marker])
}

function exactly(fd, count) {
  const data = Buffer.alloc(count)
  let n = 0
  while (n < count) {
    const size = readSync(fd, data, n, count - n)
    check(size > 0, 'INTERRUPTED')
    n += size
  }
  return data
}

/** Read only. A torn suffix, missing committed frame or lower checkpoint stops recovery. */
export function recoverFrames(path, expected) {
  const fd = openSync(path, flags.O_RDONLY | flags.O_NOFOLLOW)
  const rows = []
  let previous = null
  try {
    const before = fstatSync(fd)
    check(before.isFile() && before.nlink === 1 && !(before.mode & 0o077) && before.uid === process.getuid())
    let remaining = before.size
    while (remaining) {
      const header = exactly(fd, headerSize)
      const size = header.readUInt32BE()
      check(size <= frameLimit && size + headerSize + marker.length <= remaining, 'INTERRUPTED')
      const bytes = exactly(fd, size)
      const hash = hashBytes(bytes)
      check(header.subarray(4).toString('hex') === hash && exactly(fd, marker.length).equals(marker), 'DIGEST_MISMATCH')
      const item = fields(parse(bytes, frameLimit), 'seq previous epoch at data')
      check(item.seq === String(rows.length + 1) && item.epoch === expected.epoch && item.previous === previous)
      previous = hash
      rows.push(item)
      remaining -= size + headerSize + marker.length
    }
    check(fstatSync(fd).size === before.size && rows.length === expected.count
      && previous === expected.digest, 'INDEX_LAG')
    return rows
  } finally { closeSync(fd) }
}

/** A segment has exactly one creator, and no append-open on existing files.
 * Fence old owners at the process supervisor before creating a successor.
 */
export function createSegment({ dir, epoch, capacity, current, witness, clock = Date.now }) {
  privateDirectory(dir)
  string(epoch)
  check(typeof current === 'function' && typeof witness === 'function' && Number.isSafeInteger(capacity))
  const path = join(dir, 'segment')
  const fd = openSync(path, 'wx', 0o600)
  let count = 0
  let previous = null
  let written = 0
  let closed = false
  let healthy = true
  try { sync(dir) } catch (error) { closeSync(fd); throw error }
  const anchor = () => ({ epoch, count, digest: previous })
  const budget = size => {
    check(!closed && healthy && current(epoch) === true, 'UNFENCED_ROUTE')
    const { bavail, bsize } = statfsSync(dir)
    check(Number.isSafeInteger(size) && size >= 0 && size + written <= capacity &&
      bavail * bsize >= size + frameLimit, 'RESOURCE_LIMIT')
  }
  return {
    path, anchor, budget,
    charge(size) {
      budget(size)
      written += size
    },
    append(data) {
      const bytes = encode({ epoch, seq: String(count + 1), previous, at: String(clock()), data })
      const piece = frame(bytes)
      budget(piece.length)
      try {
        let done = 0
        while (done < piece.length) {
          const length = writeSync(fd, piece, done, piece.length - done)
          check(length > 0, 'INTERRUPTED')
          done += length
        }
        fsyncSync(fd)
        written += done
        count++
        previous = hashBytes(bytes)
        // Crash before the independent watermark leaves an unverifiable prefix.
        check(witness(Object.freeze(anchor())) === true, 'INDEX_LAG')
        return anchor()
      } catch (error) {
        healthy = false
        throw error
      }
    },
    close() {
      if (closed) return
      closed = true
      closeSync(fd)
    },
  }
}

/** A second custodian may be a service. This implementation persists a
 * per-epoch monotonic watermark in a separate private control directory. */
export function localWatermark(dir, epoch) {
  privateDirectory(dir)
  const name = 'anchor-' + uuid(epoch)
  const key = join(dir, name)
  const fd = openSync(key, 'wx', 0o600)
  closeSync(fd)
  sync(dir)
  let expected = 0
  function read() {
    const saved = fields(parse(readFileSync(key)), 'epoch count digest')
    check(saved.epoch === epoch && saved.count === expected)
    digest(saved.digest)
    return saved
  }
  return {
    read,
    record(point) {
      check(point.epoch === epoch && point.count === expected + 1)
      publish(dir, name, encode(point))
      expected++
      return same(point, read())
    },
  }
}
