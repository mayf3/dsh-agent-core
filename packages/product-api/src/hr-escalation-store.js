/**
 * AGENT_CORE_TIMER_ESCALATION_V1 CTR-WTE-002 — versioned, atomic,
 * install-private acceptance store for the restricted `HR_ESCALATION_WAKE`
 * loopback endpoint.
 *
 * Every accepted wake is published as an immutable-once-accepted versioned
 * JSON record using the CTR-OF-005 discipline: temp write (0600) + fsync +
 * exclusive link + directory fsync BEFORE the HTTP handler is allowed to ACK
 * 200. Same requestId + same principal + same closed body reuses the durable
 * record; any drift returns a deterministic conflict; empty/corrupt files are
 * retained and rejected (never repaired or deleted). The store keeps no
 * in-memory dedupe state and never stores credentials, private bodies or raw
 * model output.
 *
 * Cross-process writes serialize on an owner-carrying lock artifact; startup
 * recovery scans accepted-undispatched records and resumes them under the
 * single active processor lock (`processor.lock`, dead-owner reaping by PID
 * liveness only).
 */

import {
  closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, renameSync, unlinkSync, writeSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'

import {
  hrEscalationRequestDigest,
  hrEscalationRequestId,
  validateHrEscalationWakePayload,
} from './hr-escalation-wakes.js'

export const HR_ESCALATION_RECORD_VERSION = 1
export const HR_ESCALATION_RECORD_KIND = 'hr-escalation-wake'
export const HR_ESCALATION_WAKE_STATES = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  DISPATCHED: 'DISPATCHED',
})

const STATE_SET = new Set(Object.values(HR_ESCALATION_WAKE_STATES))
const RECORD_FILE_PREFIX = 'record-'
const RECORD_FILE_SUFFIX = '.json'
const MAX_RECORD_BYTES = 16_384
const MAX_TEXT = 256
const SAFE_SERVICE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/
const SAFE_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/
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

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(code, extra = {}) {
  return { ok: false, code, ...extra }
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0
}

function normalizeService(service) {
  if (service === undefined || service === null) return { ok: true, service: null }
  if (!plainObject(service)) return fail('invalid_arguments', { status: 400 })
  const keys = Object.keys(service)
  if (keys.length === 0 || keys.some((key) => !SERVICE_KEYS.has(key) || FORBIDDEN_KEYS.has(key))) {
    return fail('invalid_arguments', { status: 400 })
  }
  const { principalId, principalType, clientId } = service
  for (const value of [principalId, principalType, clientId]) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TEXT
      || value.trim() !== value || !SAFE_SERVICE_TOKEN_RE.test(value)) {
      return fail('invalid_arguments', { status: 400 })
    }
  }
  return {
    ok: true,
    service: Object.freeze({ principalId, principalType, clientId }),
  }
}

function validatePayloadObject(payload) {
  try {
    const normalized = validateHrEscalationWakePayload(payload)
    if (payload?.requestId !== normalized.requestId) return undefined
    return normalized
  } catch {
    return undefined
  }
}

function samePayload(left, right) {
  const a = validatePayloadObject(left)
  const b = validatePayloadObject(right)
  if (a === undefined || b === undefined) return false
  return Object.keys(a).every((key) => a[key] === b[key])
}

