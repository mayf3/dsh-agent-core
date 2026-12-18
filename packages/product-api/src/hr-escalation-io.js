/** Private HR wake record validation, durable publication and cross-process locks. */
import {
  closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { safeTimerIdentifier } from '../../workflow-execution/src/recovery/timer-escalation.js'

import {
  hrEscalationRequestDigest,
  validateHrEscalationWakePayload,
} from './hr-escalation-wakes.js'

export const HR_ESCALATION_RECORD_VERSION = 1
export const HR_ESCALATION_RECORD_KIND = 'hr-escalation-wake'
export const HR_ESCALATION_WAKE_STATES = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  DISPATCHED: 'DISPATCHED',
})

const STATE_SET = new Set(Object.values(HR_ESCALATION_WAKE_STATES))
export const RECORD_FILE_PREFIX = 'record-'
export const RECORD_FILE_SUFFIX = '.json'
const MAX_RECORD_BYTES = 16_384
const MAX_TEXT = 256
const SAFE_SERVICE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/
export const SAFE_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/
export const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/
const RECORD_KEYS = new Set([
  'version', 'kind', 'requestId', 'requestDigest', 'payload', 'service',
  'state', 'acceptedAtMs', 'updatedAtMs', 'dispatchedAtMs', 'dispatchRef',
  'lastErrorCode',
])
const SERVICE_KEYS = new Set(['principalId', 'principalType', 'clientId'])
const LOCK_KEYS = new Set(['version', 'pid', 'token', 'acquiredAtMs'])
const FORBIDDEN_KEYS = new Set([
  'token', 'accessToken', 'refreshToken', 'credential', 'credentials',
  'password', 'secret', 'authorization', 'cookie', 'apiKey', 'body',
  'message', 'prompt', 'output', 'content', 'text',
])

export function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function fail(code, extra = {}) {
  return { ok: false, code, ...extra }
}

export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

export function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0
}

export function normalizeService(service) {
  if (service === undefined || service === null) return { ok: true, service: null }
  if (!plainObject(service)) return fail('invalid_arguments', { status: 400 })
  const keys = Object.keys(service)
  if (keys.length === 0 || keys.some((key) => !SERVICE_KEYS.has(key) || FORBIDDEN_KEYS.has(key))) {
    return fail('invalid_arguments', { status: 400 })
  }
  const { principalId, principalType, clientId } = service
  for (const value of [principalId, principalType, clientId]) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TEXT
      || safeTimerIdentifier(value) === null || !SAFE_SERVICE_TOKEN_RE.test(value)) {
      return fail('invalid_arguments', { status: 400 })
    }
  }
  return {
    ok: true,
    service: Object.freeze({ principalId, principalType, clientId }),
  }
}

export function validatePayloadObject(payload) {
  try {
    const normalized = validateHrEscalationWakePayload(payload)
    if (payload?.requestId !== normalized.requestId) return undefined
    return normalized
  } catch {
    return undefined
  }
}

export function samePayload(left, right) {
  const a = validatePayloadObject(left)
  const b = validatePayloadObject(right)
  if (a === undefined || b === undefined) return false
  return Object.keys(a).every((key) => a[key] === b[key])
}

export function sameService(left, right) {
  if (left === null || left === undefined) return right === null || right === undefined
  if (right === null || right === undefined) return false
  return left.principalId === right.principalId
    && left.principalType === right.principalType
    && left.clientId === right.clientId
}

