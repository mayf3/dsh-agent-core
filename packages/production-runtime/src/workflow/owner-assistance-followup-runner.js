/**
 * AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1 CTR-OF-006 — bounded host runner for
 * one accepted Owner follow-up round.
 *
 * Re-verifies the owner's authoritative `workflow_assistance_read.detail`
 * after acceptance and before every write, drives a closed structured
 * suggestion loop (max 6 suggestions, single same-case operation per step,
 * finite I/O timeout, max 5-minute round timeout), restricts reads/writes to
 * the CTR-OF-006 allow-list, records durable write intents via
 * `owner-assistance-followup-acceptance.js` before writes, and performs
 * original-key reconciliation only per CTR-OF-002. No timeline scanning, no
 * free-form tool calls, no special-path downgrade and no mixing of the M5
 * decision cohort with managed Owner workflow identity.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import {
  ownerFollowupRequestDigest,
  ownerFollowupRequestId,
  requiresSpecialPath,
  validateOwnerFollowupDetail,
  validateOwnerFollowupPacket,
} from './owner-assistance-followup-contract.js'
import {
  digestJson, fail, plainObject, prepareWrite, sameUuid, validateRunnerSuggestion,
} from './owner-round/suggestion.js'
import { roundGate } from './owner-round/gate.js'
import { dispatchWrite } from './owner-round/dispatch.js'
import { classifyWriteResponse, decisionResult, ownerReturn } from './owner-round/decision.js'

export { ALLOWED_READ_OPERATIONS, ALLOWED_WRITE_OPERATIONS, validateRunnerSuggestion } from './owner-round/suggestion.js'

export const MAX_ROUND_SUGGESTIONS = 6
export const MAX_ROUND_DURATION_MS = 5 * 60_000
export const DEFAULT_IO_TIMEOUT_MS = 30_000
const TIMEOUT = Symbol('owner-followup-timeout')

/**
 * Run one accepted follow-up round. `store` is the durable acceptance object
 * (`OwnerFollowupAcceptanceStore` or `createOwnerFollowupAcceptance()` result).
 * `io` exposes only the allow-listed reads/writes:
 *   readDetail, readDecisionRouting, readOwnerInbox,
 *   classify, custody, resolve, escalateToHuman, reconcile.
 * `nextSuggestion(context)` is awaited per step and must return one closed
 * structured suggestion or null/undefined/stop.
 */
