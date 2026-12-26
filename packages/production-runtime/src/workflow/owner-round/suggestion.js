/** Closed suggestion grammar, untrusted argument checks and host-owned write keys. */
import { createHash } from 'node:crypto'
import { isCanonicalUuid, ownerFollowupRequestId } from '../owner-assistance-followup-contract.js'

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
export function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function fail(code, detail) {
  return detail === undefined ? { ok: false, code } : { ok: false, code, detail }
}

export function sameUuid(left, right) {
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

export function digestJson(value) {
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

export function safeErrorCode(value, fallback = 'write_failed') {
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

export function prepareWrite(sug, packet, pendingWrite, requestIdFactory) {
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
