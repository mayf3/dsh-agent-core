/**
 * AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1 CTR-OF-005 — host authority
 * verification and the versioned, atomic, install-private acceptance store
 * for the restricted Owner follow-up channel.
 *
 * Authority facts come ONLY from:
 *   1. the existing exact Principal -> Agent resolution seam (the poller is
 *      the resolver caller, never the target or a delegate); and
 *   2. an installer pre-registered Owner channel binding matching the current
 *      Principal, Agent, enabled state and granted Broker capabilities.
 * Envelope fields, message text, model output, ordinary visibility and the
 * mere existence of credentials never produce delegation. This module never
 * mints credentials, opens sessions, or reuses another principal's grants.
 *
 * Persistence is an install-private directory (0700, owner-owned, no
 * symlinks). Every record is an immutable-once-accepted, versioned JSON file
 * published atomically (temp write + fsync + exclusive link + directory fsync)
 * before ACK. It stores only the closed packet, target/service identity,
 * state/step, exact key/digest and redacted opaque result references — never
 * credentials, private bodies or raw model output. There is deliberately no
 * delete/cleanup/clear operation: duplicate facts are retained, corrupt or
 * empty files are rejected and preserved for review, and records are not a
 * business authority.
 */

import {
  closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, renameSync, unlinkSync, writeSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'

import {
  canonicalUuid,
  isCanonicalUuid,
  ownerFollowupRequestDigest,
  ownerFollowupRequestId,
  validateOwnerFollowupPacket,
} from './owner-assistance-followup-contract.js'

export const OWNER_FOLLOWUP_RECORD_VERSION = 1
export const OWNER_FOLLOWUP_RECORD_KIND = 'owner-followup-delivery'
export const OWNER_FOLLOWUP_STATES = Object.freeze({
  ACCEPTED: 'ACCEPTED',
  WRITE_INTENT: 'WRITE_INTENT',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
})
export const OWNER_FOLLOWUP_STEPS = Object.freeze({
  REGISTERED: 'REGISTERED',
  WRITE_INTENT: 'WRITE_INTENT',
  WRITE_COMMITTED: 'WRITE_COMMITTED',
  WRITE_FAILED: 'WRITE_FAILED',
  WRITE_UNKNOWN: 'WRITE_UNKNOWN',
  WRITE_RECONCILED: 'WRITE_RECONCILED',
})
export const OWNER_FOLLOWUP_REQUIRED_CAPABILITIES = Object.freeze(['workflow.read', 'workflow.execute'])

const STATE_SET = new Set(Object.values(OWNER_FOLLOWUP_STATES))
const STEP_SET = new Set(Object.values(OWNER_FOLLOWUP_STEPS))
const RECORD_FILE_PREFIX = 'record-'
const RECORD_FILE_SUFFIX = '.json'
const MAX_RECORD_BYTES = 65_536
const MAX_FAILURES = 32
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/
const SAFE_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/
const AGENT_ID_RE = /^agt_[A-Za-z0-9_-]+$/
const PACKET_KEYS = Object.freeze([
  'phase', 'workflowInstanceId', 'nodeVisitId', 'assistanceCaseId',
  'ownerPrincipalId', 'round', 'reason',
])
const TARGET_KEYS = new Set(['ownerPrincipalId', 'agentId', 'principalType', 'bindingId'])
const SERVICE_KEYS = new Set(['principalId', 'principalType', 'clientId'])
const RECORD_KEYS = new Set([
  'version', 'kind', 'requestId', 'requestDigest', 'packet', 'target', 'service',
  'state', 'step', 'acceptedAtMs', 'updatedAtMs', 'writeIntent', 'resultRef', 'failures',
])
const INTENT_KEYS = new Set(['operation', 'key', 'ref', 'recordedAtMs'])
const RESULT_KEYS = new Set(['outcome', 'code', 'ref', 'recordedAtMs'])
const FAILURE_KEYS = new Set(['code', 'step', 'ref', 'atMs'])
const CHANNEL_KEYS = new Set([
  'ownerPrincipalId', 'agentId', 'enabled', 'capabilities',
  'bindingId', 'channelId', 'principalType',
])
const FORBIDDEN_KEYS = new Set([
  'token', 'accessToken', 'refreshToken', 'credential', 'credentials', 'password',
  'secret', 'authorization', 'cookie', 'apiKey', 'body', 'message', 'prompt',
  'output', 'content', 'text', 'payload',
])
const RESULT_OUTCOMES = new Set(['COMMITTED', 'FAILED', 'UNKNOWN'])
const LOCK_KEYS = new Set(['version', 'pid', 'token', 'acquiredAtMs'])

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(code, extra = {}) {
  return { ok: false, code, ...extra }
}

function safeObjectClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function hasForbiddenKey(object) {
  return Object.keys(object).some((key) => FORBIDDEN_KEYS.has(key))
}

function closedObject(value, allowedKeys) {
  if (!plainObject(value)) return false
  const keys = Object.keys(value)
  return !hasForbiddenKey(value)
    && keys.every((key) => allowedKeys.has(key))
}

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0
}

function normalizeRef(value, label = 'ref') {
  if (typeof value === 'string') {
    if (!SAFE_TOKEN_RE.test(value)) {
      return { ok: false, code: 'invalid_arguments', detail: `${label} must be a bounded opaque reference` }
    }
    return { ok: true, value }
  }
  if (!closedObject(value, new Set(['kind', 'ref', 'digest']))) {
    return { ok: false, code: 'invalid_arguments', detail: `${label} must be a bounded opaque reference object` }
  }
  if (typeof value.ref !== 'string' || !SAFE_TOKEN_RE.test(value.ref)) {
    return { ok: false, code: 'invalid_arguments', detail: `${label}.ref must be a bounded opaque reference` }
  }
  if (value.kind !== undefined && (typeof value.kind !== 'string' || !SAFE_TOKEN_RE.test(value.kind))) {
    return { ok: false, code: 'invalid_arguments', detail: `${label}.kind must be a bounded opaque token` }
  }
  if (value.digest !== undefined && (typeof value.digest !== 'string' || !SHA256_RE.test(value.digest))) {
    return { ok: false, code: 'invalid_arguments', detail: `${label}.digest must be a lowercase SHA-256 digest` }
  }
  return {
    ok: true,
    value: Object.freeze({
      ...(value.kind === undefined ? {} : { kind: value.kind }),
      ref: value.ref,
      ...(value.digest === undefined ? {} : { digest: value.digest }),
    }),
  }
}