function sameService(left, right) {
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

function ensurePrivateDirectory(dir) {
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

function recordPathFor(dir, requestId) {
  const digest = createHash('sha256').update(String(requestId), 'utf8').digest('hex')
  return join(dir, `${RECORD_FILE_PREFIX}${digest}${RECORD_FILE_SUFFIX}`)
}

function readRecordFile(path) {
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

function publishExclusive(dir, targetPath, bytes) {
  const staged = writeTempFile(dir, bytes)
  if (!staged.ok) return staged
  try {
    linkSync(staged.temp, targetPath)
  } catch (error) {
    try { unlinkSync(staged.temp) } catch { /* absent */ }
    if (error?.code === 'EEXIST') return { ok: false, exists: true, code: 'exists' }
    return fail('storage_error', { causeCode: error?.code })
  }
  try { unlinkSync(staged.temp) } catch { /* link already published */ }
  try {
    syncDirectory(dir)
  } catch {
    return fail('storage_error', { detail: 'directory fsync failed after publish' })
  }
  return { ok: true }
}

function replaceAtomic(dir, targetPath, bytes) {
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

function serializeRecord(record) {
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

async function acquireFileLock(dir, lockPath, { timeoutMs = 0, clock = () => Date.now() } = {}) {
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

async function releaseFileLock(dir, lockPath, token) {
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

export class HrEscalationWakeStore {
  constructor({ dir, clock = () => Date.now(), log = {}, processorLockTimeoutMs = 0 } = {}) {
    const ensured = ensurePrivateDirectory(dir)
    if (!ensured.ok) {
      throw Object.assign(new Error(`hr-escalation store: ${ensured.detail ?? ensured.code}`), { code: ensured.code })
    }
    this.dir = dir
    this.clock = clock
    this.log = log
    this.processorLockTimeoutMs = processorLockTimeoutMs
    this._queue = Promise.resolve()
    this._lockPath = join(dir, 'store.lock')
    this._processorLockPath = join(dir, 'processor.lock')
  }

  _now() {
    const now = this.clock()
    if (!isNonNegativeInt(now)) {
      throw Object.assign(new Error('hr-escalation store: clock returned an invalid time'), { code: 'storage_error' })
    }
    return now
  }

  _mutate(fn) {
    const run = this._queue.then(async () => {
      const lock = await acquireFileLock(this.dir, this._lockPath, {
        timeoutMs: 5_000,
        clock: this.clock,
      })
      if (!lock.ok) return fail(lock.code === 'lock_unverifiable' ? 'storage_unverifiable' : 'storage_error', { status: 503 })
      try {
        return await fn()
      } finally {
        await releaseFileLock(this.dir, this._lockPath, lock.token)
      }
    })
    this._queue = run.catch(() => {})
    return run
  }

  recordPath(requestId) {
    return recordPathFor(this.dir, requestId)
  }

  async readRecord(requestId) {
    if (typeof requestId !== 'string' || requestId === '') return fail('invalid_arguments', { status: 400 })
    const read = readRecordFile(recordPathFor(this.dir, requestId))
    if (!read.ok) {
      return fail(read.code === 'not_found' ? 'not_found' : read.code, {
        status: read.code === 'not_found' ? 404 : 503,
        ...(read.corrupt ? { corrupt: true } : {}),
      })
    }
    return { ok: true, record: read.record }
  }

  _matchExisting(existing, candidate) {
    if (!existing.ok) {
      if (existing.corrupt === true || existing.code === 'storage_unverifiable') {
        return fail('storage_unverifiable', { status: 503, corrupt: true })
      }
      return fail('storage_error', { status: 503 })
    }
    const current = existing.record
    if (current.requestId !== candidate.requestId
      || current.requestDigest !== candidate.requestDigest
      || !samePayload(current.payload, candidate.payload)
      || !sameService(current.service, candidate.service)) {
      return fail('hr_escalation_conflict', { status: 409, conflict: true })
    }
    return {
      ok: true,
      accepted: true,
      reused: true,
      requestId: current.requestId,
      requestDigest: current.requestDigest,
    }
  }

  /**
   * Atomic exclusive acceptance. ACK only after the full versioned record is
   * fsynced and its directory entry is fsynced.
   */
  async accept(input, context = {}) {
    let payloadInput = input
    let serviceInput = context?.service
    let requestIdInput = context?.requestId
    if (plainObject(input) && !Object.hasOwn(input, 'phase') && plainObject(input.payload)) {
      payloadInput = input.payload
      serviceInput = input.service ?? serviceInput
      requestIdInput = input.requestId ?? requestIdInput
    }
    const payload = validatePayloadObject(payloadInput)
    if (payload === undefined) return fail('invalid_arguments', { status: 400 })
    const expectedId = hrEscalationRequestId(payload)
    const expectedDigest = hrEscalationRequestDigest(payload)
    if (requestIdInput !== undefined && requestIdInput !== expectedId) {
      return fail('invalid_arguments', { status: 400 })
    }
    const normalizedService = normalizeService(serviceInput)
    if (!normalizedService.ok) return normalizedService

    return this._mutate(async () => {
      const path = recordPathFor(this.dir, expectedId)
      const existing = readRecordFile(path)
      if (existing.ok || existing.exists === true || existing.corrupt === true) {
        return this._matchExisting(existing, {
          requestId: expectedId,
          requestDigest: expectedDigest,
          payload,
          service: normalizedService.service,
        })
      }
      if (existing.code !== 'not_found') return fail('storage_error', { status: 503 })
      let now
      try { now = this._now() } catch { return fail('storage_error', { status: 503 }) }
      const record = {
        version: HR_ESCALATION_RECORD_VERSION,
        kind: HR_ESCALATION_RECORD_KIND,
        requestId: expectedId,
        requestDigest: expectedDigest,
        payload: clone(payload),
        service: normalizedService.service === null ? null : clone(normalizedService.service),
        state: HR_ESCALATION_WAKE_STATES.ACCEPTED,
        acceptedAtMs: now,
        updatedAtMs: now,
        dispatchedAtMs: null,
        dispatchRef: null,
        lastErrorCode: null,
      }
      const published = publishExclusive(this.dir, path, serializeRecord(record))
      if (published.ok) {
        return { ok: true, accepted: true, requestId: expectedId, requestDigest: expectedDigest }
      }
      if (published.exists === true) {
        const after = readRecordFile(path)
        return this._matchExisting(after, record)
      }
      return fail('storage_error', { status: 503 })
    })
  }

  /** Seam signature used by `handleHrEscalationWakeRequest`. */
  async hrEscalationWake(payload, context = {}) {
    try {
      return await this.accept(payload, context)
    } catch (error) {
      return fail(typeof error?.code === 'string' && SAFE_CODE_RE.test(error.code)
        ? error.code
        : 'storage_unavailable', { status: 503 })
    }
  }

  async recordFailure(requestId, { code } = {}) {
    if (typeof requestId !== 'string' || requestId === '') return fail('invalid_arguments', { status: 400 })
    if (typeof code !== 'string' || !SAFE_CODE_RE.test(code)) return fail('invalid_arguments', { status: 400 })
    return this._mutate(async () => {
      const path = recordPathFor(this.dir, requestId)
      const read = readRecordFile(path)
      if (!read.ok) {
        if (read.corrupt === true || read.code === 'storage_unverifiable') {
          return fail('storage_unverifiable', { status: 503, corrupt: true })
        }
        return fail(read.code === 'not_found' ? 'not_found' : 'storage_error', {
          status: read.code === 'not_found' ? 404 : 503,
        })
      }
      let now
      try { now = this._now() } catch { return fail('storage_error', { status: 503 }) }
      const record = { ...read.record, lastErrorCode: code, updatedAtMs: now }
      const replaced = replaceAtomic(this.dir, path, serializeRecord(record))
      if (!replaced.ok) return fail(replaced.corrupt ? 'storage_unverifiable' : 'storage_error', { status: 503 })
      return { ok: true, record }
    })
  }

  /**
   * Mark an accepted record as dispatched after the single active processor
   * has delivered it downstream. Dispatched records are terminal for startup
   * recovery (later duplicates are idempotent no-ops by requestId).
   */
  async markDispatched(requestId, { ref = null, atMs } = {}) {
    if (typeof requestId !== 'string' || requestId === '') return fail('invalid_arguments', { status: 400 })
    if (ref !== null && (typeof ref !== 'string' || !SAFE_REF_RE.test(ref))) {
      return fail('invalid_arguments', { status: 400 })
    }
    return this._mutate(async () => {
      const path = recordPathFor(this.dir, requestId)
      const read = readRecordFile(path)
      if (!read.ok) {
        if (read.corrupt === true || read.code === 'storage_unverifiable') {
          return fail('storage_unverifiable', { status: 503, corrupt: true })
        }
        return fail(read.code === 'not_found' ? 'not_found' : 'storage_error', {
          status: read.code === 'not_found' ? 404 : 503,
        })
      }
      if (read.record.state === HR_ESCALATION_WAKE_STATES.DISPATCHED) {
        return {
          ok: true,
          alreadyDispatched: true,
          record: read.record,
        }
      }
      let now
      try {
        now = atMs === undefined ? this._now() : atMs
        if (!isNonNegativeInt(now)) throw new Error('invalid time')
      } catch { return fail('storage_error', { status: 503 }) }
      const record = {
        ...read.record,
        state: HR_ESCALATION_WAKE_STATES.DISPATCHED,
        dispatchedAtMs: Math.max(now, read.record.acceptedAtMs),
        dispatchRef: ref,
        updatedAtMs: Math.max(now, read.record.acceptedAtMs),
        lastErrorCode: null,
      }
      const replaced = replaceAtomic(this.dir, path, serializeRecord(record))
      if (!replaced.ok) return fail(replaced.corrupt ? 'storage_unverifiable' : 'storage_error', { status: 503 })
      return { ok: true, record }
    })
  }

  _loadAllRecords() {
    let names
    try {
      names = readdirSync(this.dir)
    } catch {
      return fail('storage_error', { status: 503 })
    }
    const records = []
    const corrupt = []
    for (const name of names.filter((entry) => entry.startsWith(RECORD_FILE_PREFIX) && entry.endsWith(RECORD_FILE_SUFFIX)).sort()) {
      const path = join(this.dir, name)
      const read = readRecordFile(path)
      if (!read.ok) {
        if (read.corrupt === true || read.code === 'storage_unverifiable') {
          corrupt.push({ file: name, code: 'record_unverifiable' })
          continue
        }
        return fail('storage_error', { status: 503 })
      }
      if (recordPathFor(this.dir, read.record.requestId) !== path) {
        corrupt.push({ file: name, code: 'record_unverifiable' })
        continue
      }
      records.push(read.record)
    }
    records.sort((left, right) => left.acceptedAtMs - right.acceptedAtMs || left.requestId.localeCompare(right.requestId))
    return { ok: true, records, corrupt }
  }

  /**
   * Read-only startup recovery scan. `acceptedUndispatched` are durable
   * acceptances that have not yet been handed to the single processor;
   * `corrupt` entries are retained for review and never auto-deleted.
   */
  async scanRecovery() {
    const loaded = this._loadAllRecords()
    if (!loaded.ok) return loaded
    const acceptedUndispatched = []
    const dispatched = []
    for (const record of loaded.records) {
      if (record.state === HR_ESCALATION_WAKE_STATES.ACCEPTED) acceptedUndispatched.push(clone(record))
      else dispatched.push(clone(record))
    }
    return {
      ok: true,
      records: clone(loaded.records),
      acceptedUndispatched,
      dispatched,
      corrupt: loaded.corrupt,
    }
  }

  async listUndispatched() {
    const scanned = await this.scanRecovery()
    if (!scanned.ok) return scanned
    return { ok: true, records: scanned.acceptedUndispatched, corrupt: scanned.corrupt }
  }

  /**
   * Single active processor across concurrency and restart. A dead prior
   * owner's lock is mechanically reaped; a live or unverifiable owner blocks.
   */
  async acquireProcessor({ timeoutMs = this.processorLockTimeoutMs } = {}) {
    const acquired = await acquireFileLock(this.dir, this._processorLockPath, {
      timeoutMs,
      clock: this.clock,
    })
    if (!acquired.ok) {
      if (acquired.code === 'lock_busy') return fail('processor_busy', { status: 409, busy: true })
      if (acquired.code === 'lock_unverifiable') return fail('storage_unverifiable', { status: 503, corrupt: true })
      return fail('storage_error', { status: 503 })
    }
    const store = this
    return {
      ok: true,
      token: acquired.token,
      release: () => releaseFileLock(store.dir, store._processorLockPath, acquired.token),
    }
  }

  async withProcessor(fn, options = {}) {
    if (typeof fn !== 'function') return fail('invalid_arguments', { status: 400 })
    const lease = await this.acquireProcessor(options)
    if (!lease.ok) return lease
    try {
      const value = await fn(lease)
      return { ok: true, value }
    } finally {
      await lease.release()
    }
  }

  /**
   * Startup recovery continuation: under the single processor lock, scan
   * accepted-undispatched records and hand each one to `deliver` exactly once
   * in acceptance order, marking it DISPATCHED only after delivery returns
   * successfully. A failed delivery stays ACCEPTED for the next recovery run.
   */
  async recoverUndispatched({ deliver, lockTimeoutMs } = {}) {
    if (typeof deliver !== 'function') return fail('invalid_arguments', { status: 400 })
    if (deliver !== undefined && typeof deliver !== 'function') return fail('invalid_arguments', { status: 400 })
    const lease = await this.acquireProcessor({
      timeoutMs: lockTimeoutMs === undefined ? this.processorLockTimeoutMs : lockTimeoutMs,
    })
    if (!lease.ok) return lease
    try {
      const scanned = await this.scanRecovery()
      if (!scanned.ok) return scanned
      let dispatched = 0
      let failed = 0
      const results = []
      for (const record of scanned.acceptedUndispatched) {
        let value
        try {
          value = await deliver(clone(record.payload), clone(record))
        } catch (error) {
          failed += 1
          const code = typeof error?.code === 'string' && SAFE_CODE_RE.test(error.code)
            ? error.code
            : 'dispatch_failed'
          await this.recordFailure(record.requestId, { code })
          results.push({ requestId: record.requestId, ok: false, code })
          this.log?.warn?.(`[hr-escalation] recovery dispatch failed requestId=${record.requestId} code=${code}`)
          continue
        }
        if (value === false || value?.ok === false) {
          failed += 1
          const code = typeof value?.code === 'string' && SAFE_CODE_RE.test(value.code)
            ? value.code
            : 'dispatch_failed'
          await this.recordFailure(record.requestId, { code })
          results.push({ requestId: record.requestId, ok: false, code })
          this.log?.warn?.(`[hr-escalation] recovery dispatch rejected requestId=${record.requestId} code=${code}`)
          continue
        }
        const ref = typeof value?.ref === 'string' && SAFE_REF_RE.test(value.ref)
          ? value.ref
          : (typeof value?.dispatchRef === 'string' && SAFE_REF_RE.test(value.dispatchRef) ? value.dispatchRef : null)
        const marked = await this.markDispatched(record.requestId, { ref })
        if (!marked.ok) {
          failed += 1
          results.push({ requestId: record.requestId, ok: false, code: marked.code })
          continue
        }
        dispatched += 1
        results.push({ requestId: record.requestId, ok: true })
      }
      return {
        ok: true,
        dispatched,
        failed,
        skippedCorrupt: scanned.corrupt.length,
        results,
      }
    } finally {
      await lease.release()
    }
  }
}

export function createHrEscalationWakeStore(options = {}) {
  return new HrEscalationWakeStore(options)
}

/**
 * Durable acceptance seam bound to an install-private directory. The seam
 * matches the product-api handler contract (`hrEscalationWake(payload,
 * context)`) and exposes read-only recovery/intent helpers for the runtime.
 */
export function createHrEscalationWakeAccess({
  dir,
  trustedSvc = null,
  clock,
  log,
  processorLockTimeoutMs,
} = {}) {
  if (typeof dir !== 'string' || dir === '') {
    throw Object.assign(new TypeError('hr-escalation access: install-private dir is required'), { code: 'store_not_private' })
  }
  const store = new HrEscalationWakeStore({
    dir,
    ...(clock === undefined ? {} : { clock }),
    ...(log === undefined ? {} : { log }),
    ...(processorLockTimeoutMs === undefined ? {} : { processorLockTimeoutMs }),
  })
  const access = {
    store,
    config: trustedSvc ?? null,
    trustedSvc: trustedSvc ?? null,
    accept: (input) => store.accept(input?.payload ?? input, input?.payload === undefined ? undefined : input),
    hrEscalationWake: (payload, context) => store.hrEscalationWake(payload, context),
    readRecord: (requestId) => store.readRecord(requestId),
    scanRecovery: () => store.scanRecovery(),
    listUndispatched: () => store.listUndispatched(),
    markDispatched: (requestId, opts) => store.markDispatched(requestId, opts),
    recordFailure: (requestId, spec) => store.recordFailure(requestId, spec),
    acquireProcessor: (opts) => store.acquireProcessor(opts),
    withProcessor: (fn, opts) => store.withProcessor(fn, opts),
    recoverUndispatched: (opts) => store.recoverUndispatched(opts),
  }
  return access
}

/** Named startup recovery helper (thin wrapper over the store method). */
export async function recoverHrEscalationWakes({ store, deliver, lockTimeoutMs, log } = {}) {
  if (store === undefined || store === null || typeof store.recoverUndispatched !== 'function') {
    return fail('invalid_arguments', { status: 400 })
  }
  if (log !== undefined && store.log === undefined) store.log = log
  return store.recoverUndispatched({ deliver, lockTimeoutMs })
}

export const runHrEscalationStartupRecovery = recoverHrEscalationWakes
