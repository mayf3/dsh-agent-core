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
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import {
  isCanonicalUuid,
  ownerFollowupRequestDigest,
  ownerFollowupRequestId,
  requiresSpecialPath,
  validateOwnerFollowupDetail,
  validateOwnerFollowupPacket,
} from './owner-assistance-followup-contract.js'
import {
  evaluateOwnerFollowupAction,
  parseOwnerFollowupCohort,
} from './owner-assistance-followup-disposition.js'

export const MAX_ROUND_SUGGESTIONS = 6
export const MAX_ROUND_DURATION_MS = 5 * 60_000
export const DEFAULT_IO_TIMEOUT_MS = 30_000
export const ALLOWED_READ_OPERATIONS = Object.freeze(['detail', 'decision_routing', 'owner_inbox'])
export const ALLOWED_WRITE_OPERATIONS = Object.freeze([
  'classify', 'custody', 'resolve', 'escalate_to_human', 'reconcile',
])

const READ_SET = new Set(ALLOWED_READ_OPERATIONS)
const WRITE_SET = new Set(ALLOWED_WRITE_OPERATIONS)
const NORMAL_WRITE_SET = new Set(['classify', 'custody', 'resolve', 'escalate_to_human'])
const WRITE_INTENT_OPERATION = Object.freeze({
  classify: 'workflow_assistance_action.decision_routing',
  custody: 'workflow_assistance_action.custody',
  resolve: 'workflow_assistance_action.resolve',
  escalate_to_human: 'workflow_assistance_action.escalate_to_human',
  reconcile: 'workflow_assistance_action.reconcile',
})
const WRITER_METHOD = Object.freeze({
  classify: 'classify',
  custody: 'custody',
  resolve: 'resolve',
  escalate_to_human: 'escalateToHuman',
  reconcile: 'reconcile',
})
const CLASSIFICATIONS = new Set([
  'PERSONAL_DECISION', 'TECHNICAL', 'EFFECT_UNKNOWN',
  'THIRD_PARTY_WAIT', 'EXISTING_DECISION', 'UNCLASSIFIED',
])
const FORBIDDEN_PAYLOAD_KEYS = new Set([
  'authorization', 'headers', 'token', 'accesstoken', 'refreshtoken',
  'credential', 'credentials', 'password', 'secret', 'cookie', 'apikey',
  'idempotencykey', 'idempotency_key', 'idempotency-key', 'requestid',
  'requestdigest', 'principalid', 'callerprincipalid', 'ownerprincipalid',
  'host', 'hostname', 'url', 'baseurl', 'workflow_execute', 'toolexecute',
  'functioncall', 'governancechildreview', 'governancebinding',
  'governancechildinstanceid', 'governancebindingid', 'bindingid',
  'acceptancetransitionid', 'terminalEventId',
])
const BASIS_FIELDS = Object.freeze([
  'workflowStateVersion', 'decisionRevision', 'requestCommandId', 'decisionCohort',
])
const TIMEOUT = Symbol('owner-followup-timeout')

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(code, detail) {
  return detail === undefined ? { ok: false, code } : { ok: false, code, detail }
}