function normalizeTarget(target, ownerPrincipalId) {
  if (!closedObject(target, TARGET_KEYS)) return fail('invalid_arguments', { detail: 'target must be a closed owner-channel identity' })
  const owner = canonicalUuid(target.ownerPrincipalId)
  if (owner === undefined || owner !== ownerPrincipalId) {
    return fail('invalid_arguments', { detail: 'target ownerPrincipalId must match the packet owner' })
  }
  if (typeof target.agentId !== 'string' || !AGENT_ID_RE.test(target.agentId)) {
    return fail('invalid_arguments', { detail: 'target agentId must be an Agent id' })
  }
  if (target.principalType !== undefined && target.principalType !== 'agent') {
    return fail('invalid_arguments', { detail: 'target principalType must be agent' })
  }
  const bindingId = target.bindingId
  if (bindingId !== undefined && (typeof bindingId !== 'string' || !SAFE_TOKEN_RE.test(bindingId))) {
    return fail('invalid_arguments', { detail: 'target bindingId must be a bounded opaque token' })
  }
  return {
    ok: true,
    target: Object.freeze({
      ownerPrincipalId: owner,
      agentId: target.agentId,
      principalType: 'agent',
      ...(bindingId === undefined ? {} : { bindingId }),
    }),
  }
}

function normalizeService(service) {
  if (!closedObject(service, SERVICE_KEYS)) return fail('invalid_arguments', { detail: 'service must be a closed service identity' })
  const principalId = canonicalUuid(service.principalId)
  if (principalId === undefined) return fail('invalid_arguments', { detail: 'service.principalId must be a canonical UUID' })
  if (typeof service.principalType !== 'string' || !SAFE_TOKEN_RE.test(service.principalType)) {
    return fail('invalid_arguments', { detail: 'service.principalType must be a bounded token' })
  }
  if (typeof service.clientId !== 'string' || !SAFE_TOKEN_RE.test(service.clientId)) {
    return fail('invalid_arguments', { detail: 'service.clientId must be a bounded token' })
  }
  return {
    ok: true,
    service: Object.freeze({
      principalId,
      principalType: service.principalType,
      clientId: service.clientId,
    }),
  }
}

function normalizeIntentSpec(spec) {
  if (!closedObject(spec, new Set(['operation', 'key', 'ref']))) {
    return fail('invalid_arguments', { detail: 'write intent must contain only operation/key/ref' })
  }
  if (typeof spec.operation !== 'string' || !SAFE_TOKEN_RE.test(spec.operation)) {
    return fail('invalid_arguments', { detail: 'write intent operation must be a bounded token' })
  }
  if (spec.key !== undefined && (typeof spec.key !== 'string' || !SAFE_TOKEN_RE.test(spec.key))) {
    return fail('invalid_arguments', { detail: 'write intent key must be a bounded token' })
  }
  let ref
  if (spec.ref !== undefined) {
    const normalized = normalizeRef(spec.ref, 'write intent ref')
    if (!normalized.ok) return normalized
    ref = normalized.value
  }
  return {
    ok: true,
    intent: Object.freeze({
      operation: spec.operation,
      ...(spec.key === undefined ? {} : { key: spec.key }),
      ...(ref === undefined ? {} : { ref }),
    }),
  }
}

function normalizeResultSpec(spec) {
  if (!closedObject(spec, new Set(['outcome', 'code', 'ref']))) {
    return fail('invalid_arguments', { detail: 'write result must contain only outcome/code/ref' })
  }
  if (!RESULT_OUTCOMES.has(spec.outcome)) {
    return fail('invalid_arguments', { detail: 'write result outcome must be COMMITTED, FAILED or UNKNOWN' })
  }
  if (spec.code !== undefined && (typeof spec.code !== 'string' || !SAFE_CODE_RE.test(spec.code))) {
    return fail('invalid_arguments', { detail: 'write result code must be a bounded error code' })
  }
  let ref
  if (spec.ref !== undefined) {
    const normalized = normalizeRef(spec.ref, 'write result ref')
    if (!normalized.ok) return normalized
    ref = normalized.value
  }
  if (spec.outcome === 'COMMITTED' && ref === undefined) {
    return fail('invalid_arguments', { detail: 'COMMITTED requires a verifiable redacted result reference' })
  }
  if (spec.code === undefined && ref === undefined) {
    return fail('invalid_arguments', { detail: 'write result requires a code or redacted reference' })
  }
  return {
    ok: true,
    result: Object.freeze({
      outcome: spec.outcome,
      ...(spec.code === undefined ? {} : { code: spec.code }),
      ...(ref === undefined ? {} : { ref }),
    }),
  }
}

function normalizeFailureSpec(spec) {
  if (!closedObject(spec, new Set(['code', 'step', 'ref']))) {
    return fail('invalid_arguments', { detail: 'failure must contain only code/step/ref' })
  }
  if (typeof spec.code !== 'string' || !SAFE_CODE_RE.test(spec.code)) {
    return fail('invalid_arguments', { detail: 'failure code must be a bounded code' })
  }
  if (spec.step !== undefined && (typeof spec.step !== 'string' || !SAFE_TOKEN_RE.test(spec.step))) {
    return fail('invalid_arguments', { detail: 'failure step must be a bounded token' })
  }
  let ref
  if (spec.ref !== undefined) {
    const normalized = normalizeRef(spec.ref, 'failure ref')
    if (!normalized.ok) return normalized
    ref = normalized.value
  }
  return {
    ok: true,
    failure: Object.freeze({
      code: spec.code,
      ...(spec.step === undefined ? {} : { step: spec.step }),
      ...(ref === undefined ? {} : { ref }),
    }),
  }
}