function validateRecordObject(record) {
  if (!plainObject(record)) return false
  if (Object.keys(record).some((key) => !RECORD_KEYS.has(key) || FORBIDDEN_KEYS.has(key))) return false
  if (record.version !== HR_ESCALATION_RECORD_VERSION || record.kind !== HR_ESCALATION_RECORD_KIND) return false
  const payload = validatePayloadObject(record.payload)
  if (payload === undefined) return false
  if (record.requestId !== payload.requestId) return false
  if (record.requestDigest !== hrEscalationRequestDigest(payload)) return false
  if (!STATE_SET.has(record.state)) return false
  if (!isNonNegativeInt(record.acceptedAtMs) || !isNonNegativeInt(record.updatedAtMs)) return false
  if (record.updatedAtMs < record.acceptedAtMs) return false
  if (record.service !== null) {
    if (!plainObject(record.service)) return false
    if (Object.keys(record.service).some((key) => !SERVICE_KEYS.has(key))) return false
    const normalized = normalizeService(record.service)
    if (!normalized.ok) return false
  }
  if (record.lastErrorCode !== null
    && (typeof record.lastErrorCode !== 'string' || !SAFE_CODE_RE.test(record.lastErrorCode))) return false
  if (record.state === HR_ESCALATION_WAKE_STATES.ACCEPTED) {
    if (record.dispatchedAtMs !== null || record.dispatchRef !== null) return false
  } else {
    if (!isNonNegativeInt(record.dispatchedAtMs) || record.dispatchedAtMs < record.acceptedAtMs) return false
    if (record.dispatchRef !== null
      && (typeof record.dispatchRef !== 'string' || !SAFE_REF_RE.test(record.dispatchRef))) return false
  }
  return true
}

function writeAll(fd, buffer) {
  let offset = 0
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset)
    if (!(written > 0)) throw new Error('short durable write')
    offset += written
  }
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

export function ensurePrivateDirectory(dir) {
  if (typeof dir !== 'string' || dir === '' || !isAbsolute(dir) || resolve(dir) !== dir || dir.includes('\0')) {
    return fail('store_not_private', { detail: 'store directory must be an absolute path' })
  }
  let stat
  try {
    stat = lstatSync(dir)
  } catch (error) {
    if (error?.code !== 'ENOENT') return fail('storage_error')
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      stat = lstatSync(dir)
    } catch {
      return fail('storage_error')
    }
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()
    || (stat.mode & 0o777) !== 0o700) {
    return fail('store_not_private', { detail: 'store directory must be an owner-owned 0700 non-symlink directory' })
  }
  return { ok: true }
}

function readPrivateFile(path, maximum = MAX_RECORD_BYTES) {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'not_found' }
    return fail('storage_error')
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()
    || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > maximum) {
    return fail('storage_unverifiable', { corrupt: true })
  }
  if (stat.size === 0) return fail('storage_unverifiable', { corrupt: true, detail: 'record file is empty' })
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const bytes = readFileSync(fd)
    if (bytes.length === 0 || bytes.length > maximum) return fail('storage_unverifiable', { corrupt: true })
    return { ok: true, bytes }
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, exists: false, code: 'not_found' }
    return fail('storage_error')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function recordPathFor(dir, requestId) {
  const digest = createHash('sha256').update(String(requestId), 'utf8').digest('hex')
  return join(dir, `${RECORD_FILE_PREFIX}${digest}${RECORD_FILE_SUFFIX}`)
}

export function readRecordFile(path) {
  const read = readPrivateFile(path)
  if (!read.ok) return read
  let record
  try {
    record = JSON.parse(read.bytes.toString('utf8'))
  } catch {
    return fail('storage_unverifiable', { corrupt: true, detail: 'record JSON cannot be parsed' })
  }
  if (!validateRecordObject(record)) {
    return fail('storage_unverifiable', { corrupt: true, detail: 'record does not conform to the versioned schema' })
  }
  return { ok: true, record }
}

function writeTempFile(dir, bytes) {
  const temp = join(dir, `.tmp-${process.pid}-${randomUUID()}`)
  let fd
  try {
    fd = openSync(
      temp,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    )
    writeAll(fd, bytes)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    return { ok: true, temp }
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* best effort */ } }
    try { unlinkSync(temp) } catch { /* absent */ }
    return fail('storage_error', { causeCode: error?.code })
  }
}

export function publishExclusive(dir, targetPath, bytes) {
  const staged = writeTempFile(dir, bytes)
  if (!staged.ok) return staged
  try {
    linkSync(staged.temp, targetPath)
  } catch (error) {
    try { unlinkSync(staged.temp) } catch { /* absent */ }
    if (error?.code === 'EEXIST') return { ok: false, exists: true, code: 'exists' }
    return fail('storage_error', { causeCode: error?.code })
  }
  try { unlinkSync(staged.temp) } catch { return fail('storage_error') }
  try {
    syncDirectory(dir)
  } catch {
    return fail('storage_error', { detail: 'directory fsync failed after publish' })
  }
  return { ok: true }
}