function sameUuid(left, right) {
  return isCanonicalUuid(left) && isCanonicalUuid(right) && left.toLowerCase() === right.toLowerCase()
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (plainObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function digestJson(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

function cloneJson(value) {
  try {
    const json = JSON.stringify(value)
    if (json === undefined) return { ok: false }
    return { ok: true, value: JSON.parse(json) }
  } catch {
    return { ok: false }
  }
}

function safeErrorCode(value, fallback = 'write_failed') {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : fallback
}

function normalizeBasis(basis) {
  if (!plainObject(basis)) return fail('invalid_suggestion', 'write suggestion requires basis')
  const keys = Object.keys(basis)
  if (keys.length !== BASIS_FIELDS.length || !BASIS_FIELDS.every((field) => Object.hasOwn(basis, field))) {
    return fail('invalid_suggestion', 'basis must contain exactly workflowStateVersion, decisionRevision, requestCommandId, decisionCohort')
  }
  if (!Number.isInteger(basis.workflowStateVersion) || basis.workflowStateVersion < 1) {
    return fail('invalid_suggestion', 'basis.workflowStateVersion must be a positive integer')
  }
  if (basis.decisionRevision !== null
    && !(Number.isInteger(basis.decisionRevision) && basis.decisionRevision >= 0)) {
    return fail('invalid_suggestion', 'basis.decisionRevision must be null or a non-negative integer')
  }
  if (typeof basis.requestCommandId !== 'string' || basis.requestCommandId === ''
    || basis.requestCommandId.length > 256) {
    return fail('invalid_suggestion', 'basis.requestCommandId is required')
  }
  const cohort = basis.decisionCohort
  if (cohort === undefined || cohort === null || cohort === ''
    || !(typeof cohort === 'string' || plainObject(cohort) || Array.isArray(cohort))) {
    return fail('invalid_suggestion', 'basis.decisionCohort is required')
  }
  const cloned = cloneJson(cohort)
  if (!cloned.ok) return fail('invalid_suggestion', 'basis.decisionCohort must be JSON data')
  return {
    ok: true,
    basis: Object.freeze({
      workflowStateVersion: basis.workflowStateVersion,
      decisionRevision: basis.decisionRevision,
      requestCommandId: basis.requestCommandId,
      decisionCohort: cloned.value,
    }),
  }
}

/**
 * Closed structured suggestion validation. Any operation outside the
 * CTR-OF-006 allow-list is a forbidden operation and stops the round.
 */
export function validateRunnerSuggestion(suggestion) {
  if (!plainObject(suggestion)) return fail('invalid_suggestion', 'suggestion must be an object')
  if (suggestion.kind === 'stop') {
    const keys = Object.keys(suggestion)
    if (!keys.every((key) => key === 'kind' || key === 'reason')) {
      return fail('invalid_suggestion', 'stop suggestion accepts only kind/reason')
    }
    if (suggestion.reason !== undefined
      && (typeof suggestion.reason !== 'string' || suggestion.reason.length > 128)) {
      return fail('invalid_suggestion', 'stop reason must be a bounded string')
    }
    return {
      ok: true,
      suggestion: Object.freeze({
        kind: 'stop',
        ...(suggestion.reason === undefined ? {} : { reason: suggestion.reason }),
      }),
    }
  }
  if (suggestion.kind === 'read') {
    const keys = Object.keys(suggestion)
    if (!keys.every((key) => key === 'kind' || key === 'operation')) {
      return fail('invalid_suggestion', 'read suggestion accepts only kind/operation')
    }
    if (typeof suggestion.operation !== 'string' || suggestion.operation === '') {
      return fail('invalid_suggestion', 'read suggestion requires an operation')
    }
    if (!READ_SET.has(suggestion.operation)) {
      return fail('forbidden_operation', `read operation ${suggestion.operation} is not allowed`)
    }
    return { ok: true, suggestion: Object.freeze({ kind: 'read', operation: suggestion.operation }) }
  }
  if (suggestion.kind === 'write') {
    const keys = Object.keys(suggestion)
    if (!keys.every((key) => ['kind', 'operation', 'payload', 'basis'].includes(key))) {
      return fail('invalid_suggestion', 'write suggestion accepts only kind/operation/payload/basis')
    }
    if (typeof suggestion.operation !== 'string' || suggestion.operation === '') {
      return fail('invalid_suggestion', 'write suggestion requires an operation')
    }
    if (!WRITE_SET.has(suggestion.operation)) {
      return fail('forbidden_operation', `write operation ${suggestion.operation} is not allowed`)
    }
    const basis = normalizeBasis(suggestion.basis)
    if (!basis.ok) return basis
    let payload
    if (suggestion.operation === 'reconcile') {
      if (suggestion.payload !== undefined
        && (!plainObject(suggestion.payload) || Object.keys(suggestion.payload).length > 0)) {
        return fail('invalid_suggestion', 'reconcile uses the original recorded request; payload must be absent or empty')
      }
      payload = undefined
    } else {
      if (!plainObject(suggestion.payload)) {
        return fail('invalid_suggestion', 'write suggestion requires a payload object')
      }
      const cloned = cloneJson(suggestion.payload)
      if (!cloned.ok) return fail('invalid_suggestion', 'write payload must be JSON data')
      payload = cloned.value
    }
    return {
      ok: true,
      suggestion: Object.freeze({
        kind: 'write',
        operation: suggestion.operation,
        ...(payload === undefined ? {} : { payload }),
        basis: basis.basis,
      }),
    }
  }
  const operation = typeof suggestion.operation === 'string' ? suggestion.operation : ''
  if (typeof suggestion.kind === 'string' || operation !== '') return fail('forbidden_operation', 'unsupported suggestion kind')
  return fail('invalid_suggestion', 'suggestion kind must be stop, read, or write')
}

function scanPayload(value, caseId, depth = 0) {
  if (depth > 16) return fail('invalid_suggestion', 'payload is too deeply nested')
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = scanPayload(item, caseId, depth + 1)
      if (!nested.ok) return nested
    }
    return { ok: true }
  }
  if (!plainObject(value)) return { ok: true }
  for (const [key, nested] of Object.entries(value)) {
    const lower = key.toLowerCase()
    if (FORBIDDEN_PAYLOAD_KEYS.has(lower)) {
      return fail(lower.includes('governance') ? 'forbidden_governance_path' : 'forbidden_argument', `payload field ${key} is not allowed`)
    }
    if (key === 'assistanceCaseId') {
      if (typeof nested !== 'string' || !sameUuid(nested, caseId)) return fail('cross_case_operation', 'payload references another case')
    }
    if (nested !== null && typeof nested === 'object') {
      const scanned = scanPayload(nested, caseId, depth + 1)
      if (!scanned.ok) return scanned
    }
  }
  return { ok: true }
}

function closedPayload(payload, allowedKeys, caseId) {
  if (!plainObject(payload)) return fail('invalid_suggestion', 'payload must be an object')
  const scanned = scanPayload(payload, caseId)
  if (!scanned.ok) return scanned
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.includes(key)) return fail('invalid_suggestion', `undeclared payload field ${key}`)
  }
  if (Object.hasOwn(payload, 'assistanceCaseId') && !sameUuid(payload.assistanceCaseId, caseId)) {
    return fail('cross_case_operation', 'payload references another case')
  }
  return { ok: true }
}