function validatePacketObject(packet) {
  if (!plainObject(packet)) return false
  const keys = Object.keys(packet)
  if (keys.length !== PACKET_KEYS.length || !PACKET_KEYS.every((key) => Object.hasOwn(packet, key))) return false
  if (packet.phase !== 'OWNER_FOLLOWUP') return false
  for (const field of ['workflowInstanceId', 'nodeVisitId', 'assistanceCaseId', 'ownerPrincipalId']) {
    if (!isCanonicalUuid(packet[field])) return false
  }
  if (!Number.isInteger(packet.round) || packet.round < 1 || packet.round > 3) return false
  if (!['RECHECK', 'OWNER_CHANGED', 'DEADLINE'].includes(packet.reason)) return false
  return true
}

function samePacket(left, right) {
  return validatePacketObject(left) && validatePacketObject(right)
    && PACKET_KEYS.every((key) => left[key] === right[key])
}

function validateIntentRecord(intent) {
  if (intent === null) return true
  if (!closedObject(intent, INTENT_KEYS)) return false
  if (typeof intent.operation !== 'string' || !SAFE_TOKEN_RE.test(intent.operation)) return false
  if (intent.key !== undefined && (typeof intent.key !== 'string' || !SAFE_TOKEN_RE.test(intent.key))) return false
  if (intent.ref !== undefined && !normalizeRef(intent.ref).ok) return false
  return isNonNegativeInt(intent.recordedAtMs)
}

function validateResultRecord(result) {
  if (result === null) return true
  if (!closedObject(result, RESULT_KEYS)) return false
  if (!RESULT_OUTCOMES.has(result.outcome)) return false
  if (result.code !== undefined && (typeof result.code !== 'string' || !SAFE_CODE_RE.test(result.code))) return false
  if (result.ref !== undefined && !normalizeRef(result.ref).ok) return false
  if (result.outcome === 'COMMITTED' && result.ref === undefined) return false
  if (result.code === undefined && result.ref === undefined) return false
  return isNonNegativeInt(result.recordedAtMs)
}

function validateFailureRecord(failure) {
  if (!closedObject(failure, FAILURE_KEYS)) return false
  if (typeof failure.code !== 'string' || !SAFE_CODE_RE.test(failure.code)) return false
  if (failure.step !== undefined && (typeof failure.step !== 'string' || !SAFE_TOKEN_RE.test(failure.step))) return false
  if (failure.ref !== undefined && !normalizeRef(failure.ref).ok) return false
  return isNonNegativeInt(failure.atMs)
}