export function replaceAtomic(dir, targetPath, bytes) {
  let existing
  try {
    existing = lstatSync(targetPath)
  } catch (error) {
    return fail(error?.code === 'ENOENT' ? 'not_found' : 'storage_error')
  }
  if (!existing.isFile() || existing.isSymbolicLink() || existing.uid !== process.getuid?.()
    || (existing.mode & 0o777) !== 0o600 || existing.nlink !== 1) {
    return fail('storage_unverifiable', { corrupt: true })
  }
  const staged = writeTempFile(dir, bytes)
  if (!staged.ok) return staged
  try {
    renameSync(staged.temp, targetPath)
  } catch {
    try { unlinkSync(staged.temp) } catch { /* absent */ }
    return fail('storage_error')
  }
  try {
    syncDirectory(dir)
  } catch {
    return fail('storage_error', { detail: 'directory fsync failed after replace' })
  }
  return { ok: true }
}

export function serializeRecord(record) {
  return Buffer.from(`${JSON.stringify(record)}\n`, 'utf8')
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    return null
  }
}

function parseLock(raw) {
  try {
    const parsed = JSON.parse(raw)
    if (!plainObject(parsed)) return null
    const keys = Object.keys(parsed)
    if (keys.length !== 4 || !keys.every((key) => LOCK_KEYS.has(key))) return null
    if (parsed.version === 1
      && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
      && typeof parsed.token === 'string' && parsed.token !== ''
      && isNonNegativeInt(parsed.acquiredAtMs)) {
      return parsed
    }
  } catch { /* unverifiable */ }
  return null
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

export async function acquireFileLock(dir, lockPath, { timeoutMs = 0, clock = () => Date.now() } = {}) {
  const startedAt = clock()
  const identity = {
    version: 1,
    pid: process.pid,
    token: randomUUID(),
    acquiredAtMs: startedAt,
  }
  const bytes = Buffer.from(`${JSON.stringify(identity)}\n`, 'utf8')
  for (;;) {
    const staged = writeTempFile(dir, bytes)
    if (!staged.ok) return staged
    let linkError
    try {
      linkSync(staged.temp, lockPath)
      linkError = undefined
    } catch (error) {
      linkError = error
    }
    try { unlinkSync(staged.temp) } catch { /* absent */ }
    if (linkError === undefined) {
      try { syncDirectory(dir) } catch {
        try { unlinkSync(lockPath) } catch { /* absent */ }
        return fail('storage_error')
      }
      return { ok: true, token: identity.token, lockPath }
    }
    if (linkError?.code !== 'EEXIST') return fail('storage_error')
    let raw
    try {
      raw = readFileSync(lockPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      return fail('storage_error')
    }
    const observed = parseLock(raw)
    if (observed === null) return fail('lock_unverifiable')
    if (pidAlive(observed.pid) === false) {
      try {
        const current = readFileSync(lockPath, 'utf8')
        if (current === raw) unlinkSync(lockPath)
      } catch { /* another contender may have reaped it */ }
      continue
    }
    if (clock() - startedAt >= timeoutMs) return fail('lock_busy')
    await sleep(10 + Math.floor(Math.random() * 10))
  }
}

export async function releaseFileLock(dir, lockPath, token) {
  let raw
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, released: false }
    return fail('storage_error')
  }
  const observed = parseLock(raw)
  if (observed === null) return fail('lock_unverifiable')
  if (observed.pid !== process.pid || observed.token !== token) return { ok: false, code: 'lock_not_owned' }
  try {
    const current = readFileSync(lockPath, 'utf8')
    if (current === raw) unlinkSync(lockPath)
    try { syncDirectory(dir) } catch { /* release best effort */ }
  } catch (error) {
    if (error?.code !== 'ENOENT') return fail('storage_error')
  }
  return { ok: true, released: true }
}