function validateMessagePayload(value, label, caseId) {
  if (!plainObject(value)) return fail('invalid_suggestion', `${label} must be an object`)
  const scanned = scanPayload(value, caseId)
  if (!scanned.ok) return scanned
  for (const key of Object.keys(value)) {
    if (key !== 'message' && key !== 'supportingPayload') {
      return fail('invalid_suggestion', `${label} has undeclared field ${key}`)
    }
  }
  if (typeof value.message !== 'string' || value.message.trim() === '' || value.message.length > 65_536) {
    return fail('invalid_suggestion', `${label}.message is required`)
  }
  if (value.supportingPayload !== undefined && !plainObject(value.supportingPayload)) {
    return fail('invalid_suggestion', `${label}.supportingPayload must be an object`)
  }
  return { ok: true }
}

function validateQuestionDraft(draft, caseId) {
  if (!plainObject(draft)) return fail('question_draft_required', 'PERSONAL_DECISION requires questionDraft')
  const scanned = scanPayload(draft, caseId)
  if (!scanned.ok) return scanned
  for (const key of Object.keys(draft)) {
    if (!['prompt', 'options', 'recipientDesignationRef'].includes(key)) {
      return fail('invalid_suggestion', `questionDraft has undeclared field ${key}`)
    }
  }
  if (typeof draft.prompt !== 'string' || draft.prompt.trim() === '') return fail('invalid_suggestion', 'questionDraft.prompt is required')
  if (!Array.isArray(draft.options) || draft.options.length === 0) return fail('invalid_suggestion', 'questionDraft.options is required')
  for (const option of draft.options) {
    if (!plainObject(option) || Object.keys(option).some((key) => !['optionId', 'label', 'consequence'].includes(key))
      || ['optionId', 'label', 'consequence'].some((key) => typeof option[key] !== 'string' || option[key].trim() === '')) {
      return fail('invalid_suggestion', 'questionDraft option must contain optionId/label/consequence')
    }
  }
  if (!isCanonicalUuid(draft.recipientDesignationRef)) {
    return fail('invalid_suggestion', 'questionDraft.recipientDesignationRef must be a UUID')
  }
  return { ok: true }
}