/** Strict schema check for an on-disk v1 record; any drift is unverifiable. */
function validateRecordObject(record) {
  if (!closedObject(record, RECORD_KEYS)) return false
  if (record.version !== OWNER_FOLLOWUP_RECORD_VERSION || record.kind !== OWNER_FOLLOWUP_RECORD_KIND) return false
  if (!validatePacketObject(record.packet)) return false
  const expectedKey = ownerFollowupRequestId(record.packet)
  if (record.requestId !== expectedKey) return false
  if (typeof record.requestDigest !== 'string' || !SHA256_RE.test(record.requestDigest)) return false
  if (record.requestDigest !== ownerFollowupRequestDigest(record.packet)) return false
  const target = normalizeTarget(record.target, record.packet.ownerPrincipalId)
  if (!target.ok) return false
  const service = normalizeService(record.service)
  if (!service.ok) return false
  if (!STATE_SET.has(record.state) || !STEP_SET.has(record.step)) return false
  if (!isNonNegativeInt(record.acceptedAtMs) || !isNonNegativeInt(record.updatedAtMs)) return false
  if (record.updatedAtMs < record.acceptedAtMs) return false
  if (!validateIntentRecord(record.writeIntent)) return false
  if (!validateResultRecord(record.resultRef)) return false
  if (!Array.isArray(record.failures) || record.failures.length > MAX_FAILURES) return false
  if (!record.failures.every(validateFailureRecord)) return false
  const hasIntent = record.writeIntent !== null
  const hasResult = record.resultRef !== null
  const stateConsistent = record.state === OWNER_FOLLOWUP_STATES.ACCEPTED
    ? record.step === OWNER_FOLLOWUP_STEPS.REGISTERED && !hasIntent && !hasResult
    : record.state === OWNER_FOLLOWUP_STATES.WRITE_INTENT
      ? record.step === OWNER_FOLLOWUP_STEPS.WRITE_INTENT && hasIntent && !hasResult
      : record.state === OWNER_FOLLOWUP_STATES.UNKNOWN
        ? record.step === OWNER_FOLLOWUP_STEPS.WRITE_UNKNOWN && hasIntent && hasResult
          && record.resultRef.outcome === 'UNKNOWN'
        : record.state === OWNER_FOLLOWUP_STATES.COMPLETED
          ? (record.step === OWNER_FOLLOWUP_STEPS.WRITE_COMMITTED
            || record.step === OWNER_FOLLOWUP_STEPS.WRITE_RECONCILED)
            && hasIntent && hasResult && record.resultRef.outcome === 'COMMITTED'
          : record.state === OWNER_FOLLOWUP_STATES.FAILED
            ? record.step === OWNER_FOLLOWUP_STEPS.WRITE_FAILED && hasIntent && hasResult
              && record.resultRef.outcome === 'FAILED'
            : false
  return stateConsistent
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

/**
 * Exclusive owner-carrying lock artifact. Publishing is atomic (staged file
 * with fsync + link) so a crash never leaves an identity-less lock. A stale
 * owner is reaped only when PID liveness mechanically proves it dead.
 */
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
      // Reap only the exact observed dead-owner artifact.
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

export class OwnerFollowupAcceptanceStore {
  constructor({ dir, clock = () => Date.now(), log = {}, processorLockTimeoutMs = 0 } = {}) {
    const ensured = ensurePrivateDirectory(dir)
    if (!ensured.ok) throw Object.assign(new Error(`owner-followup store: ${ensured.detail ?? ensured.code}`), { code: ensured.code })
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
    if (!isNonNegativeInt(now)) throw Object.assign(new Error('owner-followup store: clock returned an invalid time'), { code: 'storage_error' })
    return now
  }

  _mutate(fn) {
    const run = this._queue.then(async () => {
      const lock = await acquireFileLock(this.dir, this._lockPath, {
        timeoutMs: 5_000,
        clock: this.clock,
      })
      if (!lock.ok) return fail(lock.code === 'storage_unverifiable' ? 'storage_unverifiable' : 'storage_error')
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

  /** Read one record without modifying or deleting it. */
  async readRecord(requestId) {
    if (typeof requestId !== 'string' || requestId === '') return fail('invalid_arguments')
    const read = readRecordFile(recordPathFor(this.dir, requestId))
    if (!read.ok) return read
    return { ok: true, record: read.record }
  }

  _matchExisting(existing, candidate) {
    if (!existing.ok) {
      if (existing.corrupt === true || existing.code === 'storage_unverifiable') {
        return fail('storage_unverifiable', { detail: 'existing record is unverifiable and retained for review' })
      }
      return fail(existing.code === 'storage_error' ? 'storage_error' : 'storage_error')
    }
    const current = existing.record
    if (current.requestId !== candidate.requestId
      || current.requestDigest !== candidate.requestDigest
      || !samePacket(current.packet, candidate.packet)
      || current.target.ownerPrincipalId !== candidate.target.ownerPrincipalId
      || current.target.agentId !== candidate.target.agentId
      || current.target.principalType !== candidate.target.principalType
      || current.target.bindingId !== candidate.target.bindingId
      || current.service.principalId !== candidate.service.principalId
      || current.service.principalType !== candidate.service.principalType
      || current.service.clientId !== candidate.service.clientId) {
      return fail('owner_followup_conflict', { conflict: true })
    }
    return { ok: true, accepted: true, reused: true, requestId: current.requestId, requestDigest: current.requestDigest }
  }

  /**
   * Atomic exclusive registration. ACK only after the full versioned record is
   * fsynced and its directory entry is fsynced. Same key + identity + body
   * reuses the durable acceptance; any drift conflicts; empty/corrupt records
   * are rejected and preserved.
   */
  async accept({ packet, requestId, requestDigest, target, service } = {}) {
    const validated = validateOwnerFollowupPacket(packet)
    if (!validated.ok) return fail('invalid_arguments', { detail: validated.detail })
    const canonical = validated.packet
    const expectedId = ownerFollowupRequestId(canonical)
    const expectedDigest = ownerFollowupRequestDigest(canonical)
    if (requestId !== expectedId || requestDigest !== expectedDigest) {
      return fail('invalid_arguments', { detail: 'request key/digest do not match the packet' })
    }
    const normalizedTarget = normalizeTarget(target, canonical.ownerPrincipalId)
    if (!normalizedTarget.ok) return normalizedTarget
    const normalizedService = normalizeService(service)
    if (!normalizedService.ok) return normalizedService

    return this._mutate(async () => {
      const path = recordPathFor(this.dir, expectedId)
      const existing = readRecordFile(path)
      if (existing.ok || existing.exists === true || existing.corrupt === true) {
        return this._matchExisting(existing, {
          requestId: expectedId,
          requestDigest: expectedDigest,
          packet: canonical,
          target: normalizedTarget.target,
          service: normalizedService.service,
        })
      }
      if (existing.code !== 'not_found') return fail('storage_error')
      let now
      try { now = this._now() } catch { return fail('storage_error') }
      const record = {
        version: OWNER_FOLLOWUP_RECORD_VERSION,
        kind: OWNER_FOLLOWUP_RECORD_KIND,
        requestId: expectedId,
        requestDigest: expectedDigest,
        packet: safeObjectClone(canonical),
        target: safeObjectClone(normalizedTarget.target),
        service: safeObjectClone(normalizedService.service),
        state: OWNER_FOLLOWUP_STATES.ACCEPTED,
        step: OWNER_FOLLOWUP_STEPS.REGISTERED,
        acceptedAtMs: now,
        updatedAtMs: now,
        writeIntent: null,
        resultRef: null,
        failures: [],
      }
      const published = publishExclusive(this.dir, path, serializeRecord(record))
      if (published.ok) {
        return { ok: true, accepted: true, requestId: expectedId, requestDigest: expectedDigest }
      }
      if (published.exists === true) {
        // External contender published first; re-read and apply the exact match rule.
        const after = readRecordFile(path)
        return this._matchExisting(after, record)
      }
      return fail('storage_error')
    })
  }

  /** Retain a verifiable failure against an already accepted record without erasing acceptance. */
  async recordFailure(requestId, spec) {
    if (typeof requestId !== 'string' || requestId === '') return fail('invalid_arguments')
    const normalized = normalizeFailureSpec(spec)
    if (!normalized.ok) return normalized
    return this._mutate(async () => {
      const path = recordPathFor(this.dir, requestId)
      const read = readRecordFile(path)
      if (!read.ok) {
        if (read.corrupt === true || read.code === 'storage_unverifiable') return fail('storage_unverifiable')
        return fail(read.code === 'not_found' ? 'not_found' : 'storage_error')
      }
      let now
      try { now = this._now() } catch { return fail('storage_error') }
      const record = { ...read.record }
      const failures = [...record.failures, { ...normalized.failure, atMs: now }]
      record.failures = failures.slice(-MAX_FAILURES)
      // Later denials must not evict the durable stop for a returned
      // deadline check. Keep the bound and the newest audit entries.
      if (record.packet.reason === 'DEADLINE' && record.writeIntent === null
        && failures.length > MAX_FAILURES && failures[0].step === 'OWNER_RETURN'
        && !record.failures.some(f => f.step === 'OWNER_RETURN')) record.failures[0] = failures[0]
      record.updatedAtMs = now
      const replaced = replaceAtomic(this.dir, path, serializeRecord(record))
      if (!replaced.ok) return fail(replaced.corrupt ? 'storage_unverifiable' : 'storage_error')
      return { ok: true, record }
    })
  }

  _unresolved(record) {
    return record.state === OWNER_FOLLOWUP_STATES.WRITE_INTENT
      || record.state === OWNER_FOLLOWUP_STATES.UNKNOWN
  }

  _loadAllRecords() {
    let names
    try {
      names = readdirSync(this.dir)
    } catch {
      return fail('storage_error')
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
        return fail('storage_error')
      }
      if (recordPathFor(this.dir, read.record.requestId) !== path) {
        corrupt.push({ file: name, code: 'record_unverifiable' })
        continue
      }
      records.push(read.record)
    }
    return { ok: true, records, corrupt }
  }

  /** Durable write-intent record BEFORE any external write; rejects cross-round overwrite. */
  async recordWriteIntent(requestId, spec) {
    if (typeof requestId !== 'string' || requestId === '') return fail('invalid_arguments')
    const normalized = normalizeIntentSpec(spec)
    if (!normalized.ok) return normalized
    return this._mutate(async () => {
      const loaded = this._loadAllRecords()
      if (!loaded.ok) return loaded
      if (loaded.corrupt.length > 0) {
        return fail('storage_unverifiable', { detail: 'a retained record is unverifiable; writes are blocked for review' })
      }
      const target = loaded.records.find((record) => record.requestId === requestId)
      if (target === undefined) {
        const path = recordPathFor(this.dir, requestId)
        const read = readRecordFile(path)
        return fail(read.corrupt ? 'storage_unverifiable' : read.code === 'not_found' ? 'not_found' : 'storage_error')
      }
      if (this._unresolved(target)) {
        return fail('write_intent_pending', { conflict: true, detail: 'an unresolved write intent already exists for this record' })
      }
      if (target.state === OWNER_FOLLOWUP_STATES.COMPLETED || target.state === OWNER_FOLLOWUP_STATES.FAILED) {
        return fail('record_terminal', { conflict: true, detail: 'record already carries a terminal write result' })
      }
      if (target.state !== OWNER_FOLLOWUP_STATES.ACCEPTED || target.step !== OWNER_FOLLOWUP_STEPS.REGISTERED) {
        return fail('record_state_invalid', { conflict: true })
      }
      const sameCasePending = loaded.records.find((record) => record.requestId !== requestId
        && record.packet.assistanceCaseId === target.packet.assistanceCaseId
        && this._unresolved(record))
      if (sameCasePending !== undefined) {
        return fail('case_pending_intent', {
          conflict: true,
          detail: 'the same assistance case has an unresolved write intent from another round',
        })
      }
      let now
      try { now = this._now() } catch { return fail('storage_error') }
      const record = {
        ...target,
        state: OWNER_FOLLOWUP_STATES.WRITE_INTENT,
        step: OWNER_FOLLOWUP_STEPS.WRITE_INTENT,
        writeIntent: { ...normalized.intent, recordedAtMs: now },
        updatedAtMs: now,
      }
      const replaced = replaceAtomic(this.dir, recordPathFor(this.dir, requestId), serializeRecord(record))
      if (!replaced.ok) return fail(replaced.corrupt ? 'storage_unverifiable' : 'storage_error')
      return { ok: true, record }
    })
  }

  /** Mark a write result only after its committed/failed/unknown fact is verifiable. */
  async recordResult(requestId, spec) {
    if (typeof requestId !== 'string' || requestId === '') return fail('invalid_arguments')
    const normalized = normalizeResultSpec(spec)
    if (!normalized.ok) return normalized
    return this._mutate(async () => {
      const path = recordPathFor(this.dir, requestId)
      const read = readRecordFile(path)
      if (!read.ok) {
        if (read.corrupt === true || read.code === 'storage_unverifiable') return fail('storage_unverifiable')
        return fail(read.code === 'not_found' ? 'not_found' : 'storage_error')
      }
      if (read.record.state !== OWNER_FOLLOWUP_STATES.WRITE_INTENT || read.record.writeIntent === null) {
        if (read.record.state === OWNER_FOLLOWUP_STATES.UNKNOWN || read.record.state === OWNER_FOLLOWUP_STATES.COMPLETED
          || read.record.state === OWNER_FOLLOWUP_STATES.FAILED) {
          return fail('record_result_frozen', { conflict: true, detail: 'write result is already recorded or awaiting reconciliation' })
        }
        return fail('record_state_invalid', { conflict: true, detail: 'no durable write intent precedes this result' })
      }
      let now
      try { now = this._now() } catch { return fail('storage_error') }
      const state = normalized.result.outcome === 'COMMITTED'
        ? OWNER_FOLLOWUP_STATES.COMPLETED
        : normalized.result.outcome === 'FAILED'
          ? OWNER_FOLLOWUP_STATES.FAILED
          : OWNER_FOLLOWUP_STATES.UNKNOWN
      const step = normalized.result.outcome === 'COMMITTED'
        ? OWNER_FOLLOWUP_STEPS.WRITE_COMMITTED
        : normalized.result.outcome === 'FAILED'
          ? OWNER_FOLLOWUP_STEPS.WRITE_FAILED
          : OWNER_FOLLOWUP_STEPS.WRITE_UNKNOWN
      const record = {
        ...read.record,
        state,
        step,
        resultRef: { ...normalized.result, recordedAtMs: now },
        updatedAtMs: now,
      }
      const replaced = replaceAtomic(this.dir, path, serializeRecord(record))
      if (!replaced.ok) return fail(replaced.corrupt ? 'storage_unverifiable' : 'storage_error')
      return { ok: true, record }
    })
  }

  /**
   * Resolve a pending/unknown write ONLY from verified CTR-OF-002 readback
   * evidence; never permits another write-intent or new external effect.
   */
  async recordReconciliation(requestId, spec) {
    if (typeof requestId !== 'string' || requestId === '') return fail('invalid_arguments')
    const normalized = normalizeResultSpec(spec)
    if (!normalized.ok) return normalized
    if (normalized.result.outcome === 'FAILED') {
      return fail('invalid_arguments', { detail: 'reconciliation outcome must be COMMITTED or UNKNOWN' })
    }
    return this._mutate(async () => {
      const path = recordPathFor(this.dir, requestId)
      const read = readRecordFile(path)
      if (!read.ok) {
        if (read.corrupt === true || read.code === 'storage_unverifiable') return fail('storage_unverifiable')
        return fail(read.code === 'not_found' ? 'not_found' : 'storage_error')
      }
      const currentState = read.record.state
      if (currentState !== OWNER_FOLLOWUP_STATES.UNKNOWN
        && !(currentState === OWNER_FOLLOWUP_STATES.WRITE_INTENT && read.record.writeIntent !== null)) {
        return fail('record_not_reconcilable', { conflict: true })
      }
      let now
      try { now = this._now() } catch { return fail('storage_error') }
      const committed = normalized.result.outcome === 'COMMITTED'
      const record = {
        ...read.record,
        state: committed ? OWNER_FOLLOWUP_STATES.COMPLETED : OWNER_FOLLOWUP_STATES.UNKNOWN,
        step: committed ? OWNER_FOLLOWUP_STEPS.WRITE_RECONCILED : OWNER_FOLLOWUP_STEPS.WRITE_UNKNOWN,
        resultRef: { ...normalized.result, recordedAtMs: now },
        updatedAtMs: now,
      }
      const replaced = replaceAtomic(this.dir, path, serializeRecord(record))
      if (!replaced.ok) return fail(replaced.corrupt ? 'storage_unverifiable' : 'storage_error')
      return { ok: true, record }
    })
  }

  /**
   * Read-only startup scan:
   *  - acceptedUnwritten: accepted tasks that may be resumed under the single processor;
   *  - unresolvedWriteIntents: intent recorded but result unconfirmed — reconcile per CTR-OF-002 only;
   *  - unresolvedByCase: same-case unresolved intents (later rounds must check, never overwrite);
   *  - corrupt: empty/parse/schema failures retained for review (never auto-cleared).
   */
  async scanRecovery() {
    const loaded = this._loadAllRecords()
    if (!loaded.ok) return loaded
    const acceptedUnwritten = []
    const unresolvedWriteIntents = []
    const unresolvedByCase = {}
    for (const record of loaded.records) {
      if (this._unresolved(record)) {
        const copy = safeObjectClone(record)
        unresolvedWriteIntents.push(copy)
        const caseId = record.packet.assistanceCaseId
        if (!Array.isArray(unresolvedByCase[caseId])) unresolvedByCase[caseId] = []
        unresolvedByCase[caseId].push(safeObjectClone(record))
      } else if (record.state === OWNER_FOLLOWUP_STATES.ACCEPTED && record.writeIntent === null) {
        acceptedUnwritten.push(safeObjectClone(record))
      }
    }
    return {
      ok: true,
      acceptedUnwritten,
      unresolvedWriteIntents,
      unresolvedByCase,
      corrupt: loaded.corrupt,
    }
  }

  async findUnresolvedCaseIntents(assistanceCaseId) {
    const canonical = canonicalUuid(assistanceCaseId)
    if (canonical === undefined) return fail('invalid_arguments')
    const scanned = await this.scanRecovery()
    if (!scanned.ok) return scanned
    return {
      ok: true,
      intents: (scanned.unresolvedByCase[canonical] ?? []).slice(),
      corrupt: scanned.corrupt,
    }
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
      if (acquired.code === 'lock_busy') return fail('processor_busy')
      if (acquired.code === 'lock_unverifiable') return fail('storage_unverifiable')
      return fail('storage_error')
    }
    const store = this
    return {
      ok: true,
      token: acquired.token,
      release: () => releaseFileLock(store.dir, store._processorLockPath, acquired.token),
    }
  }

  async withProcessor(fn, options = {}) {
    if (typeof fn !== 'function') return fail('invalid_arguments')
    const lease = await this.acquireProcessor(options)
    if (!lease.ok) return lease
    try {
      const value = await fn(lease)
      return { ok: true, value }
    } finally {
      await lease.release()
    }
  }
}

// ── host authority verification (CTR-OF-005 paragraph 1) ───────────────────

function collectChannelBindings(source) {
  if (source === undefined || source === null) return null
  if (Array.isArray(source)) return source
  if (source instanceof Map) {
    return [...source.values()].flatMap((value) => Array.isArray(value) ? value : [value])
  }
  if (!plainObject(source)) return null
  if (Array.isArray(source.bindings)) return source.bindings
  return Object.values(source).flatMap((value) => Array.isArray(value) ? value : [value])
}

function normalizeChannelBinding(binding) {
  if (!closedObject(binding, CHANNEL_KEYS)) return fail('owner_channel_invalid')
  const ownerPrincipalId = canonicalUuid(binding.ownerPrincipalId)
  if (ownerPrincipalId === undefined) return fail('owner_channel_invalid')
  if (typeof binding.agentId !== 'string' || !AGENT_ID_RE.test(binding.agentId)) return fail('owner_channel_invalid')
  if (typeof binding.enabled !== 'boolean') return fail('owner_channel_invalid')
  if (binding.principalType !== undefined && binding.principalType !== 'agent') return fail('owner_channel_invalid')
  if (binding.bindingId !== undefined && binding.channelId !== undefined && binding.bindingId !== binding.channelId) {
    return fail('owner_channel_invalid')
  }
  const bindingId = binding.bindingId ?? binding.channelId
  if (bindingId !== undefined && (typeof bindingId !== 'string' || !SAFE_TOKEN_RE.test(bindingId))) {
    return fail('owner_channel_invalid')
  }
  if (!Array.isArray(binding.capabilities) || binding.capabilities.some((value) => typeof value !== 'string' || !SAFE_TOKEN_RE.test(value))) {
    return fail('owner_channel_grant_mismatch')
  }
  const capabilities = [...new Set(binding.capabilities)]
  return {
    ok: true,
    binding: Object.freeze({
      ownerPrincipalId,
      agentId: binding.agentId,
      enabled: binding.enabled,
      capabilities: Object.freeze(capabilities),
      ...(bindingId === undefined ? {} : { bindingId }),
    }),
  }
}

function resolutionFailureStatus(code) {
  if (code === 'principal_disabled' || code === 'principal_suspended' || code === 'principal_revoked'
    || code === 'principal_not_found' || code === 'principal_not_agent'
    || code === 'agent_mapping_missing' || code === 'identity_resolution_ambiguous'
    || code === 'target_disabled' || code === 'target_not_found'
    || code === 'agent_disabled' || code === 'agent_not_found'
    || code === 'forbidden' || code === 'unauthorized') {
    return 403
  }
  return 503
}

/**
 * Verify host authority for an Owner follow-up packet. Target is determined
 * ONLY by exact Principal resolution (poller is the resolver caller) plus the
 * installer pre-registered Owner channel; envelope/message/model/visibility
 * and credential existence are never consulted as delegation.
 */
export async function verifyOwnerFollowupAuthority({
  packet,
  principalAccess,
  pollerAgentId,
  ownerChannels,
}) {
  const validated = validateOwnerFollowupPacket(packet)
  if (!validated.ok) {
    return { ok: false, status: 400, code: 'invalid_arguments', detail: validated.detail }
  }
  const canonical = validated.packet
  if (typeof pollerAgentId !== 'string' || !AGENT_ID_RE.test(pollerAgentId)) {
    return { ok: false, status: 503, code: 'owner_resolution_unavailable', detail: 'configured resolver caller is unavailable' }
  }
  if (typeof principalAccess?.handlers?.agent_resolve_principal?.resolve !== 'function') {
    return { ok: false, status: 503, code: 'owner_resolution_unavailable', detail: 'principal resolution is unavailable' }
  }
  const rawBindings = collectChannelBindings(ownerChannels)
  if (rawBindings === null) {
    return { ok: false, status: 503, code: 'owner_channel_registry_unavailable', detail: 'owner channel registry is unavailable' }
  }
  const bindings = []
  for (const candidate of rawBindings) {
    const normalized = normalizeChannelBinding(candidate)
    if (!normalized.ok) return { ok: false, status: 403, code: normalized.code }
    bindings.push(normalized.binding)
  }
  const matches = bindings.filter((binding) => binding.ownerPrincipalId === canonical.ownerPrincipalId)
  if (matches.length === 0) {
    return { ok: false, status: 403, code: 'owner_channel_unbound', detail: 'no pre-registered Owner channel for this Principal' }
  }
  if (matches.length > 1) {
    return { ok: false, status: 403, code: 'owner_channel_ambiguous', detail: 'multiple pre-registered Owner channels match this Principal' }
  }
  const binding = matches[0]
  if (binding.enabled !== true) {
    return { ok: false, status: 403, code: 'owner_channel_disabled', detail: 'pre-registered Owner channel is disabled' }
  }
  for (const capability of OWNER_FOLLOWUP_REQUIRED_CAPABILITIES) {
    if (!binding.capabilities.includes(capability)) {
      return { ok: false, status: 403, code: 'owner_channel_grant_mismatch', detail: 'pre-registered Owner channel lacks the required Broker capability grant' }
    }
  }

  let resolved
  try {
    // Poller is ONLY the resolver caller identity. No packet message/model
    // field and no credential presence is consulted.
    resolved = await principalAccess.handlers.agent_resolve_principal.resolve(
      { principalId: canonical.ownerPrincipalId },
      { callerAgentId: pollerAgentId },
    )
  } catch {
    return { ok: false, status: 503, code: 'owner_resolution_unavailable', detail: 'principal resolution is unavailable' }
  }
  if (!plainObject(resolved) || resolved.ok !== true) {
    const code = typeof resolved?.error?.code === 'string' && resolved.error.code !== ''
      ? resolved.error.code
      : 'owner_resolution_failed'
    return { ok: false, status: resolutionFailureStatus(code), code }
  }
  const result = resolved.result
  if (!plainObject(result) || typeof result.agentId !== 'string' || !AGENT_ID_RE.test(result.agentId)) {
    return { ok: false, status: 403, code: 'owner_resolution_invalid', detail: 'principal resolution returned no exact Agent' }
  }
  if (result.principalId !== undefined && canonicalUuid(result.principalId) !== canonical.ownerPrincipalId) {
    return { ok: false, status: 403, code: 'owner_resolution_invalid', detail: 'principal resolution returned a different Principal' }
  }
  if (result.enabled === false || result.disabled === true || result.status === 'disabled') {
    return { ok: false, status: 403, code: 'owner_principal_disabled', detail: 'resolved Owner Agent is disabled' }
  }
  if (result.agentId !== binding.agentId) {
    return { ok: false, status: 403, code: 'owner_channel_identity_drift', detail: 'resolved Agent differs from the pre-registered Owner channel' }
  }
  if (result.agentId === pollerAgentId) {
    return { ok: false, status: 403, code: 'owner_channel_invalid', detail: 'the resolver caller cannot be the delegated Owner target' }
  }
  return {
    ok: true,
    target: Object.freeze({
      ownerPrincipalId: canonical.ownerPrincipalId,
      agentId: result.agentId,
      principalType: 'agent',
      ...(binding.bindingId === undefined ? {} : { bindingId: binding.bindingId }),
    }),
  }
}

/**
 * Persistent `accept` seam for `handleOwnerAssistanceFollowupRequest`.
 * Returns an object whose `accept` method matches the handler seam contract
 * (`{packet, requestId, requestDigest, service}` -> durable outcome) and whose
 * remaining methods expose only store inspection/intent/result operations.
 */
export function createOwnerFollowupAcceptance({
  dir,
  principalAccess,
  pollerAgentId,
  ownerChannels,
  clock,
  processorLockTimeoutMs,
} = {}) {
  if (typeof dir !== 'string' || dir === '') {
    throw Object.assign(new TypeError('owner-followup acceptance: install-private dir is required'), { code: 'store_not_private' })
  }
  if (typeof principalAccess?.handlers?.agent_resolve_principal?.resolve !== 'function') {
    throw Object.assign(new TypeError('owner-followup acceptance: principal resolution is required'), { code: 'owner_resolution_unavailable' })
  }
  if (typeof pollerAgentId !== 'string' || !AGENT_ID_RE.test(pollerAgentId)) {
    throw Object.assign(new TypeError('owner-followup acceptance: resolver caller Agent id is required'), { code: 'owner_resolution_unavailable' })
  }
  const store = new OwnerFollowupAcceptanceStore({
    dir,
    ...(clock === undefined ? {} : { clock }),
    ...(processorLockTimeoutMs === undefined ? {} : { processorLockTimeoutMs }),
  })

  async function accept(input) {
    try {
      if (!plainObject(input)) return fail('invalid_arguments', { status: 400 })
      const { packet, requestId, requestDigest, service } = input
      const validated = validateOwnerFollowupPacket(packet)
      if (!validated.ok) {
        return { ok: false, status: 400, code: 'invalid_arguments', detail: validated.detail }
      }
      const canonical = validated.packet
      const expectedId = ownerFollowupRequestId(canonical)
      const expectedDigest = ownerFollowupRequestDigest(canonical)
      if (requestId !== expectedId || requestDigest !== expectedDigest) {
        return { ok: false, status: 400, code: 'invalid_arguments', detail: 'request key/digest do not match the packet' }
      }
      const serviceNormalized = normalizeService(service)
      if (!serviceNormalized.ok) return { ...serviceNormalized, status: 400 }

      const existing = await store.readRecord(expectedId)
      if (!existing.ok && existing.code !== 'not_found') {
        return { ok: false, status: 503, code: 'storage_error', detail: 'existing record is unverifiable and retained for review' }
      }
      if (existing.ok) {
        if (existing.record.requestDigest !== expectedDigest
          || !samePacket(existing.record.packet, canonical)) {
          return { ok: false, status: 409, conflict: true, code: 'owner_followup_conflict' }
        }
      }

      const authority = await verifyOwnerFollowupAuthority({
        packet: canonical,
        principalAccess,
        pollerAgentId,
        ownerChannels,
      })
      if (!authority.ok) {
        // An already accepted item keeps its record and verifiable failure.
        if (existing.ok) {
          try {
            await store.recordFailure(expectedId, { code: authority.code, step: 'AUTHORITY_CHECK' })
          } catch { /* acceptance and rejection outcome remain unchanged */ }
        }
        return {
          ok: false,
          status: authority.status,
          code: authority.code,
          ...(authority.detail === undefined ? {} : { detail: authority.detail }),
        }
      }

      const outcome = await store.accept({
        packet: canonical,
        requestId: expectedId,
        requestDigest: expectedDigest,
        target: authority.target,
        service: serviceNormalized.service,
      })
      if (outcome.ok === true) {
        return {
          ok: true,
          accepted: true,
          requestId: expectedId,
          requestDigest: expectedDigest,
          ...(outcome.reused === true ? { reused: true } : {}),
        }
      }
      if (outcome.conflict === true) {
        return { ok: false, status: 409, conflict: true, code: outcome.code ?? 'owner_followup_conflict' }
      }
      const status = outcome.code === 'invalid_arguments' ? 400 : 503
      return { ok: false, status, code: outcome.code ?? 'storage_error' }
    } catch (error) {
      return {
        ok: false,
        status: 503,
        code: typeof error?.code === 'string' && error.code !== '' ? error.code : 'storage_error',
        detail: 'owner follow-up durable acceptance unavailable',
      }
    }
  }

  return Object.freeze({
    accept,
    store,
    verifyAuthority: (input = {}) => verifyOwnerFollowupAuthority({
      packet: input.packet,
      principalAccess,
      pollerAgentId,
      ownerChannels,
    }),
    scanRecovery: () => store.scanRecovery(),
    findUnresolvedCaseIntents: (caseId) => store.findUnresolvedCaseIntents(caseId),
    recordFailure: (requestId, spec) => store.recordFailure(requestId, spec),
    recordWriteIntent: (requestId, spec) => store.recordWriteIntent(requestId, spec),
    recordResult: (requestId, spec) => store.recordResult(requestId, spec),
    recordReconciliation: (requestId, spec) => store.recordReconciliation(requestId, spec),
    acquireProcessor: (options) => store.acquireProcessor(options),
    withProcessor: (fn, options) => store.withProcessor(fn, options),
  })
}

export { UUID_RE }