export async function runOwnerFollowupRound(options = {}) {
  const validatedPacket = validateOwnerFollowupPacket(options.packet)
  if (!validatedPacket.ok) return fail('invalid_arguments', validatedPacket.detail)
  const packet = validatedPacket.packet
  const requestId = ownerFollowupRequestId(packet)
  const requestDigest = ownerFollowupRequestDigest(packet)
  const {
    store,
    io,
    nextSuggestion,
    withWriteAccess = (method, start) => start(io[method]),
    clock = () => Date.now(),
    ioTimeoutMs = DEFAULT_IO_TIMEOUT_MS,
    roundTimeoutMs = MAX_ROUND_DURATION_MS,
    maxSuggestions = MAX_ROUND_SUGGESTIONS,
    requestIdFactory = randomUUID,
    retestGate,
    enforceDisposition = false,
  } = options
  if (!plainObject(store)
    || !['readRecord', 'findUnresolvedCaseIntents', 'recordWriteIntent', 'recordResult', 'recordReconciliation']
      .every((method) => typeof store[method] === 'function')) {
    return fail('runner_unavailable', 'durable acceptance store is required')
  }
  if (!plainObject(io) || typeof io.readDetail !== 'function') {
    return fail('runner_unavailable', 'owner detail reader is required')
  }
  if (typeof nextSuggestion !== 'function') return fail('invalid_arguments', 'nextSuggestion is required')
  if (typeof requestIdFactory !== 'function') return fail('invalid_arguments', 'requestIdFactory must be a function')
  if (!Number.isInteger(maxSuggestions) || maxSuggestions < 1 || maxSuggestions > MAX_ROUND_SUGGESTIONS) {
    return fail('invalid_arguments', `maxSuggestions must be 1..${MAX_ROUND_SUGGESTIONS}`)
  }
  if (!Number.isFinite(ioTimeoutMs) || ioTimeoutMs <= 0) return fail('invalid_arguments', 'ioTimeoutMs must be positive')
  if (!Number.isFinite(roundTimeoutMs) || roundTimeoutMs <= 0) return fail('invalid_arguments', 'roundTimeoutMs must be positive')
  const startMs = clock()
  if (!Number.isFinite(startMs)) return fail('clock_invalid', 'clock must return milliseconds')
  const deadlineAtMs = startMs + Math.min(roundTimeoutMs, MAX_ROUND_DURATION_MS)

  let suggestionsUsed = 0
  let pendingWrite = null
  const writeTypesUsed = new Set()
  const events = []
  let caseEnd = Infinity
  let humanRequested = false
  const evaluateDispositionGateForWrite = roundGate({ enforceDisposition, packet, bounded, io, events, retestGate, clock })

  function remainingMs() {
    return deadlineAtMs - clock()
  }

  async function bounded(fn, { localReceipt = false } = {}) {
    if (typeof fn !== 'function') return fail('operation_unavailable')
    // Closing a durable intent is local bookkeeping. An expired round may
    // still record its result, never start or retry a business operation.
    const remaining = localReceipt ? Infinity : remainingMs()
    if (remaining <= 0) return fail('round_timeout')
    const timeoutMs = Math.min(ioTimeoutMs, remaining)
    const hitsRoundDeadline = remaining <= ioTimeoutMs
    let timer
    const operation = Promise.resolve().then(fn)
    operation.catch(() => {})
    try {
      const value = await Promise.race([
        operation,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(TIMEOUT), timeoutMs)
        }),
      ])
      if (value === TIMEOUT) return fail(hitsRoundDeadline ? 'round_timeout' : 'io_timeout')
      return { ok: true, value }
    } catch {
      return fail('io_error')
    } finally {
      clearTimeout(timer)
    }
  }

  function storeOutcome(call) {
    return call.ok ? call.value : call
  }

  async function recordResult(result) {
    return storeOutcome(await bounded(() => store.recordResult(requestId, result), { localReceipt: true }))
  }

  function publicPending() {
    if (pendingWrite === null) return null
    return Object.freeze({
      operation: pendingWrite.operation,
      intentOperation: pendingWrite.intentOperation,
      key: pendingWrite.key,
    })
  }

  function finishOk(reason, extra = {}) {
    return {
      ok: true,
      outcome: 'stopped',
      requestId,
      reason,
      suggestionsUsed,
      writesUsed: [...writeTypesUsed],
      pendingWrite: publicPending(),
      humanRequested,
      events,
      ...extra,
    }
  }

  function finishFail(code, extra = {}) {
    return {
      ok: false,
      outcome: 'stopped',
      requestId,
      code,
      suggestionsUsed,
      writesUsed: [...writeTypesUsed],
      pendingWrite: publicPending(),
      humanRequested,
      events,
      ...extra,
    }
  }

  async function readVerifiedDetail(basis, phase) {
    const call = await bounded(() => io.readDetail({ assistanceCaseId: packet.assistanceCaseId }))
    if (!call.ok) {
      events.push({ phase, kind: 'read', operation: 'detail', outcome: 'failed', code: call.code })
      return fail(call.code)
    }
    const expected = {
      ...packet,
      ...(basis === null ? {} : {
        expectedWorkflowStateVersion: basis.workflowStateVersion,
        expectedDecisionRevision: basis.decisionRevision,
      }),
    }
    const raw = call.value?.result
    if (plainObject(raw)) {
      const rawSpecial = requiresSpecialPath(raw)
      if (rawSpecial.required) {
        events.push({ phase, kind: 'read', operation: 'detail', outcome: 'rejected', code: 'special_path_required', reason: rawSpecial.reason })
        return { ...fail('special_path_required'), specialPath: rawSpecial.reason }
      }
    }
    const verified = validateOwnerFollowupDetail(call.value, expected, { nowMs: clock() })
    if (!verified.ok) {
      events.push({ phase, kind: 'read', operation: 'detail', outcome: 'rejected', code: verified.code })
      return fail(verified.code)
    }
    if (basis !== null) {
      if (verified.basis.requestCommandId !== basis.requestCommandId
        || !isDeepStrictEqual(verified.basis.decisionCohort, basis.decisionCohort)) {
        events.push({ phase, kind: 'read', operation: 'detail', outcome: 'rejected', code: 'suggestion_basis_changed' })
        return fail('suggestion_basis_changed')
      }
    }
    caseEnd = Math.min(caseEnd, Date.parse(verified.detail.ownerFollowup.deadlineAt))
    events.push({ phase, kind: 'read', operation: 'detail', outcome: 'verified' })
    return {
      ok: true,
      detail: verified.detail,
      basis: Object.freeze({
        workflowStateVersion: verified.basis.workflowStateVersion,
        decisionRevision: verified.basis.decisionRevision,
        requestCommandId: verified.basis.requestCommandId,
        decisionCohort: verified.basis.decisionCohort,
      }),
    }
  }

  async function executeRead(operation, step) {
    if (operation === 'detail') {
      const verified = await readVerifiedDetail(null, 'read_detail')
      if (!verified.ok) return verified
      return { ok: true, basis: verified.basis }
    }
    const method = operation === 'decision_routing' ? io.readDecisionRouting : io.readOwnerInbox
    if (typeof method !== 'function') {
      events.push({ step, kind: 'read', operation, outcome: 'failed', code: 'operation_unavailable' })
      return fail('operation_unavailable')
    }
    const call = await bounded(() => method({ assistanceCaseId: packet.assistanceCaseId }))
    if (!call.ok) {
      events.push({ step, kind: 'read', operation, outcome: 'failed', code: call.code })
      return fail(call.code)
    }
    const value = call.value
    if (!plainObject(value) || value.ok !== true || !plainObject(value.result)
      || Object.keys(value.result).length === 0) {
      events.push({ step, kind: 'read', operation, outcome: 'rejected', code: 'invalid_read_result' })
      return fail('invalid_read_result')
    }
    if (operation === 'decision_routing') {
      if (value.result.assistanceCaseId !== undefined
        && !sameUuid(value.result.assistanceCaseId, packet.assistanceCaseId)) {
        events.push({ step, kind: 'read', operation, outcome: 'rejected', code: 'cross_case_result' })
        return fail('cross_case_result')
      }
    } else {
      const items = Array.isArray(value.result.items) ? value.result.items
        : Array.isArray(value.result) ? value.result : null
      if (items === null) {
        events.push({ step, kind: 'read', operation, outcome: 'rejected', code: 'invalid_read_result' })
        return fail('invalid_read_result')
      }
      const matches = items.filter((item) => plainObject(item)
        && sameUuid(item.assistanceCaseId, packet.assistanceCaseId))
      if (matches.length === 0) {
        events.push({ step, kind: 'read', operation, outcome: 'rejected', code: 'inbox_case_missing' })
        return fail('inbox_case_missing')
      }
      if (matches.length > 1) {
        events.push({ step, kind: 'read', operation, outcome: 'rejected', code: 'inbox_case_ambiguous' })
        return fail('inbox_case_ambiguous')
      }
    }
    events.push({ step, kind: 'read', operation, outcome: 'verified' })
    return { ok: true }
  }

  async function retainOwner(sug, reason) {
    return ownerReturn({ io, packet, reason, bounded, clock, read: () => readVerifiedDetail(sug.basis, 'owner_return') })
  }

  async function executeWrite(sug, step) {
    const operation = sug.operation
    if (operation === 'reconcile') {
      if (pendingWrite === null) return fail('reconcile_without_pending_write')
    } else if (pendingWrite !== null) {
      return fail('unresolved_prior_write')
    }
    if (writeTypesUsed.has(operation)) return fail('duplicate_write_type')

    const prepared = prepareWrite(sug, packet, pendingWrite, requestIdFactory)
    if (!prepared.ok) {
      events.push({ step, kind: 'write', operation, outcome: 'rejected', code: prepared.code })
      return prepared
    }

    const intentsCall = await bounded(() => store.findUnresolvedCaseIntents(packet.assistanceCaseId))
    if (!intentsCall.ok) {
      events.push({ step, kind: 'write', operation, outcome: 'rejected', code: intentsCall.code })
      return fail(intentsCall.code)
    }
    const intents = intentsCall.value
    if (!plainObject(intents) || intents.ok !== true) return fail('storage_error')
    if (Array.isArray(intents.corrupt) && intents.corrupt.length > 0) return fail('storage_unverifiable')
    const unresolved = Array.isArray(intents.intents) ? intents.intents : []
    if (unresolved.some((entry) => entry?.requestId !== requestId)) return fail('unresolved_prior_write')
    if (operation === 'reconcile') {
      const own = unresolved.find((entry) => entry?.requestId === requestId)
      if (!own || !plainObject(own.writeIntent)) return fail('reconcile_record_missing')
      if (own.writeIntent.key !== pendingWrite.key
        || own.writeIntent.operation !== pendingWrite.intentOperation) {
        return fail('reconcile_record_mismatch')
      }
    } else if (unresolved.length > 0) {
      return fail('unresolved_prior_write')
    }

    // Pre-write re-auth + version/revision/basis re-verification via detail.
    const fresh = await readVerifiedDetail(sug.basis, 'pre_write')
    if (!fresh.ok) return fresh

    const preparedWrite = prepared.prepared
    if (operation !== 'reconcile') {
      const dispositionGate = await evaluateDispositionGateForWrite(sug, fresh.detail)
      if (dispositionGate !== null && dispositionGate.ok !== true) {
        if (operation === 'escalate_to_human' && fresh.detail.decisionCohort === 'MANAGED') {
          dispositionGate.extra = await retainOwner(sug, dispositionGate.code)
        }
        events.push({
          step, kind: 'disposition', operation, outcome: 'rejected', code: dispositionGate.code,
          ...(dispositionGate.extra?.handoff === undefined ? {} : { handoff: dispositionGate.extra.handoff }),
        })
        return { ...fail(dispositionGate.code), extra: dispositionGate.extra }
      }
      const intent = storeOutcome(await bounded(() => store.recordWriteIntent(requestId, {
        operation: preparedWrite.intentOperation,
        key: preparedWrite.key,
        ref: { kind: 'write', ref: operation, digest: preparedWrite.payloadDigest },
      })))
      if (!intent.ok) {
        events.push({ step, kind: 'write', operation, outcome: 'rejected', code: intent.code })
        if (intent.code === 'case_pending_intent' || intent.code === 'write_intent_pending') {
          return fail('unresolved_prior_write')
        }
        return fail(intent.code)
      }
    }
    writeTypesUsed.add(operation)

    let call
    if (operation === 'reconcile') {
      if (typeof io.reconcile !== 'function') return fail('operation_unavailable')
      call = await bounded(() => io.reconcile({
        operation: preparedWrite.originalOperation,
        key: preparedWrite.key,
        args: preparedWrite.args,
      }, { idempotencyKey: preparedWrite.key }))
    } else {
      const dispatch = await dispatchWrite({
        prepared: preparedWrite, basis: sug.basis, bounded, clock, caseEnd, roundEnd: deadlineAtMs, withWriteAccess,
      })
      if (!dispatch.sent) {
        const code = dispatch.code
        const saved = await recordResult({ outcome: 'FAILED', code })
        events.push({ step, kind: 'write', operation, outcome: 'not_sent', code })
        return { ...fail(saved.ok ? code : 'result_record_failed'), extra: { handoffRequired: true, unclosed: true } }
      }
      call = dispatch.call
    }
    let outcome = classifyWriteResponse(call, packet.assistanceCaseId)
    if (operation === 'escalate_to_human') {
      outcome = await decisionResult({ call, outcome, packet, io, bounded, sug, detail: fresh.detail })
      humanRequested = outcome.kind === 'committed'
      events.push({ step, kind: 'readback', operation, humanRequested })
    }

    if (operation === 'reconcile') {
      if (outcome.kind === 'committed') {
        const ref = {
          kind: 'readback',
          ref: `reconcile-${preparedWrite.originalOperation}-${preparedWrite.key}`.slice(0, 128),
          digest: digestJson(outcome.result),
        }
        const recorded = storeOutcome(await bounded(() => store.recordReconciliation(requestId, { outcome: 'COMMITTED', ref })))
        if (!recorded.ok) return fail('reconciliation_record_failed')
        pendingWrite = null
        events.push({ step, kind: 'write', operation, outcome: 'reconciled' })
        return { ok: true }
      }
      const code = outcome.code
      const recorded = storeOutcome(await bounded(() => store.recordReconciliation(requestId, { outcome: 'UNKNOWN', code })))
      if (!recorded.ok) return fail('reconciliation_record_failed')
      events.push({ step, kind: 'write', operation, outcome: 'inconclusive', code })
      return { ...fail('reconciliation_inconclusive'), errorCode: code }
    }

    if (outcome.kind === 'rejected') {
      const recorded = await recordResult({ outcome: 'FAILED', code: outcome.code })
      if (!recorded.ok) return fail('result_record_failed')
      events.push({ step, kind: 'write', operation, outcome: 'rejected', code: outcome.code })
      const extra = operation === 'escalate_to_human' ? await retainOwner(sug, outcome.code) : undefined
      return { ...fail('write_rejected'), errorCode: outcome.code, extra }
    }
    if (outcome.kind === 'unknown' || outcome.kind === 'cross_case') {
      const recorded = await recordResult({ outcome: 'UNKNOWN', code: outcome.code })
      if (!recorded.ok) return fail('result_record_failed')
      pendingWrite = {
        operation,
        intentOperation: preparedWrite.intentOperation,
        key: preparedWrite.key,
        args: preparedWrite.args,
        payloadDigest: preparedWrite.payloadDigest,
        basis: sug.basis,
      }
      events.push({ step, kind: 'write', operation, outcome: 'unknown', code: outcome.code })
      if (outcome.kind === 'cross_case') return fail('cross_case_result')
      if (operation === 'escalate_to_human') return fail('unresolved_prior_write')
      return { ok: true }
    }
    const ref = {
      kind: 'write',
      ref: `${operation}-${preparedWrite.key}`.slice(0, 128),
      digest: digestJson(outcome.result),
    }
    const recorded = await recordResult({ outcome: 'COMMITTED', ref })
    if (!recorded.ok) return fail('result_record_failed')
    events.push({ step, kind: 'write', operation, outcome: 'committed' })
    return { ok: true }
  }

  // Post-acceptance: durable record must be an accepted, unwritten round.
  const recordRead = storeOutcome(await bounded(() => store.readRecord(requestId)))
  if (!recordRead.ok) {
    return finishFail(recordRead.code === 'not_found' ? 'record_not_accepted' : recordRead.code)
  }
  const record = recordRead.record
  if (!plainObject(record) || record.requestId !== requestId || record.requestDigest !== requestDigest
    || !isDeepStrictEqual(record.packet, packet)
    || record.target?.ownerPrincipalId !== packet.ownerPrincipalId) {
    return finishFail('record_mismatch')
  }
  if (record.state === 'COMPLETED' || record.state === 'FAILED') return finishFail('record_terminal')
  if (record.state === 'WRITE_INTENT' || record.state === 'UNKNOWN') return finishFail('unresolved_prior_write')
  if (record.state !== 'ACCEPTED' || record.step !== 'REGISTERED' || record.writeIntent !== null) {
    return finishFail('record_state_invalid')
  }

  const initial = await readVerifiedDetail(null, 'post_acceptance')
  if (!initial.ok) {
    return finishFail(initial.code, initial.specialPath === undefined ? {} : { specialPath: initial.specialPath })
  }
  let latestBasis = initial.basis

  // A scoped historical handoff may only reconcile the owner's original
  // inbox. Keep the blocker visible and never solicit a write or a retest.
  if (options.deadlineReadOnly === true) {
    if (packet.reason !== 'DEADLINE') return finishFail('deadline_required')
    const handoff = await ownerReturn({ io, packet, reason: 'DEADLINE', bounded, clock,
      read: () => readVerifiedDetail(initial.basis, 'owner_return') })
    return finishFail('owner_followup_deadline', handoff)
  }

  while (true) {
    if (suggestionsUsed >= maxSuggestions) return finishFail('suggestion_limit_reached')
    if (remainingMs() <= 0) return finishFail('round_timeout')
    const step = suggestionsUsed
    const suggestionCall = await bounded(() => nextSuggestion({
      packet,
      requestId,
      step,
      suggestionsUsed,
      writeTypesUsed: [...writeTypesUsed],
      pendingWrite: pendingWrite === null ? null : { operation: pendingWrite.operation, key: pendingWrite.key },
      basis: latestBasis,
      nowMs: clock(),
      deadlineAtMs,
    }))
    if (!suggestionCall.ok) {
      events.push({ step, kind: 'suggestion', outcome: 'failed', code: suggestionCall.code })
      return finishFail(suggestionCall.code)
    }
    suggestionsUsed += 1
    if (suggestionCall.value === null || suggestionCall.value === undefined) {
      events.push({ step, kind: 'suggestion', outcome: 'stop', reason: 'no_suggestion' })
      return finishOk('no_suggestion')
    }
    const validatedSuggestion = validateRunnerSuggestion(suggestionCall.value)
    if (!validatedSuggestion.ok) {
      events.push({ step, kind: 'suggestion', outcome: 'rejected', code: validatedSuggestion.code })
      return finishFail(validatedSuggestion.code)
    }
    const sug = validatedSuggestion.suggestion
    if (sug.kind === 'stop') {
      events.push({ step, kind: 'stop', reason: sug.reason ?? 'stop' })
      return finishOk('suggestion_stop')
    }
    if (pendingWrite !== null && !(sug.kind === 'write' && sug.operation === 'reconcile')) {
      events.push({ step, kind: sug.kind, operation: sug.operation, outcome: 'rejected', code: 'unresolved_prior_write' })
      return finishFail('unresolved_prior_write')
    }
    if (sug.kind === 'read') {
      const outcome = await executeRead(sug.operation, step)
      if (!outcome.ok) return finishFail(outcome.code)
      if (outcome.basis !== undefined) latestBasis = outcome.basis
      continue
    }
    const outcome = await executeWrite(sug, step)
    if (!outcome.ok) {
      return finishFail(outcome.code, {
        ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
        ...(outcome.extra ?? {}),
      })
    }
  }
}