function hostWriteKey(packet, operation, basis) {
  const material = [
    'owner-followup-write.v1',
    ownerFollowupRequestId(packet),
    operation,
    basis.workflowStateVersion,
    basis.decisionRevision,
    basis.requestCommandId,
    canonicalJson(basis.decisionCohort),
  ]
  return createHash('sha256').update(JSON.stringify(material), 'utf8').digest('hex')
}

function prepareWrite(sug, packet, pendingWrite, requestIdFactory) {
  const op = sug.operation
  if (op === 'reconcile') {
    if (!pendingWrite) return fail('reconcile_without_pending_write')
    return {
      ok: true,
      prepared: {
        operation: 'reconcile',
        originalOperation: pendingWrite.operation,
        intentOperation: WRITE_INTENT_OPERATION.reconcile,
        key: pendingWrite.key,
        args: pendingWrite.args,
        payloadDigest: pendingWrite.payloadDigest,
      },
    }
  }
  const payload = sug.payload
  const basis = sug.basis
  const caseId = packet.assistanceCaseId
  if (op === 'classify') {
    const allowed = [
      'assistanceCaseId', 'expectedWorkflowStateVersion', 'expectedDecisionRevision',
      'classification', 'evidenceRefs', 'disposition', 'questionDraft',
    ]
    const closed = closedPayload(payload, allowed, caseId)
    if (!closed.ok) return closed
    if (payload.expectedWorkflowStateVersion !== basis.workflowStateVersion) {
      return fail('suggestion_basis_changed', 'classify expectedWorkflowStateVersion does not match basis')
    }
    if (payload.expectedDecisionRevision !== (basis.decisionRevision ?? 0)) {
      return fail('suggestion_basis_changed', 'classify expectedDecisionRevision does not match basis')
    }
    if (!CLASSIFICATIONS.has(payload.classification)) return fail('invalid_suggestion', 'invalid classification')
    if (!Array.isArray(payload.evidenceRefs)) return fail('invalid_suggestion', 'evidenceRefs must be an array')
    if (!Object.hasOwn(payload, 'disposition')) return fail('invalid_suggestion', 'disposition is required')
    if (payload.classification === 'PERSONAL_DECISION') {
      const draft = validateQuestionDraft(payload.questionDraft, caseId)
      if (!draft.ok) return draft
    } else if (payload.questionDraft !== undefined && payload.questionDraft !== null) {
      return fail('question_draft_forbidden', 'questionDraft is only allowed for PERSONAL_DECISION')
    }
    const args = {
      assistanceCaseId: caseId,
      expectedWorkflowStateVersion: payload.expectedWorkflowStateVersion,
      expectedDecisionRevision: payload.expectedDecisionRevision,
      classification: payload.classification,
      evidenceRefs: payload.evidenceRefs,
      disposition: payload.disposition,
      ...(payload.classification === 'PERSONAL_DECISION' ? { questionDraft: payload.questionDraft } : {}),
    }
    const key = hostWriteKey(packet, op, basis)
    return {
      ok: true,
      prepared: {
        operation: op, intentOperation: WRITE_INTENT_OPERATION[op], key, args,
        payloadDigest: digestJson(args),
      },
    }
  }
  if (op === 'custody') {
    const closed = closedPayload(payload, ['assistanceCaseId', 'decisionRevision', 'custodyState', 'receiptRef'], caseId)
    if (!closed.ok) return closed
    if (!(Number.isInteger(payload.decisionRevision) && payload.decisionRevision >= 1)
      || basis.decisionRevision === null || payload.decisionRevision !== basis.decisionRevision) {
      return fail('suggestion_basis_changed', 'custody decisionRevision must match the positive basis revision')
    }
    if (!['ACCEPTED', 'WAITING'].includes(payload.custodyState)) {
      return fail('invalid_suggestion', 'custodyState must be ACCEPTED or WAITING')
    }
    if (payload.receiptRef !== undefined
      && (typeof payload.receiptRef !== 'string' || payload.receiptRef.trim() === '' || payload.receiptRef.length > 2_048)) {
      return fail('invalid_suggestion', 'receiptRef must be a non-empty bounded string')
    }
    const requestId = requestIdFactory()
    if (!isCanonicalUuid(requestId)) return fail('host_key_invalid', 'host could not fix a canonical custody request id')
    const args = {
      assistanceCaseId: caseId,
      decisionRevision: payload.decisionRevision,
      requestId,
      custodyState: payload.custodyState,
      ...(payload.receiptRef === undefined ? {} : { receiptRef: payload.receiptRef }),
    }
    return {
      ok: true,
      prepared: {
        operation: op, intentOperation: WRITE_INTENT_OPERATION[op], key: requestId, args,
        payloadDigest: digestJson(args),
      },
    }
  }
  // resolve | escalate_to_human
  const field = op === 'resolve' ? 'resolution' : 'escalation'
  const closed = closedPayload(payload, ['assistanceCaseId', 'expectedWorkflowStateVersion', field], caseId)
  if (!closed.ok) return closed
  if (payload.expectedWorkflowStateVersion !== basis.workflowStateVersion) {
    return fail('suggestion_basis_changed', `${op} expectedWorkflowStateVersion does not match basis`)
  }
  const message = validateMessagePayload(payload[field], field, caseId)
  if (!message.ok) return message
  const args = {
    assistanceCaseId: caseId,
    expectedWorkflowStateVersion: payload.expectedWorkflowStateVersion,
    [field]: payload[field],
  }
  const key = hostWriteKey(packet, op, basis)
  return {
    ok: true,
    prepared: {
      operation: op, intentOperation: WRITE_INTENT_OPERATION[op], key, args,
      payloadDigest: digestJson(args),
    },
  }
}

