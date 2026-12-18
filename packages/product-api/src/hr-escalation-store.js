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

import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { auditTimerEscalation, safeTimerIdentifier, workflowTimerEscalationEnabled } from '../../workflow-execution/src/recovery/timer-escalation.js'
import { hrEscalationRequestDigest, hrEscalationRequestId } from './hr-escalation-wakes.js'
import {
  HR_ESCALATION_RECORD_VERSION, HR_ESCALATION_RECORD_KIND, HR_ESCALATION_WAKE_STATES,
  RECORD_FILE_PREFIX, RECORD_FILE_SUFFIX, SAFE_CODE_RE, SAFE_REF_RE,
  fail, clone, plainObject, isNonNegativeInt, normalizeService, validatePayloadObject,
  samePayload, sameService, serializeRecord, recordPathFor, readRecordFile,
  ensurePrivateDirectory, publishExclusive, replaceAtomic, acquireFileLock, releaseFileLock,
} from './hr-escalation-io.js'

export { HR_ESCALATION_RECORD_VERSION, HR_ESCALATION_RECORD_KIND, HR_ESCALATION_WAKE_STATES }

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

    const result = await this._mutate(async () => {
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
    const status = result.ok ? (result.reused ? 'reused' : 'accepted')
      : result.conflict ? 'conflict' : 'storage_error'
    auditTimerEscalation(this.log, 'hr_escalation_store', payload, status)
    return result
  }

  /** Seam signature used by `handleHrEscalationWakeRequest`. */
  async hrEscalationWake(payload, context = {}) {
    try {
      return await this.accept(payload, context)
    } catch {
      auditTimerEscalation(this.log, 'hr_escalation_store', payload, 'storage_error')
      return fail('storage_unavailable', { status: 503 })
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
    if (ref !== null && (safeTimerIdentifier(ref) === null || !SAFE_REF_RE.test(ref))) {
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
      if (record.state === HR_ESCALATION_WAKE_STATES.ACCEPTED) {
        auditTimerEscalation(this.log, 'hr_escalation_recovery', record.payload, 'pending')
        acceptedUndispatched.push(clone(record))
      } else dispatched.push(clone(record))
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

  // Startup scans durable acceptances once. A fresh event re-reads only
  // its own record under the same processor lock, never a bulk scan.
  async recoverUndispatched({ deliver, lockTimeoutMs, requestId } = {}) {
    if (typeof deliver !== 'function') return fail('invalid_arguments', { status: 400 })
    const lease = await this.acquireProcessor({ timeoutMs: lockTimeoutMs })
    if (!lease.ok) return lease
    try {
      const scanned = requestId === undefined ? await this.listUndispatched() : await this.readRecord(requestId)
      if (!scanned.ok) return scanned
      if (scanned.record && scanned.record.requestId !== requestId) return fail('storage_unverifiable', { status: 503 })
      const records = scanned.records ?? [scanned.record]
      const results = []
      let dispatched = 0
      for (const record of records) {
        if (record.state !== HR_ESCALATION_WAKE_STATES.ACCEPTED) continue
        let delivered
        try {
          const value = await deliver(clone(record.payload), clone(record))
          delivered = value !== false && value?.ok !== false
        } catch {
          delivered = false
        }
        // Transport acceptance is not Svc resolution. Never persist arbitrary
        // callback errors, references, notification receipts or conversation text.
        const marked = delivered
          ? await this.markDispatched(record.requestId)
          : await this.recordFailure(record.requestId, { code: 'dispatch_failed' })
        const ok = marked.ok && delivered
        const status = !marked.ok ? 'storage_error' : ok ? 'dispatched' : 'dispatch_failed'
        auditTimerEscalation(this.log, 'hr_escalation_dispatch', record.payload, status)
        if (ok) dispatched += 1
        results.push({ requestId: record.requestId, ok, ...(!ok && { code: status }) })
      }
      return { ok: true, dispatched, failed: results.length - dispatched, skippedCorrupt: scanned.corrupt?.length ?? 0, results }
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
export function createHrEscalationWakeAccess(options = {}) {
  const { trustedSvc = null, log, deliver, lockTimeoutMs } = options
  const enabled = workflowTimerEscalationEnabled(options)
  const store = new HrEscalationWakeStore(options)
  const hasProcessor = typeof deliver === 'function'
  const disabled = () => fail('not_ready', { status: 503 })
  async function processWake(payload) {
    try {
      const result = hasProcessor
        ? await store.recoverUndispatched({ deliver, lockTimeoutMs, requestId: payload?.requestId })
        : await store.scanRecovery()
      if (!result.ok) auditTimerEscalation(log, 'hr_escalation_recovery', payload, 'unavailable')
      else if (!payload) auditTimerEscalation(log, 'hr_escalation_recovery', null, 'scanned', {
        dispatched: result.dispatched, failed: result.failed, skippedCorrupt: result.skippedCorrupt ?? result.corrupt?.length,
      })
      return result
    } catch {
      auditTimerEscalation(log, 'hr_escalation_recovery', payload, 'unavailable')
      return fail('storage_error', { status: 503 })
    }
  }
  const startupRecovery = enabled ? processWake() : Promise.resolve(disabled())
  // Serialize fresh dispatch behind recovery without holding the HTTP ACK
  // open for HR processing. The durable record, not this queue, owns dedupe.
  let pending = startupRecovery
  async function accept(input, context) {
    if (!enabled) return disabled()
    const result = await store.hrEscalationWake(input, context)
    if (hasProcessor && result.ok && !result.reused) {
      const payload = { ...(input?.payload ?? input), requestId: result.requestId }
      pending = pending.then(() => processWake(payload))
    }
    return result
  }
  const access = {
    store, startupRecovery, config: trustedSvc, trustedSvc, accept,
    hrEscalationWake: accept,
    readRecord: (requestId) => store.readRecord(requestId),
    scanRecovery: () => store.scanRecovery(),
    listUndispatched: () => store.listUndispatched(),
    markDispatched: (requestId, opts) => store.markDispatched(requestId, opts),
    recordFailure: (requestId, spec) => store.recordFailure(requestId, spec),
    acquireProcessor: (opts) => store.acquireProcessor(opts),
    withProcessor: (fn, opts) => store.withProcessor(fn, opts),
    recoverUndispatched: (opts) => enabled ? store.recoverUndispatched(opts) : Promise.resolve(disabled()),
  }
  return access
}

/** Named startup recovery helper (thin wrapper over the store method). */
export async function recoverHrEscalationWakes(options = {}) {
  if (!workflowTimerEscalationEnabled(options)) return fail('not_ready', { status: 503 })
  const { store, deliver, lockTimeoutMs, log } = options
  if (store === undefined || store === null || typeof store.recoverUndispatched !== 'function') {
    return fail('invalid_arguments', { status: 400 })
  }
  if (log !== undefined && store.log === undefined) store.log = log
  return store.recoverUndispatched({ deliver, lockTimeoutMs })
}

export const runHrEscalationStartupRecovery = recoverHrEscalationWakes
