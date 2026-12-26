/** WTI/1 control values. Business payloads use opaque bytes, never this codec. */
import { createHash } from 'node:crypto'

export const PROFILE = 'WTI/1'
export const WIRE_DIGEST = 'd48babd9e40622c31eb86d28b7a73da7ab6a9ec14007e868c36cdab62ccf5329'
export const VECTORS_DIGEST = '2aefe91e8b27d9141d9fcaa95b9679317eddd38031080a71442088b315bfe9df'
export const PAGE_BYTES = 1024 * 1024
export const CHUNK_BYTES = 256 * 1024
export const SOURCES = Object.freeze(['core', 'harness', 'svc'])

/** Only safe reason codes cross service boundaries. Never include a body or an identifier. */
export class TraceError extends Error {
  constructor(code) {
    super(code)
    this.name = 'TraceError'
    this.code = code
  }
}

export function check(condition, code = 'CONFLICT') {
  if (!condition) throw new TraceError(code)
}

export function string(value) {
  check(typeof value === 'string' && value.length > 0 && value.isWellFormed())
  return value
}

export function uuid(value) {
  check(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(string(value)))
  return value
}

export function ordinal(value, min = 0) {
  check(/^(0|[1-9][0-9]{0,19})$/.test(string(value)) && BigInt(value) >= BigInt(min))
  return BigInt(value)
}

export function digest(value) {
  check(/^[a-f0-9]{64}$/.test(string(value)))
  return value
}

export function array(value, length) {
  check(Array.isArray(value) && (length === undefined || value.length === length))
  return value
}

export function fields(record, required, optional = '') {
  check(record !== null && typeof record === 'object' && !Array.isArray(record))
  const keys = required.split(' ').filter(Boolean)
  const allowed = new Set([...keys, ...optional.split(' ').filter(Boolean)])
  check(keys.every(k => Object.hasOwn(record, k)) && Object.keys(record).every(k => allowed.has(k)))
  return record
}

export function canonical(value, depth = 0) {
  check(depth <= 64, 'RESOURCE_LIMIT')
  if (typeof value === 'string') return JSON.stringify(string(value))
  if (typeof value === 'number') {
    check(Number.isSafeInteger(value) && !Object.is(value, -0))
    return JSON.stringify(value)
  }
  if (value === null || typeof value === 'boolean') return JSON.stringify(value)
  check(value && typeof value === 'object' && !Object.getOwnPropertySymbols(value).length)
  if (Array.isArray(value)) {
    check(Object.keys(value).length === value.length)
    return '[' + Array.from(value, entry => canonical(entry, depth + 1)).join(',') + ']'
  }
  check([Object.prototype, null].includes(Object.getPrototypeOf(value)))
  const entries = Object.keys(value).sort().map(key =>
    JSON.stringify(string(key)) + ':' + canonical(value[key], depth + 1))
  return '{' + entries.join(',') + '}'
}

export const encode = value => Buffer.from(canonical(value), 'utf8')
export const hashBytes = bytes => createHash('sha256').update(bytes).digest('hex')
export const hash = value => hashBytes(encode(value))
export const ordered = values => [...values].map(value => ({value,key:encode(value)}))
  .sort((a,b) => Buffer.compare(a.key,b.key)).map(pair => pair.value)
export const same = (a, b) => canonical(a) === canonical(b)
export const clone = value => JSON.parse(canonical(value))

export function parse(bytes, limit = PAGE_BYTES) {
  const data = Buffer.from(bytes)
  check(data.length <= limit, 'RESOURCE_LIMIT')
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data))
    check(encode(value).equals(data))
    return value
  } catch {
    throw new TraceError('CONFLICT')
  }
}

export function base64(value, expected) {
  check(typeof value === 'string' && /^[a-zA-Z0-9_-]*$/.test(value))
  const bytes = Buffer.from(value, 'base64url')
  check(bytes.toString('base64url') === value && (expected === undefined || bytes.length === expected))
  return bytes
}

export function rootKey(root) {
  array(root, 4)
  string(root[0])
  string(root[1])
  uuid(root[2])
  ordinal(root[3], 1)
  return root
}

export function eventKey(key) {
  array(key, 5)
  check(SOURCES.includes(key[0]))
  string(key[1])
  ordinal(key[2], 1)
  ordinal(key[3], 1)
  ordinal(key[4])
  return key
}

export function node(value) {
  array(value, 2)
  rootKey(value[0])
  eventKey(value[1])
  return value
}

export function unique(entries, key = canonical) {
  const map = new Map()
  for (const entry of entries) {
    const id = key(entry)
    check(!map.has(id))
    map.set(id, entry)
  }
  return map
}

export function withinWindow(body, now, maxMs = 60_000) {
  const from = ordinal(body.issuedAt, 1)
  const until = ordinal(body.expiresAt, 1)
  check(from <= BigInt(now) && BigInt(now) < until && until - from <= BigInt(maxMs), 'SNAPSHOT_EXPIRED')
}