function classifyWriteResponse(call, caseId) {
  if (!call.ok) return { kind: 'unknown', code: call.code }
  const value = call.value
  if (!plainObject(value)) return { kind: 'unknown', code: 'unverifiable_write_receipt' }
  if (value.ok === false) return { kind: 'rejected', code: safeErrorCode(value.error?.code) }
  if (value.ok !== true) return { kind: 'unknown', code: 'unverifiable_write_receipt' }
  const result = value.result
  if (!plainObject(result) || Object.keys(result).length === 0) {
    return { kind: 'unknown', code: 'unverifiable_write_receipt' }
  }
  if (result.assistanceCaseId !== undefined && !sameUuid(result.assistanceCaseId, caseId)) {
    return { kind: 'cross_case', code: 'cross_case_result' }
  }
  return { kind: 'committed', result }
}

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
  let latestDetail = null
  let latestRoutingRead = { fetched: false, value: undefined }

  function remainingMs() {
    return deadlineAtMs - clock()
  }

  async function bounded(fn) {
    if (typeof fn !== 'function') return fail('operation_unavailable')
    const remaining = remainingMs()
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
    events.push({ phase, kind: 'read', operation: 'detail', outcome: 'verified' })
    latestDetail = verified.detail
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
    if (operation === 'decision_routing') {
      latestRoutingRead = {
        fetched: true,
        value: call.ok ? call.value : { ok: false, code: call.code },
      }
    }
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

  function dispositionEnforcedFor(detail) {
    if (enforceDisposition === true) return true
    if (!plainObject(detail)) return false
    if (parseOwnerFollowupCohort(detail).ok) return true
    return Object.hasOwn(detail, 'ownerFollowupGap')
      && detail.ownerFollowupGap !== undefined && detail.ownerFollowupGap !== null
  }

  async function ensureRoutingReadForGate() {
    if (!latestRoutingRead.fetched) {
      const method = io.readDecisionRouting
      if (typeof method !== 'function') {
        latestRoutingRead = {
          fetched: true,
          value: { ok: false, code: 'decision_routing_unavailable' },
        }
      } else {
        const call = await bounded(() => method({ assistanceCaseId: packet.assistanceCaseId }))
        latestRoutingRead = {
          fetched: true,
          value: call.ok ? call.value : { ok: false, code: call.code },
        }
        events.push({
          phase: 'pre_write', kind: 'read', operation: 'decision_routing',
          outcome: call.ok ? 'verified' : 'failed',
          ...(call.ok ? {} : { code: call.code }),
        })
      }
    }
    return latestRoutingRead.value
  }

  async function evaluateDispositionGateForWrite(sug, detail) {
    if (sug.operation === 'reconcile') return { ok: true }
    if (!dispositionEnforcedFor(detail)) return null
    const parsedCohort = parseOwnerFollowupCohort(detail)
    let routingRead
    if (parsedCohort.ok && parsedCohort.cohort === 'MANAGED'
      && ['custody', 'resolve', 'escalate_to_human'].includes(sug.operation)) {
      routingRead = await ensureRoutingReadForGate()
    }
    const evaluated = await bounded(() => evaluateOwnerFollowupAction({
      action: sug.operation,
      detail,
      routingRead,
      payload: sug.payload,
      escalation: plainObject(sug.payload) ? sug.payload.escalation : undefined,
      retestGate,
      nowMs: clock(),
    }))
    if (!evaluated.ok) return { ok: false, code: evaluated.code, extra: {} }
    const outcome = evaluated.value
    if (!plainObject(outcome)) return { ok: false, code: 'disposition_unverifiable', extra: {} }
    if (outcome.ok !== true) {
      const extra = {}
      if (outcome.handoff !== undefined) extra.handoff = outcome.handoff
      if (outcome.unclosed === true) extra.unclosed = true
      if (outcome.attributionGovernanceItem !== undefined) {
        extra.attributionGovernanceItem = outcome.attributionGovernanceItem
      }
      if (outcome.originalPath === true) extra.originalPath = true
      if (outcome.notFound === true) extra.notFound = true
      if (outcome.blockers !== undefined) extra.blockers = outcome.blockers
      if (outcome.knownPriorOperationRef !== undefined) {
        extra.knownPriorOperationRef = outcome.knownPriorOperationRef
      }
      return {
        ok: false,
        code: typeof outcome.code === 'string' && outcome.code !== '' ? outcome.code : 'disposition_rejected',
        extra,
      }
    }
    return { ok: true, result: outcome }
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

    const writerName = WRITER_METHOD[operation]
    const writer = io[writerName]
    if (typeof writer !== 'function') {
      events.push({ step, kind: 'write', operation, outcome: 'failed', code: 'operation_unavailable' })
      return fail('operation_unavailable')
    }
    const context = { idempotencyKey: preparedWrite.key }
    const call = await bounded(() => {
      if (operation === 'reconcile') {
        return writer({
          operation: preparedWrite.originalOperation,
          key: preparedWrite.key,
          args: preparedWrite.args,
        }, context)
      }
      return writer(preparedWrite.args, context)
    })
    const outcome = classifyWriteResponse(call, packet.assistanceCaseId)
    // A submitted write may advance the latest routing/decision revision.
    latestRoutingRead = { fetched: false, value: undefined }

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
      const recorded = storeOutcome(await bounded(() => store.recordResult(requestId, { outcome: 'FAILED', code: outcome.code })))
      if (!recorded.ok) return fail('result_record_failed')
      events.push({ step, kind: 'write', operation, outcome: 'rejected', code: outcome.code })
      return { ...fail('write_rejected'), errorCode: outcome.code }
    }
    if (outcome.kind === 'unknown' || outcome.kind === 'cross_case') {
      const recorded = storeOutcome(await bounded(() => store.recordResult(requestId, { outcome: 'UNKNOWN', code: outcome.code })))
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
      return { ok: true }
    }
    const ref = {
      kind: 'write',
      ref: `${operation}-${preparedWrite.key}`.slice(0, 128),
      digest: digestJson(outcome.result),
    }
    const recorded = storeOutcome(await bounded(() => store.recordResult(requestId, { outcome: 'COMMITTED', ref })))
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
