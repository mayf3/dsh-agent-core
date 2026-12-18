/**
 * AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1 CTR-OF-007 — cohort disposition,
 * routing/custody evidence, owner-followup gaps and handoff binding, and the
 * bounded MANAGED personal-decision escalation rules.
 *
 * Pure policy only: no I/O, no credential handling, no signing, no answering,
 * no governance-system creation and no history rewriting. The authoritative
 * Svc detail / latest routing / custody / obligation facts remain the sole
 * sources; this module only decides whether the restricted follow-up channel
 * may act and what facts must be bound for the next legal check.
 */

import { isCanonicalUuid, isRfc3339 } from './owner-assistance-followup-contract.js'

export const OWNER_FOLLOWUP_COHORTS = Object.freeze({
  MANAGED: 'MANAGED',
  LEGACY: 'LEGACY',
  UNKNOWN: 'UNKNOWN',
})

export const OWNER_FOLLOWUP_CLASSIFICATIONS = Object.freeze([
  'PERSONAL_DECISION',
  'TECHNICAL',
  'EFFECT_UNKNOWN',
  'THIRD_PARTY_WAIT',
  'EXISTING_DECISION',
  'UNCLASSIFIED',
])

export const OWNER_FOLLOWUP_GAP_KINDS = Object.freeze([
  'NO_DISPOSITION',
  'DELIVERY_UNKNOWN',
  'AUTHORITY_MISSING',
  'SOURCE_UNVERIFIED',
])

export const OWNER_FOLLOWUP_GAP_NEXT_ACTIONS = Object.freeze([
  'RECONCILE',
  'RESTORE_AUTHORITY',
  'REVIEW_OR_BIND',
])

export const OWNER_FOLLOWUP_GAP_MISSING_EVIDENCE = Object.freeze({
  NO_DISPOSITION: 'decision_disposition',
  DELIVERY_UNKNOWN: 'delivery_outcome',
  AUTHORITY_MISSING: 'owner_authority',
  SOURCE_UNVERIFIED: 'source_verification',
})

export const OWNER_FOLLOWUP_NEXT_LEGAL_CHECKS = Object.freeze({
  RECONCILE: Object.freeze({
    action: 'RECONCILE',
    target: 'svc_case_obligation',
    summary: 'reconcile_known_prior_operation',
  }),
  RESTORE_AUTHORITY: Object.freeze({
    action: 'RESTORE_AUTHORITY',
    target: 'svc_case_obligation',
    summary: 'restore_owner_authority',
  }),
  REVIEW_OR_BIND: Object.freeze({
    action: 'REVIEW_OR_BIND',
    target: 'svc_case_obligation',
    summary: 'review_source_or_bind_existing_governance',
  }),
})

export const FORBIDDEN_AUTO_ESCALATION_TRIGGERS = Object.freeze([
  'TIMER',
  'TIME_ELAPSED',
  'TIME_LIMIT',
  'ROUND_DEADLINE',
  'DEADLINE',
  'NO_ACCEPTANCE',
  'NO_CUSTODY',
  'UNCLAIMED',
  'UNACCEPTED',
  'NO_ONE_ACCEPTED',
  'MODEL_LIMIT',
  'MODEL_CAPABILITY',
  'MODEL_CAPABILITY_LIMIT',
  'CAPABILITY_MISSING',
  'LOST_HISTORY',
  'HISTORY_LOST',
  'HISTORY_UNAVAILABLE',
  'EXECUTION_LOST',
  'EVICTED',
  'MISSING_RECORD',
  'NO_RECORD',
])

const COHORT_SET = new Set(Object.values(OWNER_FOLLOWUP_COHORTS))
const CLASSIFICATION_SET = new Set(OWNER_FOLLOWUP_CLASSIFICATIONS)
const GAP_KIND_SET = new Set(OWNER_FOLLOWUP_GAP_KINDS)
const GAP_NEXT_ACTION_SET = new Set(OWNER_FOLLOWUP_GAP_NEXT_ACTIONS)
const TECHNICAL_LIKE = new Set(['TECHNICAL', 'EFFECT_UNKNOWN'])
const FORBIDDEN_TRIGGER_SET = new Set(FORBIDDEN_AUTO_ESCALATION_TRIGGERS)
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

const FORBIDDEN_PROOF_KEYS = new Set([
  'originaloperationref', 'originaloperationid', 'originalattemptref',
  'attemptref', 'originalreceiptref', 'originalexecutionref',
  'originalexecutionproof', 'businessexecutionproof', 'businessexecutionref',
  'businessreceiptref', 'executionreceiptref', 'operationreceiptref',
  'effectproof', 'effectproofref', 'provesoriginalexecution',
  'isoriginalexecution', 'originalbusinessexecution', 'originalexecutionreceipt',
  'originalbusinessreceipt', 'businessreceipt', 'executionproof',
  'originaleffectreceipt', 'originaleffectproof', 'externaleffectref',
])

const FORBIDDEN_PROOF_BOOLEAN_KEYS = new Set([
  'provesoriginalexecution', 'isoriginalexecution', 'originalbusinessexecution',
  'originalexecutionproof', 'businessexecutionproof', 'claimsoriginalexecution',
])

const FORBIDDEN_PROOF_VALUES = new Set([
  'ORIGINAL_EXECUTION', 'ORIGINAL_BUSINESS_EXECUTION', 'BUSINESS_EXECUTION',
  'BUSINESS_EXECUTION_PROOF', 'ORIGINAL_RECEIPT', 'BUSINESS_RECEIPT',
  'EXECUTION_RECEIPT', 'ORIGINAL_OPERATION_PROOF', 'ORIGINAL_ATTEMPT',
  'ORIGINAL_EXECUTION_PROOF',
])

const PROOF_VALUE_KEYS = new Set([
  'kind', 'type', 'referencekind', 'proofkind', 'source', 'sourcetype',
  'proofsource', 'mode', 'role',
])

const FORBIDDEN_GOVERNANCE_KEYS = new Set([
  'newgovernancesystem', 'creategovernance', 'createnewgovernance',
  'governancesystem', 'governancesystemid', 'genericgovernance',
  'newgovernance', 'genericgovernancesystem', 'newgovernanceitem',
  'creategenericgovernancesystem', 'newcase', 'newcaseid',
])

const ALLOWED_QUESTION_DRAFT_KEYS = new Set(['prompt', 'options', 'recipientDesignationRef'])
const FORBIDDEN_ESCALATION_KEYS = new Set([
  'answer', 'answers', 'selectedoption', 'selectedoptions', 'humananswer',
  'response', 'humanresponse', 'signature', 'signedevidence', 'issueevidence',
  'authorization', 'sourceauthority', 'independentauthority', 'principalid',
  'recipientprincipalid', 'designatedrecipient', 'recipientdesignation',
  'governancechildreview', 'workflowexecute', 'toolexecute', 'credentials',
  'credential', 'token', 'secret', 'password', 'authorizationheader',
])

const INACTIVE_RECIPIENT_STATUSES = new Set([
  'INACTIVE', 'REVOKED', 'EXPIRED', 'DISABLED', 'DELETED', 'CANCELLED', 'CANCELED',
])

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(code, detail, extra = {}) {
  return { ok: false, code, ...(detail === undefined ? {} : { detail }), ...extra }
}

function sameUuid(left, right) {
  return isCanonicalUuid(left) && isCanonicalUuid(right) && left.toLowerCase() === right.toLowerCase()
}

function canonicalUuid(value) {
  return isCanonicalUuid(value) ? value.toLowerCase() : undefined
}

function cloneJsonValue(value) {
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return { ok: false }
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

function isNonEmptyString(value, maxLength = 65_536) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maxLength
}

function isBoundedRef(value) {
  return typeof value === 'string' && SAFE_REF_RE.test(value)
}

// ── cohort parsing ──────────────────────────────────────────────────────────

function normalizeSingleCohortToken(raw) {
  if (raw === undefined || raw === null) return fail('cohort_missing', 'decisionCohort is required')
  if (typeof raw === 'string') {
    const token = raw.trim()
    if (token === '') return fail('cohort_missing', 'decisionCohort is empty')
    const upper = token.toUpperCase()
    if (COHORT_SET.has(upper)) {
      return { ok: true, cohort: upper, explicit: true, raw }
    }
    return fail('cohort_unrecognized', 'decisionCohort is not an explicit MANAGED, LEGACY or UNKNOWN value')
  }
  if (plainObject(raw)) {
    const fields = ['cohort', 'kind', 'classification', 'type', 'value', 'state']
    const tokens = []
    for (const field of fields) {
      if (!Object.hasOwn(raw, field)) continue
      const value = raw[field]
      if (value === undefined || value === null || value === '') continue
      if (typeof value !== 'string') {
        return fail('cohort_invalid', `decisionCohort.${field} must be a string`)
      }
      const upper = value.trim().toUpperCase()
      if (upper === '') continue
      if (!COHORT_SET.has(upper)) {
        return fail('cohort_unrecognized', 'decisionCohort is not an explicit MANAGED, LEGACY or UNKNOWN value')
      }
      tokens.push(upper)
    }
    if (tokens.length === 0) return fail('cohort_missing', 'decisionCohort carries no explicit cohort token')
    if (new Set(tokens).size > 1) {
      return fail('cohort_ambiguous', 'decisionCohort carries conflicting cohort tokens')
    }
    return { ok: true, cohort: tokens[0], explicit: true, raw }
  }
  return fail('cohort_invalid', 'decisionCohort must be a string or structured cohort object')
}

/**
 * Normalize a raw cohort value. A missing/empty field is NEVER turned into
 * explicit UNKNOWN; an opaque value such as an arbitrary M5 label is not
 * treated as MANAGED/LEGACY/UNKNOWN either.
 */
export function normalizeOwnerFollowupCohort(raw) {
  return normalizeSingleCohortToken(raw)
}

/**
 * Read the cohort from authoritative detail. Missing field, malformed value
 * and unrecognized labels are distinct from an explicit UNKNOWN birth.
 */
export function parseOwnerFollowupCohort(detail) {
  if (typeof detail === 'string') return normalizeSingleCohortToken(detail)
  if (!plainObject(detail)) return fail('cohort_missing', 'detail is required to read decisionCohort')
  if (!Object.hasOwn(detail, 'decisionCohort')) {
    return fail('cohort_missing', 'decisionCohort is required')
  }
  return normalizeSingleCohortToken(detail.decisionCohort)
}

function resolveCohort(detail, cohort) {
  if (cohort === undefined) return parseOwnerFollowupCohort(detail)
  if (typeof cohort === 'string') return normalizeSingleCohortToken(cohort)
  if (plainObject(cohort) && typeof cohort.cohort === 'string') {
    const normalized = normalizeSingleCohortToken(cohort.cohort)
    if (normalized.ok) return normalized
  }
  return normalizeSingleCohortToken(cohort)
}

// ── ownerFollowupGap parsing ────────────────────────────────────────────────

function scanForbiddenKeys(value, forbiddenKeys, depth = 0) {
  if (depth > 12) return { ok: false, code: 'value_too_deep' }
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = scanForbiddenKeys(item, forbiddenKeys, depth + 1)
      if (!nested.ok) return nested
    }
    return { ok: true }
  }
  if (!plainObject(value)) return { ok: true }
  for (const [key, nested] of Object.entries(value)) {
    if (forbiddenKeys.has(key.toLowerCase())) return { ok: false, key }
    if (nested !== null && typeof nested === 'object') {
      const scanned = scanForbiddenKeys(nested, forbiddenKeys, depth + 1)
      if (!scanned.ok) return scanned
    }
  }
  return { ok: true }
}

/**
 * Parse the optional sibling `ownerFollowupGap` locator. It is only a
 * locating signal, never an authority, receipt or permission to create a new
 * generic governance system.
 */
export function parseOwnerFollowupGap(value) {
  if (value === undefined || value === null) return { ok: true, present: false }
  if (!plainObject(value)) {
    return fail('owner_followup_gap_invalid', 'ownerFollowupGap must be an object')
  }
  const governance = scanForbiddenKeys(value, FORBIDDEN_GOVERNANCE_KEYS)
  if (!governance.ok) {
    return fail('generic_governance_forbidden', 'ownerFollowupGap cannot create a new generic governance system')
  }
  if (typeof value.kind !== 'string' || !GAP_KIND_SET.has(value.kind)) {
    return fail('owner_followup_gap_kind_invalid', 'ownerFollowupGap.kind must be NO_DISPOSITION, DELIVERY_UNKNOWN, AUTHORITY_MISSING or SOURCE_UNVERIFIED')
  }
  if (typeof value.nextAction !== 'string' || !GAP_NEXT_ACTION_SET.has(value.nextAction)) {
    return fail('owner_followup_gap_next_action_invalid', 'ownerFollowupGap.nextAction must be RECONCILE, RESTORE_AUTHORITY or REVIEW_OR_BIND')
  }
  if (value.assistanceCaseId !== undefined && !isCanonicalUuid(value.assistanceCaseId)) {
    return fail('owner_followup_gap_invalid', 'ownerFollowupGap.assistanceCaseId must be a UUID')
  }
  if (value.ownerPrincipalId !== undefined && !isCanonicalUuid(value.ownerPrincipalId)) {
    return fail('owner_followup_gap_invalid', 'ownerFollowupGap.ownerPrincipalId must be a UUID')
  }
  if (value.nodeVisitId !== undefined && !isCanonicalUuid(value.nodeVisitId)) {
    return fail('owner_followup_gap_invalid', 'ownerFollowupGap.nodeVisitId must be a UUID')
  }
  if (value.deadlineAt !== undefined && !isRfc3339(value.deadlineAt)) {
    return fail('owner_followup_gap_invalid', 'ownerFollowupGap.deadlineAt must be RFC3339')
  }
  const cloned = cloneJsonValue(value)
  if (!cloned.ok) return fail('owner_followup_gap_invalid', 'ownerFollowupGap must be JSON data')
  return { ok: true, present: true, gap: cloned.value }
}

// ── decision routing / disposition reference ────────────────────────────────

export function isDecisionRoutingNotFound(value) {
  if (typeof value === 'string') return value === 'decision_routing_not_found'
  if (!plainObject(value)) return false
  if (value.code === 'decision_routing_not_found') return true
  if (value.error?.code === 'decision_routing_not_found') return true
  if (value.result?.code === 'decision_routing_not_found') return true
  if (value.result?.error?.code === 'decision_routing_not_found') return true
  return false
}

function hasRoutingProjectionFields(value, depth = 0) {
  if (depth > 4 || !plainObject(value)) return false
  if (value.classification !== undefined || value.disposition !== undefined
    || value.decisionRevision !== undefined || value.revision !== undefined) return true
  if (plainObject(value.routing) && hasRoutingProjectionFields(value.routing, depth + 1)) return true
  if (plainObject(value.result) && hasRoutingProjectionFields(value.result, depth + 1)) return true
  return false
}

function isExplicitRoutingNotFound(value) {
  if (typeof value === 'string') return value === 'decision_routing_not_found'
  if (!isDecisionRoutingNotFound(value)) return false
  return !hasRoutingProjectionFields(value)
}

function routingErrorCode(value) {
  if (!plainObject(value)) return undefined
  const candidates = [
    value.error?.code,
    plainObject(value.result) ? value.result.error?.code : undefined,
    value.result?.code,
    value.code,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return undefined
}

function routingNotFoundResult() {
  return { ok: true, applicable: true, routed: false, notFound: true, code: 'decision_routing_not_found' }
}

function findProofImpersonation(value, depth = 0) {
  if (depth > 12) return 'depth_limit'
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = findProofImpersonation(item, depth + 1)
      if (nested !== undefined) return nested
    }
    return undefined
  }
  if (!plainObject(value)) return undefined
  for (const [key, nested] of Object.entries(value)) {
    const lower = key.toLowerCase()
    if (FORBIDDEN_PROOF_KEYS.has(lower)) return key
    if (FORBIDDEN_PROOF_BOOLEAN_KEYS.has(lower) && nested === true) return key
    if (PROOF_VALUE_KEYS.has(lower) && typeof nested === 'string'
      && FORBIDDEN_PROOF_VALUES.has(nested.trim().toUpperCase())) {
      return `${key}=${nested}`
    }
    if (nested !== null && typeof nested === 'object') {
      const found = findProofImpersonation(nested, depth + 1)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/**
 * A technical or effect-unknown disposition references the current case and
 * the Svc assistance `requestCommandId`; it must not present that assistance
 * command id (or any other field) as proof of original business execution.
 */
export function validateOwnerFollowupDispositionReference({ classification, disposition, detail } = {}) {
  if (!plainObject(detail) || !isCanonicalUuid(detail.assistanceCaseId)) {
    return fail('detail_case_missing', 'authoritative detail case is required')
  }
  if (!CLASSIFICATION_SET.has(classification)) {
    return fail('classification_invalid', 'classification is not a declared decision classification')
  }
  if (disposition === undefined) return fail('disposition_missing', 'disposition is required')
  if (disposition === null && TECHNICAL_LIKE.has(classification)) {
    return fail('disposition_reference_invalid', 'technical/effect-unknown disposition must be an object')
  }
  if (plainObject(disposition)) {
    if (Object.hasOwn(disposition, 'assistanceCaseId')
      && !sameUuid(disposition.assistanceCaseId, detail.assistanceCaseId)) {
      return fail('cross_case_disposition', 'disposition references another assistance case')
    }
    if (Object.hasOwn(disposition, 'requestCommandId')) {
      if (!isNonEmptyString(detail.requestCommandId, 256)) {
        return fail('detail_request_command_missing', 'authoritative requestCommandId is required')
      }
      if (disposition.requestCommandId !== detail.requestCommandId) {
        return fail('disposition_request_command_mismatch', 'disposition requestCommandId does not match the current Svc requestCommandId')
      }
    }
    const impersonation = findProofImpersonation(disposition)
    if (impersonation !== undefined) {
      return fail('disposition_impersonates_original_execution', `disposition field ${impersonation} claims original business execution proof`)
    }
  }
  if (TECHNICAL_LIKE.has(classification)) {
    if (!plainObject(disposition)) {
      return fail('disposition_reference_invalid', 'technical/effect-unknown disposition must be an object')
    }
    if (!sameUuid(disposition.assistanceCaseId, detail.assistanceCaseId)) {
      return fail('disposition_case_reference_missing', 'technical/effect-unknown disposition must reference the current assistanceCaseId')
    }
    if (!isNonEmptyString(detail.requestCommandId, 256)
      || disposition.requestCommandId !== detail.requestCommandId) {
      return fail('disposition_request_command_missing', 'technical/effect-unknown disposition must reference the current Svc requestCommandId')
    }
  }
  return { ok: true, classification, disposition }
}

function validateRoutingProjection(routing, detail) {
  if (!plainObject(routing) || Object.keys(routing).length === 0) {
    return fail('decision_routing_unverifiable', 'routing projection is empty or not an object')
  }
  if (Object.hasOwn(routing, 'assistanceCaseId')
    && !sameUuid(routing.assistanceCaseId, detail.assistanceCaseId)) {
    return fail('decision_routing_case_mismatch', 'routing references another assistance case')
  }
  if (routing.workflowStateVersion !== undefined || routing.stateVersion !== undefined) {
    const version = routing.workflowStateVersion ?? routing.stateVersion
    if (!Number.isInteger(version) || version < 1) {
      return fail('decision_routing_version_invalid', 'routing workflowStateVersion must be a positive integer')
    }
    if (Number.isInteger(detail.workflowStateVersion) && version !== detail.workflowStateVersion) {
      return fail('decision_routing_version_mismatch', 'routing workflowStateVersion does not match the current detail')
    }
  }
  const revision = routing.decisionRevision ?? routing.revision
  if (!Number.isInteger(revision) || revision < 0) {
    return fail('decision_routing_revision_missing', 'routing decisionRevision must be a non-negative integer')
  }
  if (Number.isInteger(detail.decisionRevision) && revision !== detail.decisionRevision) {
    return fail('decision_routing_revision_mismatch', 'routing decisionRevision does not match the current detail')
  }
  if (typeof routing.classification !== 'string' || !CLASSIFICATION_SET.has(routing.classification)) {
    return fail('decision_routing_classification_invalid', 'routing classification is missing or invalid')
  }
  if (!Object.hasOwn(routing, 'disposition') || routing.disposition === undefined) {
    return fail('decision_routing_disposition_missing', 'routing disposition is required')
  }
  if (routing.evidenceRefs !== undefined && !Array.isArray(routing.evidenceRefs)) {
    return fail('decision_routing_evidence_invalid', 'routing evidenceRefs must be an array')
  }
  const disposition = validateOwnerFollowupDispositionReference({
    classification: routing.classification,
    disposition: routing.disposition,
    detail,
  })
  if (!disposition.ok) return disposition
  return {
    ok: true,
    routing: Object.freeze({
      assistanceCaseId: routing.assistanceCaseId === undefined ? undefined : routing.assistanceCaseId.toLowerCase(),
      workflowStateVersion: routing.workflowStateVersion ?? routing.stateVersion,
      decisionRevision: revision,
      classification: routing.classification,
      disposition: cloneJsonValue(routing.disposition).ok ? cloneJsonValue(routing.disposition).value : routing.disposition,
      ...(routing.evidenceRefs === undefined ? {} : { evidenceRefs: routing.evidenceRefs }),
      ...(routing.questionDraft === undefined ? {} : { questionDraft: routing.questionDraft }),
      ...(routing.recipientDesignation === undefined ? {} : { recipientDesignation: routing.recipientDesignation }),
      ...(routing.custody === undefined ? {} : { custody: routing.custody }),
    }),
  }
}

export function normalizeDecisionRoutingRead(routingRead, detail) {
  if (!plainObject(detail)) return fail('invalid_arguments', 'authoritative detail is required')
  if (routingRead === undefined || routingRead === null) {
    return fail('decision_routing_unavailable', 'latest decision routing was not read')
  }
  if (!plainObject(routingRead)) {
    return fail('decision_routing_unverifiable', 'decision routing read result is not an object')
  }
  if (routingRead.ok === false) {
    if (isExplicitRoutingNotFound(routingRead)) return routingNotFoundResult()
    return fail(routingErrorCode(routingRead) ?? 'decision_routing_failed', 'latest decision routing read failed')
  }
  if (routingRead.ok !== undefined && routingRead.ok !== true) {
    return fail('decision_routing_unverifiable', 'decision routing read did not report success or an explicit not-found')
  }
  let result
  if (routingRead.ok === true) {
    if (routingRead.result !== undefined) result = routingRead.result
    else if (Object.hasOwn(routingRead, 'classification') || Object.hasOwn(routingRead, 'disposition')) result = routingRead
    else if (isExplicitRoutingNotFound(routingRead)) return routingNotFoundResult()
    else return fail('decision_routing_unverifiable', 'decision routing result is not an object')
  } else {
    result = routingRead
  }
  if (!plainObject(result)) {
    if (isExplicitRoutingNotFound(result)) return routingNotFoundResult()
    return fail('decision_routing_unverifiable', 'decision routing result is not an object')
  }
  if (isExplicitRoutingNotFound(result)) return routingNotFoundResult()
  if (plainObject(result.routing)) {
    if (result.classification !== undefined) {
      return fail('decision_routing_unverifiable', 'decision routing result mixes wrapper and projection fields')
    }
    result = result.routing
  } else if (plainObject(result.decisionRouting)) {
    if (result.classification !== undefined) {
      return fail('decision_routing_unverifiable', 'decision routing result mixes wrapper and projection fields')
    }
    result = result.decisionRouting
  } else if ((result.ok === false || plainObject(result.error)) && result.classification === undefined) {
    const code = routingErrorCode(result) ?? 'decision_routing_failed'
    if (code === 'decision_routing_not_found') return routingNotFoundResult()
    return fail(code, 'decision routing result carries an error')
  }
  if (!plainObject(result)) {
    return fail('decision_routing_unverifiable', 'decision routing result is not an object')
  }
  if (Object.keys(result).length === 0) {
    return fail('decision_routing_unverifiable', 'decision routing result is empty')
  }
  const validated = validateRoutingProjection(result, detail)
  if (!validated.ok) return validated
  return { ok: true, applicable: true, routed: true, routing: validated.routing }
}

export function evaluateOwnerFollowupRouting({ detail, cohort, routingRead } = {}) {
  const resolved = resolveCohort(detail, cohort)
  if (!resolved.ok) return resolved
  if (resolved.cohort !== OWNER_FOLLOWUP_COHORTS.MANAGED) {
    return { ok: true, cohort: resolved.cohort, applicable: false, routed: false }
  }
  const normalized = normalizeDecisionRoutingRead(routingRead, detail)
  if (!normalized.ok) return normalized
  return { ...normalized, cohort: resolved.cohort }
}

/**
 * Normalize a routing value that an action caller may supply directly (a
 * validated projection, an `evaluateOwnerFollowupRouting` result or a raw
 * routing readback). Directly injected routing is never trusted without the
 * same projection/revision/case checks as a fresh read.
 */
function normalizeActionRouting({ detail, routing, routingRead }) {
  if (routing === undefined || routing === null) {
    return evaluateOwnerFollowupRouting({ detail, cohort: OWNER_FOLLOWUP_COHORTS.MANAGED, routingRead })
  }
  if (!plainObject(routing)) {
    return fail('decision_routing_unverifiable', 'routing projection must be an object')
  }
  if (routing.ok === false) return normalizeDecisionRoutingRead(routing, detail)
  if (routing.routed === false) {
    if (routing.notFound === true || routing.code === 'decision_routing_not_found') {
      return routingNotFoundResult()
    }
    return { ok: true, applicable: true, routed: false, notFound: false }
  }
  if (routing.ok === true) return normalizeDecisionRoutingRead(routing, detail)
  let projection = routing
  if (routing.routed === true) {
    projection = plainObject(routing.routing) ? routing.routing : routing
  } else if (plainObject(routing.routing)) {
    projection = routing.routing
  } else if (plainObject(routing.decisionRouting)) {
    projection = routing.decisionRouting
  }
  if (Object.keys(projection).length === 0) {
    return fail('decision_routing_unverifiable', 'routing projection is empty')
  }
  const validated = validateRoutingProjection(projection, detail)
  if (!validated.ok) return validated
  return { ok: true, applicable: true, routed: true, routing: validated.routing, cohort: OWNER_FOLLOWUP_COHORTS.MANAGED }
}

// ── custody evidence ────────────────────────────────────────────────────────

function pickReceiptRef(custody) {
  if (isNonEmptyString(custody.receiptRef, 2_048)) return custody.receiptRef
  if (isNonEmptyString(custody.receiptId, 2_048)) return custody.receiptId
  if (plainObject(custody.receipt)) {
    if (isNonEmptyString(custody.receipt.ref, 2_048)) return custody.receipt.ref
    if (isNonEmptyString(custody.receipt.receiptRef, 2_048)) return custody.receipt.receiptRef
  }
  return undefined
}

function collectCustodyHolders(custody) {
  const holders = []
  const pushValue = (value, label) => {
    if (value === undefined || value === null) return { ok: true }
    let candidate
    if (typeof value === 'string') candidate = canonicalUuid(value)
    else if (plainObject(value)) {
      const id = value.principalId ?? value.ownerPrincipalId ?? value.actorPrincipalId
      candidate = canonicalUuid(id)
    }
    if (candidate === undefined) {
      return fail('custody_evidence_incomplete', `custody holder ${label} is not a canonical principal UUID`)
    }
    holders.push(candidate)
    return { ok: true }
  }
  for (const field of [
    'holderPrincipalId', 'custodianPrincipalId', 'acceptedByPrincipalId',
    'actorPrincipalId', 'ownerPrincipalId',
  ]) {
    const checked = pushValue(custody[field], field)
    if (!checked.ok) return checked
  }
  for (const field of ['holder', 'custodian', 'acceptedBy']) {
    const checked = pushValue(custody[field], field)
    if (!checked.ok) return checked
  }
  return { ok: true, holders }
}

/**
 * Verify the real custody holder, ACCEPTED state and receipt before an
 * automatic technical resolution. A WAITING label or a missing receipt is
 * never proof that the authorized Owner accepted the routing task.
 */
export function evaluateOwnerFollowupCustody({ detail, routing } = {}) {
  if (!plainObject(detail)) return fail('invalid_arguments', 'authoritative detail is required')
  const candidates = [
    routing?.custody,
    detail.custody,
    detail.custodyFacts,
    detail.ownerFollowup?.custody,
  ]
  let custody = candidates.find((entry) => plainObject(entry) && Object.keys(entry).length > 0)
  if (custody === undefined) {
    const flat = {}
    for (const field of [
      'custodyState', 'custodyRevision', 'decisionRevision', 'custodyHolderPrincipalId',
      'holderPrincipalId', 'custodyReceiptRef', 'receiptRef', 'custodyAssistanceCaseId',
      'assistanceCaseId', 'acceptedByPrincipalId',
    ]) {
      if (routing && Object.hasOwn(routing, field)) flat[field] = routing[field]
      else if (Object.hasOwn(detail, field)) flat[field] = detail[field]
    }
    if (Object.keys(flat).length > 0) custody = flat
  }
  if (!plainObject(custody)) {
    return fail('custody_evidence_incomplete', 'custody proof is required before automatic technical resolution')
  }
  if (custody.assistanceCaseId !== undefined && !sameUuid(custody.assistanceCaseId, detail.assistanceCaseId)) {
    return fail('custody_conflict', 'custody evidence references another assistance case')
  }
  if (custody.custodyAssistanceCaseId !== undefined
    && !sameUuid(custody.custodyAssistanceCaseId, detail.assistanceCaseId)) {
    return fail('custody_conflict', 'custody evidence references another assistance case')
  }
  const expectedRevision = Number.isInteger(detail.decisionRevision) ? detail.decisionRevision
    : (Number.isInteger(routing?.decisionRevision) ? routing.decisionRevision : undefined)
  const revision = custody.decisionRevision ?? custody.custodyRevision
  if (!Number.isInteger(revision) || revision < 1 || (expectedRevision !== undefined && revision !== expectedRevision)) {
    return fail('custody_evidence_incomplete', 'custody evidence must carry the current positive decisionRevision')
  }
  const stateValues = []
  for (const field of ['custodyState', 'state', 'status']) {
    if (custody[field] === undefined || custody[field] === null || custody[field] === '') continue
    if (typeof custody[field] !== 'string') {
      return fail('invalid_custody_state', 'custody state must be a string')
    }
    stateValues.push(custody[field].trim().toUpperCase())
  }
  if (stateValues.length === 0) {
    return fail('invalid_custody_state', 'custody state is required')
  }
  const badState = stateValues.find((state) => state !== 'ACCEPTED')
  if (badState !== undefined) {
    return fail(
      badState === 'WAITING' ? 'custody_not_accepted' : 'invalid_custody_state',
      'custody must be ACCEPTED with a real holder and receipt before automatic technical resolution',
    )
  }
  const collected = collectCustodyHolders(custody)
  if (!collected.ok) return collected
  if (collected.holders.length === 0) {
    return fail('custody_evidence_incomplete', 'custody holder principal is required')
  }
  const expectedOwner = canonicalUuid(detail.ownerFollowup?.ownerPrincipalId)
  if (expectedOwner === undefined) {
    return fail('custody_evidence_incomplete', 'currently authorized Owner is required')
  }
  if (collected.holders.some((holder) => holder !== expectedOwner)) {
    return fail('custody_actor_mismatch', 'custody holder is not the currently authorized Owner')
  }
  const holder = expectedOwner
  const receiptRef = pickReceiptRef(custody)
  if (receiptRef === undefined) {
    return fail('custody_evidence_incomplete', 'custody receiptRef is required')
  }
  return {
    ok: true,
    custody: Object.freeze({
      assistanceCaseId: detail.assistanceCaseId.toLowerCase(),
      decisionRevision: revision,
      custodyState: 'ACCEPTED',
      holderPrincipalId: holder,
      receiptRef,
    }),
  }
}

// ── original execution replay blockers / normal resolve legality ────────────

const EVICTED_STATES = new Set(['EVICTED', 'DISCARDED'])
const MISSING_STATES = new Set([
  'MISSING', 'NO_RECORD', 'NOT_FOUND', 'ABSENT', 'NEVER_EXISTED', 'NO_SUCH_RECORD',
])
const EFFECT_UNKNOWN_STATES = new Set([
  'UNKNOWN', 'EFFECT_UNKNOWN', 'OUTCOME_UNKNOWN', 'INDETERMINATE', 'AMBIGUOUS',
])
const UNRECONCILED_STATES = new Set([
  'UNRECONCILED', 'NOT_RECONCILED', 'RECONCILIATION_MISSING', 'RECONCILIATION_UNKNOWN',
])
const EFFECT_EXISTS_STATES = new Set([
  'APPLIED', 'COMMITTED', 'EFFECT_EXISTS', 'EXISTS', 'DELIVERED', 'SUCCEEDED',
])

function collectReplayFacts(detail, gap) {
  const states = []
  const blockers = []
  const refs = []
  let reconciled = false
  let hasExecutionFacts = false
  const addState = (value, label) => {
    if (typeof value !== 'string' || value.trim() === '') return
    const upper = value.trim().toUpperCase()
    states.push({ label, state: upper })
    hasExecutionFacts = true
  }
  const addRef = (value) => {
    if (typeof value === 'string' && value.trim() !== '') refs.push(value.trim())
    else if (plainObject(value)) {
      const ref = value.ref ?? value.operationRef ?? value.originalOperationRef ?? value.id
      if (typeof ref === 'string' && ref.trim() !== '') refs.push(ref.trim())
    }
  }
  const inspectSource = (label, source, depth = 0) => {
    if (depth > 3) return
    if (typeof source === 'string') {
      addState(source, label)
      return
    }
    if (!plainObject(source)) return
    addState(source.state ?? source.status ?? source.outcome, label)
    addState(source.executionState, label)
    addState(source.originalExecutionState, label)
    addState(source.effectState, label)
    if (source.effect !== undefined) {
      if (plainObject(source.effect)) {
        addState(source.effect.state ?? source.effect.status ?? source.effect.outcome, `${label}.effect`)
      } else {
        addState(source.effect, `${label}.effect`)
      }
    }
    if (source.termination !== undefined) {
      if (plainObject(source.termination)) {
        addState(source.termination.state ?? source.termination.status ?? source.termination.outcome, `${label}.termination`)
      } else {
        addState(source.termination, `${label}.termination`)
      }
    }
    addRef(source.operationRef)
    addRef(source.originalOperationRef)
    addRef(source.priorOperationRef)
    addRef(source.knownPriorOperationRef)
    addRef(source.attemptRef)
    if (source.evicted === true) blockers.push('original_execution_evicted')
    if (source.missing === true || source.noRecord === true || source.noExecutionRecord === true
      || source.recordMissing === true || source.neverExisted === true || source.recorded === false) {
      blockers.push('original_execution_missing')
    }
    if (source.effectUnknown === true || source.outcomeUnknown === true) {
      blockers.push('original_effect_unknown')
    }
    if (source.effectExists === true || source.effectApplied === true || source.effectCommitted === true) {
      blockers.push('original_effect_exists')
    }
    if (source.unreconciled === true) blockers.push('original_execution_unreconciled')
    if (source.reconciled === true) reconciled = true
    if (source.reconciled === false) blockers.push('original_execution_unreconciled')
    if (source.externalReconciliation !== undefined) {
      if (source.externalReconciliation === true) reconciled = true
      else if (source.externalReconciliation === false) blockers.push('original_execution_unreconciled')
      else if (plainObject(source.externalReconciliation)) {
        const re = source.externalReconciliation
        if (re.verified === true || re.ok === true || re.reconciled === true || re.settled === true) reconciled = true
        if (re.verified === false || re.ok === false || re.reconciled === false || re.unreconciled === true) {
          blockers.push('original_execution_unreconciled')
        }
      }
    }
    for (const nestedField of ['originalExecution', 'originalOperation', 'attempt', 'operation', 'record']) {
      if (plainObject(source[nestedField])) {
        inspectSource(`${label}.${nestedField}`, source[nestedField], depth + 1)
      }
    }
    if (source.termination !== undefined || source.attemptRef !== undefined) hasExecutionFacts = true
  }
  inspectSource('detail.originalExecution', detail.originalExecution)
  inspectSource('detail.originalOperation', detail.originalOperation)
  inspectSource('detail.priorOperation', detail.priorOperation)
  inspectSource('detail.knownPriorOperation', detail.knownPriorOperation)
  inspectSource('detail.originalAttempt', detail.originalAttempt)
  inspectSource('detail.attempt', detail.attempt)
  inspectSource('detail.ownerFollowupGap', gap)
  addState(detail.originalExecutionState, 'detail.originalExecutionState')
  addState(detail.originalOperationState, 'detail.originalOperationState')
  addState(detail.originalEffectState, 'detail.originalEffectState')
  addState(detail.effectState, 'detail.effectState')
  addState(detail.executionState, 'detail.executionState')
  if (detail.originalEvicted === true || detail.evicted === true) blockers.push('original_execution_evicted')
  if (detail.originalMissing === true || detail.missingOriginalRecord === true
    || detail.originalNeverExisted === true || detail.neverExisted === true
    || detail.recordMissing === true || detail.originalRecordMissing === true) {
    blockers.push('original_execution_missing')
  }
  if (detail.originalEffectUnknown === true || detail.effectUnknown === true) blockers.push('original_effect_unknown')
  if (detail.effectExists === true || detail.originalEffectExists === true) blockers.push('original_effect_exists')
  if (detail.unreconciled === true) blockers.push('original_execution_unreconciled')
  if (detail.reconciled === true) reconciled = true
  if (detail.reconciled === false && Object.hasOwn(detail, 'reconciled')) {
    blockers.push('original_execution_unreconciled')
  }
  if (detail.externalReconciliation !== undefined) {
    if (detail.externalReconciliation === true) reconciled = true
    else if (detail.externalReconciliation === false) blockers.push('original_execution_unreconciled')
    else if (plainObject(detail.externalReconciliation)) {
      const re = detail.externalReconciliation
      if (re.verified === true || re.ok === true || re.reconciled === true || re.settled === true) reconciled = true
      if (re.verified === false || re.ok === false || re.reconciled === false || re.unreconciled === true) {
        blockers.push('original_execution_unreconciled')
      }
    }
  }
  if (plainObject(gap)) {
    addState(gap.originalExecutionState, 'gap.originalExecutionState')
    addRef(gap.knownPriorOperationRef)
    addRef(gap.priorOperationRef)
    addRef(gap.originalOperationRef)
    if (gap.kind === 'DELIVERY_UNKNOWN' && !reconciled) blockers.push('delivery_unknown')
  }
  addRef(detail.knownPriorOperationRef)
  addRef(detail.priorOperationRef)
  addRef(detail.originalOperationRef)
  if (detail.priorOperationRef !== undefined || detail.originalOperationRef !== undefined
    || detail.knownPriorOperationRef !== undefined) hasExecutionFacts = true

  for (const { state } of states) {
    if (EVICTED_STATES.has(state)) blockers.push('original_execution_evicted')
    if (MISSING_STATES.has(state)) blockers.push('original_execution_missing')
    if (EFFECT_UNKNOWN_STATES.has(state)) blockers.push('original_effect_unknown')
    if (UNRECONCILED_STATES.has(state)) blockers.push('original_execution_unreconciled')
    if (EFFECT_EXISTS_STATES.has(state)) blockers.push('original_effect_exists')
  }
  if (refs.length > 0 && !hasExecutionFacts && !reconciled) {
    blockers.push('original_execution_record_missing')
  }
  return {
    blockers: [...new Set(blockers)],
    refs: [...new Set(refs)],
    reconciled,
  }
}

/**
 * Original execution evicted, missing/no record, effect unknown, unreconciled
 * or already-effect-exists forbids ordinary replay. Only reconciliation of
 * the recorded fact is legal.
 */
export function evaluateOwnerFollowupReplayGate(detail, { gap } = {}) {
  if (!plainObject(detail)) return fail('invalid_arguments', 'authoritative detail is required')
  let gapObj = gap
  if (gap === undefined) {
    const parsed = parseOwnerFollowupGap(detail.ownerFollowupGap)
    if (!parsed.ok) return parsed
    gapObj = parsed.present ? parsed.gap : null
  }
  const facts = collectReplayFacts(detail, gapObj)
  if (facts.blockers.length > 0) {
    return {
      ok: false,
      code: 'normal_replay_forbidden',
      blocker: facts.blockers[0],
      blockers: facts.blockers,
      detail: `ordinary replay is forbidden: ${facts.blockers.join(', ')}`,
      knownPriorOperationRef: facts.refs[0] ?? null,
    }
  }
  return { ok: true, knownPriorOperationRef: facts.refs[0] ?? null }
}

function validateAuthoritativeBinding(detail) {
  if (!plainObject(detail)) return fail('invalid_arguments', 'authoritative detail is required')
  if (!isCanonicalUuid(detail.assistanceCaseId)) return fail('detail_case_missing', 'assistanceCaseId is required')
  if (!isCanonicalUuid(detail.nodeVisitId)) return fail('detail_visit_missing', 'nodeVisitId is required')
  if (!isCanonicalUuid(detail.workflowInstanceId)) {
    return fail('detail_instance_missing', 'workflowInstanceId is required')
  }
  if (!isNonEmptyString(detail.requestCommandId, 256)) {
    return fail('detail_request_command_missing', 'requestCommandId is required')
  }
  if (!plainObject(detail.ownerFollowup)) {
    return fail('detail_owner_followup_missing', 'ownerFollowup is required')
  }
  if (!isCanonicalUuid(detail.ownerFollowup.ownerPrincipalId)) {
    return fail('owner_followup_principal_missing', 'ownerFollowup.ownerPrincipalId is required')
  }
  if (!isRfc3339(detail.ownerFollowup.deadlineAt)) {
    return fail('owner_followup_deadline_invalid', 'ownerFollowup.deadlineAt must be RFC3339')
  }
  return {
    ok: true,
    ownerPrincipalId: detail.ownerFollowup.ownerPrincipalId.toLowerCase(),
    assistanceCaseId: detail.assistanceCaseId.toLowerCase(),
    nodeVisitId: detail.nodeVisitId.toLowerCase(),
    workflowInstanceId: detail.workflowInstanceId.toLowerCase(),
    deadlineAt: detail.ownerFollowup.deadlineAt,
    deadlineMs: Date.parse(detail.ownerFollowup.deadlineAt),
  }
}

function accessAllows(value) {
  if (value === undefined || value === null || value === '' || value === false) return false
  if (value === true) return true
  if (typeof value === 'string') {
    return !['none', 'denied', 'disabled', 'revoked', 'forbidden', 'inactive']
      .includes(value.trim().toLowerCase())
  }
  if (plainObject(value)) {
    if (Object.keys(value).length === 0) return false
    if (value.allowed === false || value.granted === false || value.enabled === false
      || value.active === false || value.visible === false || value.owner === false) {
      return false
    }
    if (typeof value.status === 'string'
      && ['NONE', 'DENIED', 'DISABLED', 'REVOKED', 'FORBIDDEN', 'INACTIVE']
        .includes(value.status.trim().toUpperCase())) {
      return false
    }
    return true
  }
  return false
}

function hasCurrentAccess(detail) {
  if (!plainObject(detail)) return false
  let access = detail.currentAccess ?? detail.access
  if (access === undefined || access === null) {
    if (detail.visibility === 'full' || detail.visibility === 'owner') access = detail.visibility
  }
  if (!accessAllows(access)) return false
  for (const field of ['currentGrant', 'ownerGrant']) {
    if (Object.hasOwn(detail, field) && !accessAllows(detail[field])) return false
  }
  for (const field of ['canAct', 'authorized']) {
    if (Object.hasOwn(detail, field) && detail[field] !== true) return false
  }
  return true
}

function validateBindingForHandoff(detail) {
  const binding = validateAuthoritativeBinding(detail)
  const missing = []
  if (!binding.ok) {
    if (binding.code === 'detail_case_missing') missing.push('assistanceCaseId')
    else if (binding.code === 'detail_visit_missing') missing.push('nodeVisitId')
    else if (binding.code === 'detail_instance_missing') missing.push('workflowInstanceId')
    else if (binding.code === 'detail_request_command_missing') missing.push('requestCommandId')
    else if (binding.code === 'detail_owner_followup_missing') missing.push('ownerFollowup')
    else if (binding.code === 'owner_followup_principal_missing') missing.push('ownerPrincipalId')
    else if (binding.code === 'owner_followup_deadline_invalid') missing.push('deadlineAt')
    else missing.push('detail')
  }
  if (!hasCurrentAccess(detail)) missing.push('currentAccess')
  return { ok: missing.length === 0, binding, missing }
}

function extractKnownPriorOperationRef(detail, gap) {
  const candidates = [
    gap?.knownPriorOperationRef, gap?.priorOperationRef, gap?.originalOperationRef,
    detail.knownPriorOperationRef, detail.priorOperationRef, detail.originalOperationRef,
    detail.originalExecution?.knownPriorOperationRef,
    detail.originalExecution?.priorOperationRef,
    detail.originalExecution?.originalOperationRef,
    detail.originalExecution?.operationRef, detail.originalExecution?.ref,
    detail.priorOperation?.knownPriorOperationRef,
    detail.priorOperation?.originalOperationRef,
    detail.priorOperation?.operationRef, detail.priorOperation?.ref,
    detail.originalOperation?.knownPriorOperationRef,
    detail.originalOperation?.originalOperationRef,
    detail.originalOperation?.operationRef, detail.originalOperation?.ref,
    detail.knownPriorOperation?.operationRef, detail.knownPriorOperation?.ref,
    detail.originalAttempt?.originalOperationRef,
    detail.originalAttempt?.operationRef, detail.originalAttempt?.ref,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
    if (plainObject(candidate)) {
      const ref = candidate.ref ?? candidate.operationRef ?? candidate.id
      if (typeof ref === 'string' && ref.trim() !== '') return ref.trim()
    }
  }
  return null
}

function extractMissingEvidence(detail, gap, blockers) {
  const explicit = gap?.missingEvidence ?? detail.missingEvidence ?? detail.evidenceMissing
    ?? detail.missingEvidenceRefs
  if (explicit !== undefined && explicit !== null) {
    if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()
    if (Array.isArray(explicit) && explicit.length > 0) return cloneJsonValue(explicit).value ?? explicit
    if (plainObject(explicit) && Object.keys(explicit).length > 0) return cloneJsonValue(explicit).value ?? explicit
  }
  const tokens = []
  if (gap && OWNER_FOLLOWUP_GAP_MISSING_EVIDENCE[gap.kind] !== undefined) {
    tokens.push(OWNER_FOLLOWUP_GAP_MISSING_EVIDENCE[gap.kind])
  }
  for (const blocker of blockers ?? []) {
    if (!tokens.includes(blocker)) tokens.push(blocker)
  }
  if (tokens.length > 0) return tokens
  if (detail.evidenceRefs !== undefined && Array.isArray(detail.evidenceRefs) && detail.evidenceRefs.length === 0) {
    return ['operation_evidence']
  }
  return null
}

function extractCaseObligation(detail, gap, explicitObligation) {
  const candidates = [
    explicitObligation,
    detail.caseObligation,
    detail.serviceCaseObligation,
    detail.handoffObligation,
    detail.ownerFollowup?.caseObligation,
    detail.ownerFollowup?.handoffObligation,
    gap?.caseObligation,
    gap?.obligation,
    detail.caseObligationRef,
    detail.serviceCaseObligationRef,
    gap?.caseObligationRef,
    gap?.obligationRef,
  ]
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue
    if (typeof candidate === 'string') {
      if (!isBoundedRef(candidate)) continue
      return { ok: true, ref: candidate }
    }
    if (!plainObject(candidate)) continue
    const ref = candidate.obligationId ?? candidate.obligationRef ?? candidate.caseObligationId
      ?? candidate.ref ?? candidate.id
    if (!isBoundedRef(ref)) continue
    if (candidate.assistanceCaseId !== undefined && !sameUuid(candidate.assistanceCaseId, detail.assistanceCaseId)) {
      return fail('handoff_obligation_case_mismatch', 'case obligation references another assistance case')
    }
    if (candidate.workflowInstanceId !== undefined
      && !sameUuid(candidate.workflowInstanceId, detail.workflowInstanceId)) {
      return fail('handoff_obligation_instance_mismatch', 'case obligation references another workflow instance')
    }
    if (candidate.ownerPrincipalId !== undefined
      && !sameUuid(candidate.ownerPrincipalId, detail.ownerFollowup?.ownerPrincipalId)) {
      return fail('handoff_obligation_owner_mismatch', 'case obligation references another Owner')
    }
    if (candidate.nodeVisitId !== undefined && !sameUuid(candidate.nodeVisitId, detail.nodeVisitId)) {
      return fail('handoff_obligation_visit_mismatch', 'case obligation references another node visit')
    }
    return { ok: true, ref }
  }
  return { ok: false, code: 'handoff_obligation_missing' }
}

function handoffRequiredFor(detail, gap, nowMs) {
  if (gap !== null) return true
  if (hasCurrentAccess(detail) === false) return true
  const deadlineAt = detail?.ownerFollowup?.deadlineAt
  if (isRfc3339(deadlineAt) && Number.isFinite(Date.parse(deadlineAt)) && nowMs >= Date.parse(deadlineAt)) return true
  if (detail?.missingEvidence !== undefined || detail?.evidenceMissing !== undefined
    || detail?.missingEvidenceRefs !== undefined) return true
  if (Array.isArray(detail?.evidenceRefs) && detail.evidenceRefs.length === 0) return true
  const blockers = collectReplayFacts(detail, null).blockers
  return blockers.length > 0
}

/**
 * Bind a deadline or insufficient-evidence handoff to the existing Svc case
 * obligation. It references only facts already present; it never creates a new
 * generic governance system. Missing authoritative handoff facts report
 * `unclosed` explicitly instead of pretending completion.
 */
export function evaluateOwnerFollowupHandoff({
  detail, gap, nowMs = Date.now(), obligation,
} = {}) {
  if (!plainObject(detail)) {
    return {
      ok: false, code: 'owner_followup_handoff_unclosed', handoffRequired: true,
      closed: false, unclosed: true, missing: ['detail'], createsGenericGovernance: false,
    }
  }
  const gapParsed = gap !== undefined
    ? (gap === null ? { ok: true, present: false } : parseOwnerFollowupGap(gap))
    : parseOwnerFollowupGap(detail.ownerFollowupGap)
  if (!gapParsed.ok) {
    return {
      ok: false, code: gapParsed.code, handoffRequired: true, closed: false, unclosed: true,
      missing: ['ownerFollowupGap'], createsGenericGovernance: false,
    }
  }
  const gapObj = gapParsed.present ? gapParsed.gap : null
  if (!handoffRequiredFor(detail, gapObj, nowMs)) {
    return { ok: true, handoffRequired: false, closed: false, unclosed: false, createsGenericGovernance: false }
  }
  const auth = validateBindingForHandoff(detail)
  const missing = [...auth.missing]
  if (gapObj === null) missing.push('ownerFollowupGap')
  const blockers = collectReplayFacts(detail, gapObj).blockers
  const missingEvidence = extractMissingEvidence(detail, gapObj, blockers)
  if (missingEvidence === null) missing.push('missingEvidence')
  if (gapObj !== null && gapObj.nextAction !== undefined
    && !GAP_NEXT_ACTION_SET.has(gapObj.nextAction)) missing.push('nextLegalCheck')
  if (gapObj !== null && !OWNER_FOLLOWUP_NEXT_LEGAL_CHECKS[gapObj.nextAction]) missing.push('nextLegalCheck')
  const obligationInfo = extractCaseObligation(detail, gapObj, obligation)
  const knownPriorOperationRef = extractKnownPriorOperationRef(detail, gapObj)
  if (!obligationInfo.ok && obligationInfo.code !== 'handoff_obligation_missing') {
    return {
      ...fail(obligationInfo.code, obligationInfo.detail ?? 'case obligation binding is invalid'),
      handoffRequired: true,
      closed: false,
      unclosed: true,
      missing: [...new Set([...missing, 'caseObligation'])],
      missingEvidence,
      knownPriorOperationRef,
      createsGenericGovernance: false,
    }
  }
  if (!obligationInfo.ok) missing.push('caseObligation')
  if (missing.length > 0) {
    return {
      ...fail('owner_followup_handoff_unclosed', 'missing authoritative handoff facts'),
      handoffRequired: true,
      closed: false,
      unclosed: true,
      missing: [...new Set(missing)],
      missingEvidence,
      knownPriorOperationRef,
      createsGenericGovernance: false,
    }
  }
  const nextLegalCheck = OWNER_FOLLOWUP_NEXT_LEGAL_CHECKS[gapObj.nextAction]
  const deadlineAt = detail.ownerFollowup.deadlineAt
  const deadlineReached = Number.isFinite(Date.parse(deadlineAt)) && nowMs >= Date.parse(deadlineAt)
  const access = detail.currentAccess ?? detail.access ?? detail.visibility
  const binding = Object.freeze({
    ownerPrincipalId: auth.binding.ownerPrincipalId,
    assistanceCaseId: auth.binding.assistanceCaseId,
    nodeVisitId: auth.binding.nodeVisitId,
    workflowInstanceId: auth.binding.workflowInstanceId,
    access: cloneJsonValue(access).ok ? cloneJsonValue(access).value : access,
    missingEvidence,
    deadlineAt,
    deadlineReached,
    knownPriorOperationRef,
    nextLegalCheck,
    caseObligation: Object.freeze({
      ref: obligationInfo.ref,
      target: 'svc_case_obligation',
      assistanceCaseId: auth.binding.assistanceCaseId,
      ownerPrincipalId: auth.binding.ownerPrincipalId,
      nodeVisitId: auth.binding.nodeVisitId,
    }),
    existingPath: 'owner_inbox_and_original_governance',
    createsGenericGovernance: false,
  })
  return {
    ok: true,
    handoffRequired: true,
    closed: true,
    unclosed: false,
    binding,
    createsGenericGovernance: false,
  }
}

export function evaluateOwnerFollowupNormalResolveLegality({ detail, gap, nowMs = Date.now() } = {}) {
  const binding = validateAuthoritativeBinding(detail)
  if (!binding.ok) return binding
  if (!hasCurrentAccess(detail)) return fail('detail_access_missing', 'current access is required')
  if (detail.status !== undefined && detail.status !== 'OWNER_PENDING') {
    return fail('detail_status_not_owner_pending', 'ordinary resolution requires OWNER_PENDING detail')
  }
  const gapParsed = gap !== undefined
    ? (gap === null ? { ok: true, present: false } : parseOwnerFollowupGap(gap))
    : parseOwnerFollowupGap(detail.ownerFollowupGap)
  if (!gapParsed.ok) return gapParsed
  const gapObj = gapParsed.present ? gapParsed.gap : null
  if (gapObj !== null) {
    return handoffFailureFrom(detail, gapObj, nowMs)
  }
  if (detail.normalResolveLegal === false || detail.normalResolveAllowed === false
    || detail.resolveAllowed === false || detail.resolveLegal === false) {
    return fail('normal_resolve_not_legal', 'original ordinary resolve is not legal for this case')
  }
  const missingEvidence = extractMissingEvidence(detail, null, [])
  if (missingEvidence !== null) {
    const handoff = evaluateOwnerFollowupHandoff({ detail, gap: null, nowMs })
    return {
      ...fail('operation_evidence_insufficient', 'missing operation evidence requires handoff'),
      handoffRequired: true,
      handoff,
      unclosed: handoff.unclosed === true,
    }
  }
  if (nowMs >= binding.deadlineMs) {
    const handoff = evaluateOwnerFollowupHandoff({ detail, gap: null, nowMs })
    return {
      ...fail('owner_followup_handoff_required', 'deadline requires an authoritative handoff'),
      handoffRequired: true,
      handoff,
      unclosed: handoff.unclosed,
    }
  }
  const replay = evaluateOwnerFollowupReplayGate(detail, { gap: null })
  if (!replay.ok) return replay
  return {
    ok: true,
    basis: Object.freeze({
      ownerPrincipalId: binding.ownerPrincipalId,
      assistanceCaseId: binding.assistanceCaseId,
      nodeVisitId: binding.nodeVisitId,
      workflowInstanceId: binding.workflowInstanceId,
      deadlineAt: binding.deadlineAt,
      knownPriorOperationRef: replay.knownPriorOperationRef ?? null,
    }),
  }
}

// ── CTR-OF-008 retest seam ──────────────────────────────────────────────────

/**
 * Pluggable intersection with CTR-OF-008. This slice never re-implements the
 * independent re-test; it passes the exact binding and requires an explicit
 * verified result. Missing configuration or an inconclusive/unavailable seam
 * fails closed.
 */
export async function evaluateOwnerFollowupRetestGate(retestGate, context) {
  let verify
  if (typeof retestGate === 'function') verify = retestGate
  else if (plainObject(retestGate) && typeof retestGate.verify === 'function') {
    verify = retestGate.verify.bind(retestGate)
  }
  if (typeof verify !== 'function') {
    return fail('independent_retest_gate_unconfigured', 'CTR-OF-008 independent re-test seam is required before automatic resolve')
  }
  let outcome
  try {
    outcome = await verify(Object.freeze({ ...context }))
  } catch (error) {
    return fail('independent_retest_unverified', 'independent re-test seam failed', {
      errorCode: typeof error?.code === 'string' ? error.code : undefined,
    })
  }
  if (outcome === true) return { ok: true, verified: true }
  if (plainObject(outcome) && outcome.ok === true && outcome.verified === true) {
    return { ok: true, verified: true, evidence: outcome }
  }
  const code = typeof outcome?.code === 'string' && outcome.code !== ''
    ? outcome.code : 'independent_retest_unverified'
  return fail(code, 'independent re-test was not verified')
}

function retestContext(detail, basis, path) {
  const owner = canonicalUuid(detail.ownerFollowup?.ownerPrincipalId)
  return {
    path,
    workflowInstanceId: canonicalUuid(detail.workflowInstanceId),
    nodeVisitId: canonicalUuid(detail.nodeVisitId),
    assistanceCaseId: canonicalUuid(detail.assistanceCaseId),
    ownerPrincipalId: owner,
    round: detail.ownerFollowup?.round,
    requestCommandId: detail.requestCommandId,
    decisionCohort: detail.decisionCohort,
    expectedWorkflowStateVersion: detail.workflowStateVersion,
    decisionRevision: Number.isInteger(detail.decisionRevision) ? detail.decisionRevision : null,
    decisionRevisionAbsent: !Number.isInteger(detail.decisionRevision),
    basis,
  }
}

// ── personal decision / auto escalation ─────────────────────────────────────

export function validateOwnerFollowupQuestionDraft(draft) {
  if (!plainObject(draft)) return fail('question_draft_required', 'PERSONAL_DECISION requires questionDraft')
  for (const key of Object.keys(draft)) {
    if (!ALLOWED_QUESTION_DRAFT_KEYS.has(key)) {
      return fail('invalid_question_draft', `questionDraft has undeclared field ${key}`)
    }
  }
  if (!isNonEmptyString(draft.prompt)) {
    return fail('invalid_question_draft', 'questionDraft.prompt is required')
  }
  if (!Array.isArray(draft.options) || draft.options.length === 0) {
    return fail('invalid_question_draft', 'questionDraft.options must contain at least one option')
  }
  const options = []
  for (const option of draft.options) {
    if (!plainObject(option)) return fail('invalid_question_draft', 'questionDraft option must be an object')
    for (const key of Object.keys(option)) {
      if (!['optionId', 'label', 'consequence'].includes(key)) {
        return fail('invalid_question_draft', `questionDraft option has undeclared field ${key}`)
      }
    }
    for (const field of ['optionId', 'label', 'consequence']) {
      if (!isNonEmptyString(option[field], 4_096)) {
        return fail('invalid_question_draft', `questionDraft option ${field} is required`)
      }
    }
    options.push({
      optionId: option.optionId,
      label: option.label,
      consequence: option.consequence,
    })
  }
  if (!isCanonicalUuid(draft.recipientDesignationRef)) {
    return fail('invalid_question_draft', 'questionDraft.recipientDesignationRef must be a canonical UUID')
  }
  return {
    ok: true,
    questionDraft: Object.freeze({
      prompt: draft.prompt,
      options: Object.freeze(options.map((entry) => Object.freeze(entry))),
      recipientDesignationRef: draft.recipientDesignationRef.toLowerCase(),
    }),
  }
}

export function validateOwnerFollowupRecipientDesignation({
  questionDraft, detail, routing, nowMs = Date.now(),
} = {}) {
  if (!plainObject(questionDraft) || !isCanonicalUuid(questionDraft.recipientDesignationRef)) {
    return fail('invalid_question_draft', 'questionDraft.recipientDesignationRef is required')
  }
  const ref = questionDraft.recipientDesignationRef.toLowerCase()
  const inactiveScalar = routing?.recipientDesignationInactive === true
    || detail?.recipientDesignationInactive === true
    || routing?.recipientDesignationActive === false
    || detail?.recipientDesignationActive === false
    || routing?.recipientDesignationExpired === true
    || detail?.recipientDesignationExpired === true
  if (inactiveScalar) {
    return fail('recipient_designation_inactive', 'designated recipient is not currently valid')
  }
  const designations = [
    routing?.recipientDesignation,
    routing?.designatedRecipient,
    routing?.recipient,
    detail?.recipientDesignation,
    detail?.designatedRecipient,
    detail?.personalDecision?.recipientDesignation,
    detail?.ownerFollowup?.recipientDesignation,
  ].filter((value) => value !== undefined && value !== null)
  for (const designation of designations) {
    if (!plainObject(designation)) {
      return fail('recipient_designation_invalid', 'recipient designation must be an object')
    }
    if (Object.keys(designation).length === 0) {
      return fail('recipient_designation_invalid', 'recipient designation is empty')
    }
    const designationRef = designation.designationRef ?? designation.ref ?? designation.id
      ?? designation.recipientDesignationRef
    if (designationRef !== undefined) {
      if (!isCanonicalUuid(designationRef)) {
        return fail('recipient_designation_invalid', 'recipient designation ref must be a UUID')
      }
      if (designationRef.toLowerCase() !== ref) {
        return fail('recipient_designation_mismatch', 'recipient designation ref does not match questionDraft')
      }
    }
    if (designation.active === false || designation.enabled === false
      || designation.valid === false || designation.revoked === true
      || designation.inactive === true) {
      return fail('recipient_designation_inactive', 'designated recipient is inactive or revoked')
    }
    const status = designation.status ?? designation.state
    if (typeof status === 'string' && INACTIVE_RECIPIENT_STATUSES.has(status.trim().toUpperCase())) {
      return fail('recipient_designation_inactive', `designated recipient status ${status} is not active`)
    }
    const expiresAt = designation.expiresAt ?? designation.validUntil
    if (expiresAt !== undefined && expiresAt !== null) {
      if (!isRfc3339(expiresAt)) {
        return fail('recipient_designation_invalid', 'recipient designation expiry must be RFC3339')
      }
      if (!(nowMs < Date.parse(expiresAt))) {
        return fail('recipient_designation_inactive', 'designated recipient is expired')
      }
    }
    const principalId = designation.principalId ?? designation.recipientPrincipalId
      ?? designation.humanPrincipalId
    if (principalId !== undefined && !isCanonicalUuid(principalId)) {
      return fail('recipient_designation_invalid', 'recipient designation principal must be a UUID')
    }
  }
  return { ok: true, recipientDesignationRef: ref }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (plainObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function extractQuestionDraft(detail, routing) {
  const candidates = [
    ['routing', routing?.questionDraft],
    ['detail', detail?.questionDraft],
    ['detail.personalDecision', detail?.personalDecision?.questionDraft ?? (
      plainObject(detail?.personalDecision) ? detail.personalDecision : undefined)],
    ['detail.ownerFollowup', detail?.ownerFollowup?.questionDraft],
  ].filter(([, value]) => value !== undefined && value !== null)
  if (candidates.length === 0) {
    return fail('question_draft_required', 'PERSONAL_DECISION requires explicit questionDraft facts')
  }
  for (const [source, value] of candidates) {
    if (!plainObject(value)) {
      return fail('invalid_question_draft', `${source} questionDraft must be an object`)
    }
  }
  const validated = candidates.map(([source, value]) => {
    const check = validateOwnerFollowupQuestionDraft(value)
    return { source, check }
  })
  const first = validated[0]
  if (!first.check.ok) return first.check
  for (const next of validated.slice(1)) {
    if (!next.check.ok) return next.check
    if (canonicalJson(next.check.questionDraft) !== canonicalJson(first.check.questionDraft)) {
      return fail('question_draft_conflict', 'authoritative questionDraft facts disagree')
    }
  }
  return { ok: true, questionDraft: first.check.questionDraft }
}

function collectEscalationTriggers(escalation) {
  const triggers = []
  const visit = (value, depth = 0) => {
    if (depth > 6 || value === undefined || value === null) return
    if (typeof value === 'string') {
      const upper = value.trim().toUpperCase()
      if (upper !== '') triggers.push(upper)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (!plainObject(value)) return
    for (const field of ['reason', 'trigger', 'basis', 'cause', 'category']) {
      if (value[field] !== undefined) visit(value[field], depth + 1)
    }
    if (plainObject(value.supportingPayload)) visit(value.supportingPayload, depth + 1)
  }
  visit(escalation)
  return triggers
}

export function isForbiddenAutoEscalationTrigger(value) {
  if (typeof value === 'string') return FORBIDDEN_TRIGGER_SET.has(value.trim().toUpperCase())
  if (Array.isArray(value)) return value.length > 0 && value.every((item) => isForbiddenAutoEscalationTrigger(item))
  return false
}

function scanEscalationPayload(escalation) {
  if (escalation === undefined) return { ok: true }
  if (!plainObject(escalation)) return fail('invalid_suggestion', 'escalation payload must be an object')
  const scanned = scanForbiddenKeys(escalation, FORBIDDEN_ESCALATION_KEYS)
  if (!scanned.ok) {
    return fail('forbidden_escalation_argument', `escalation payload field ${scanned.key} is not allowed`)
  }
  if (Object.hasOwn(escalation, 'message') && !isNonEmptyString(escalation.message)) {
    return fail('invalid_suggestion', 'escalation.message must be a non-empty string')
  }
  if (Object.hasOwn(escalation, 'supportingPayload') && !plainObject(escalation.supportingPayload)) {
    return fail('invalid_suggestion', 'escalation.supportingPayload must be an object')
  }
  return { ok: true }
}

function handoffFailureFrom(detail, gap, nowMs) {
  const handoff = evaluateOwnerFollowupHandoff({ detail, gap, nowMs })
  if (handoff.unclosed === true) {
    return {
      ...fail(handoff.code ?? 'owner_followup_handoff_unclosed', 'authoritative handoff fact is missing'),
      handoff,
      unclosed: true,
      handoffRequired: true,
    }
  }
  return {
    ...fail('owner_followup_handoff_required', 'deadline or insufficient evidence requires authoritative handoff'),
    handoff,
    unclosed: false,
    handoffRequired: true,
  }
}

/**
 * Auto `escalate_to_human` is legal only for a MANAGED case with a current
 * authoritative PERSONAL_DECISION classification, explicit question/options/
 * consequences and a current designated recipient. Svc re-verifies authority,
 * source and question facts; Core never signs, answers or skips a gate.
 */
export function evaluateOwnerFollowupAutoEscalate({
  detail, cohort, routing, routingRead, escalation, nowMs = Date.now(),
} = {}) {
  const resolved = resolveCohort(detail, cohort)
  if (!resolved.ok) return resolved
  if (resolved.cohort === OWNER_FOLLOWUP_COHORTS.LEGACY) {
    return {
      ...fail('legacy_original_path', 'LEGACY keeps its original human rules on the original path'),
      originalPath: true,
    }
  }
  if (resolved.cohort === OWNER_FOLLOWUP_COHORTS.UNKNOWN) {
    const gapParsed = parseOwnerFollowupGap(detail?.ownerFollowupGap)
    return {
      ...fail('unknown_attribution_governance_required', 'UNKNOWN cannot auto-escalate; retain the attribution-check governance item'),
      attributionGovernanceItem: {
        kind: 'ATTRIBUTION_CHECK',
        nextAction: gapParsed.ok && gapParsed.present ? gapParsed.gap.nextAction : 'REVIEW_OR_BIND',
        assistanceCaseId: canonicalUuid(detail?.assistanceCaseId),
        ownerPrincipalId: canonicalUuid(detail?.ownerFollowup?.ownerPrincipalId),
        createsGenericGovernance: false,
      },
    }
  }
  const binding = validateAuthoritativeBinding(detail)
  if (!binding.ok) return binding
  if (!hasCurrentAccess(detail)) return fail('detail_access_missing', 'current access is required')
  if (detail.status !== undefined && detail.status !== 'OWNER_PENDING') {
    return fail('detail_status_not_owner_pending', 'auto escalation requires current OWNER_PENDING detail')
  }
  const gapParsed = parseOwnerFollowupGap(detail.ownerFollowupGap)
  if (!gapParsed.ok) return gapParsed
  if (gapParsed.present) return handoffFailureFrom(detail, gapParsed.gap, nowMs)
  if (nowMs >= binding.deadlineMs) return handoffFailureFrom(detail, null, nowMs)

  const payloadCheck = scanEscalationPayload(escalation)
  if (!payloadCheck.ok) return payloadCheck

  const triggers = collectEscalationTriggers(escalation)
  const triggerInsufficient = triggers.length > 0
    && triggers.every((entry) => FORBIDDEN_TRIGGER_SET.has(entry))
  const routingEval = normalizeActionRouting({ detail, routing, routingRead })
  if (!routingEval.ok) return routingEval
  if (routingEval.routed !== true) {
    if (triggerInsufficient) {
      return fail('auto_escalation_trigger_insufficient', 'timer, unclaimed work, model limit or lost history alone cannot produce a personal decision')
    }
    return fail('managed_personal_decision_required', 'auto escalation requires a routed current PERSONAL_DECISION')
  }
  const normalizedRouting = routingEval.routing
  if (normalizedRouting.classification !== 'PERSONAL_DECISION') {
    if (triggerInsufficient) {
      return fail('auto_escalation_trigger_insufficient', 'timer, unclaimed work, model limit or lost history alone cannot produce a personal decision')
    }
    return fail('managed_personal_decision_required', 'auto escalation requires current PERSONAL_DECISION classification')
  }
  if (triggerInsufficient) {
    return fail('auto_escalation_trigger_insufficient', 'timer, unclaimed work, model limit or lost history alone cannot produce a personal decision')
  }
  const disposition = validateOwnerFollowupDispositionReference({
    classification: normalizedRouting.classification,
    disposition: normalizedRouting.disposition,
    detail,
  })
  if (!disposition.ok) return disposition
  const question = extractQuestionDraft(detail, normalizedRouting)
  if (!question.ok) return question
  const recipient = validateOwnerFollowupRecipientDesignation({
    questionDraft: question.questionDraft,
    detail,
    routing: normalizedRouting,
    nowMs,
  })
  if (!recipient.ok) return recipient
  return {
    ok: true,
    cohort: OWNER_FOLLOWUP_COHORTS.MANAGED,
    classification: 'PERSONAL_DECISION',
    questionDraft: question.questionDraft,
    recipientDesignationRef: recipient.recipientDesignationRef,
    requiresServiceReverification: true,
    serviceReverificationFacts: Object.freeze(['authority', 'source', 'question', 'recipient']),
    humanRequested: false,
    createsGenericGovernance: false,
  }
}

// ── human gate readback ─────────────────────────────────────────────────────

function unwrapAuthoritativeReadback(readback) {
  if (!plainObject(readback)) return { ok: false }
  if (readback.ok === false) return { ok: false }
  if (readback.ok === true) {
    if (Object.hasOwn(readback, 'result')) {
      if (!plainObject(readback.result)) return { ok: false }
      return { ok: true, detail: readback.result }
    }
    return { ok: true, detail: readback }
  }
  if (plainObject(readback.result)) return { ok: false }
  return { ok: true, detail: readback }
}

function isPresentReadbackValue(value) {
  if (value === undefined || value === null || value === false || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (plainObject(value)) return Object.keys(value).length > 0
  return true
}

/**
 * Record "human requested" ONLY from an authoritative readback whose status /
 * gate state is HUMAN_REQUIRED. Human delivery, answer, case resolution and
 * workflow completion stay distinct stages; a write ack or escalation receipt
 * proves none of them.
 */
export function evaluateOwnerFollowupHumanDecisionReadback(readback) {
  const unwrapped = unwrapAuthoritativeReadback(readback)
  if (!unwrapped.ok) {
    return {
      ok: false,
      code: 'human_decision_readback_unavailable',
      humanRequested: false,
      stages: Object.freeze({ requested: false, delivered: false, answered: false, resolved: false, completed: false }),
    }
  }
  const detail = unwrapped.detail
  const status = typeof detail.status === 'string' ? detail.status.trim().toUpperCase()
    : (typeof detail.state === 'string' ? detail.state.trim().toUpperCase() : '')
  let gate = null
  for (const candidate of [detail.humanGate, detail.humanDecision]) {
    if (plainObject(candidate) && Object.keys(candidate).length > 0) {
      gate = candidate
      break
    }
  }
  const gateState = typeof gate?.state === 'string' ? gate.state.trim().toUpperCase()
    : (typeof gate?.status === 'string' ? gate.status.trim().toUpperCase() : '')
  const requested = status === 'HUMAN_REQUIRED' || gateState === 'HUMAN_REQUIRED'
  const delivered = status === 'HUMAN_DELIVERED' || gateState === 'HUMAN_DELIVERED'
    || gateState === 'DELIVERED'
    || isPresentReadbackValue(gate?.deliveredAt)
    || isPresentReadbackValue(gate?.delivery)
    || isPresentReadbackValue(gate?.deliveryRef)
    || isPresentReadbackValue(detail.humanDeliveredAt)
  const answered = status === 'HUMAN_ANSWERED' || gateState === 'HUMAN_ANSWERED'
    || gateState === 'ANSWERED'
    || isPresentReadbackValue(gate?.answer)
    || isPresentReadbackValue(gate?.answerRef)
    || isPresentReadbackValue(gate?.answeredAt)
    || isPresentReadbackValue(detail.humanAnsweredAt)
  const resolutionState = typeof detail.resolutionState === 'string'
    ? detail.resolutionState.trim().toUpperCase() : ''
  const resolved = status === 'RESOLVED' || status === 'CASE_RESOLVED'
    || resolutionState === 'RESOLVED'
    || detail.resolved === true
    || isPresentReadbackValue(detail.resolvedAt)
  const workflowState = typeof detail.workflowState === 'string'
    ? detail.workflowState.trim().toUpperCase() : ''
  const workflowStatus = typeof detail.workflowStatus === 'string'
    ? detail.workflowStatus.trim().toUpperCase() : ''
  const completed = status === 'COMPLETED'
    || workflowState === 'COMPLETED'
    || workflowStatus === 'COMPLETED'
    || detail.completion?.completed === true
    || isPresentReadbackValue(detail.completionRef)
  return {
    ok: true,
    humanRequested: requested,
    stages: Object.freeze({ requested, delivered, answered, resolved, completed }),
  }
}

// ── action dispatcher (used by the bounded runner) ──────────────────────────

export function evaluateOwnerFollowupClassify({ detail, cohort, payload, nowMs = Date.now() } = {}) {
  const resolved = resolveCohort(detail, cohort)
  if (!resolved.ok) return resolved
  if (!plainObject(detail)) return fail('invalid_arguments', 'authoritative detail is required')
  if (resolved.cohort === OWNER_FOLLOWUP_COHORTS.LEGACY) {
    return fail('legacy_no_managed_classification', 'LEGACY is explicitly unmanaged; do not backfill birth or force managed classification')
  }
  if (resolved.cohort === OWNER_FOLLOWUP_COHORTS.UNKNOWN) {
    return fail('unknown_birth_no_managed_classification', 'UNKNOWN birth is unproven; do not backfill birth or force managed classification')
  }
  if (!plainObject(payload)) return fail('invalid_suggestion', 'classify payload must be an object')
  const forbiddenCohortFields = ['decisionCohort', 'cohort', 'birth', 'birthCohort', 'managed', 'backfill']
  for (const field of forbiddenCohortFields) {
    if (Object.hasOwn(payload, field)) {
      return fail('cohort_mutation_forbidden', `classify payload cannot mutate ${field}`)
    }
  }
  const classification = payload.classification
  if (typeof classification !== 'string' || !CLASSIFICATION_SET.has(classification)) {
    return fail('classification_invalid', 'classification is not a declared decision classification')
  }
  const disposition = validateOwnerFollowupDispositionReference({
    classification,
    disposition: payload.disposition,
    detail,
  })
  if (!disposition.ok) return disposition
  if (classification === 'PERSONAL_DECISION') {
    const question = validateOwnerFollowupQuestionDraft(payload.questionDraft)
    if (!question.ok) return question
    const recipient = validateOwnerFollowupRecipientDesignation({
      questionDraft: question.questionDraft,
      detail,
      nowMs,
    })
    if (!recipient.ok) return recipient
  } else if (payload.questionDraft !== undefined && payload.questionDraft !== null) {
    return fail('question_draft_forbidden', 'questionDraft is only allowed for PERSONAL_DECISION')
  }
  return { ok: true, cohort: resolved.cohort, classification, dispositionValidated: true }
}

export function evaluateOwnerFollowupCustodyAction({
  detail, cohort, payload, routing, routingRead, nowMs = Date.now(),
} = {}) {
  const resolved = resolveCohort(detail, cohort)
  if (!resolved.ok) return resolved
  if (!plainObject(detail)) return fail('invalid_arguments', 'authoritative detail is required')
  if (resolved.cohort === OWNER_FOLLOWUP_COHORTS.LEGACY) {
    return fail('legacy_no_managed_classification', 'LEGACY is explicitly unmanaged; no managed custody is accepted')
  }
  if (resolved.cohort === OWNER_FOLLOWUP_COHORTS.UNKNOWN) {
    return fail('unknown_birth_no_managed_classification', 'UNKNOWN birth cannot be forced into managed custody')
  }
  const binding = validateAuthoritativeBinding(detail)
  if (!binding.ok) return binding
  if (!hasCurrentAccess(detail)) return fail('detail_access_missing', 'current access is required')
  const gapParsed = parseOwnerFollowupGap(detail.ownerFollowupGap)
  if (!gapParsed.ok) return gapParsed
  if (gapParsed.present) return handoffFailureFrom(detail, gapParsed.gap, nowMs)
  if (nowMs >= binding.deadlineMs) return handoffFailureFrom(detail, null, nowMs)
  const routingEval = normalizeActionRouting({ detail, routing, routingRead })
  if (!routingEval.ok) return routingEval
  if (routingEval.routed !== true) {
    return fail('decision_routing_not_found', 'no latest routing exists to accept custody for')
  }
  const normalizedRouting = routingEval.routing
  if (!plainObject(payload)) return fail('invalid_suggestion', 'custody payload must be an object')
  if (payload.receiptRef !== undefined
    && (typeof payload.receiptRef !== 'string' || payload.receiptRef.trim() === ''
      || payload.receiptRef.length > 2_048)) {
    return fail('invalid_custody_receipt', 'receiptRef must be a non-empty bounded string')
  }
  if (!Number.isInteger(payload.decisionRevision) || payload.decisionRevision < 1) {
    return fail('invalid_decision_revision', 'custody requires a positive decisionRevision')
  }
  if (payload.decisionRevision !== normalizedRouting.decisionRevision
    || (Number.isInteger(detail.decisionRevision) && payload.decisionRevision !== detail.decisionRevision)) {
    return fail('decision_revision_conflict', 'custody decisionRevision does not match the latest routing/detail revision')
  }
  if (!['ACCEPTED', 'WAITING'].includes(payload.custodyState)) {
    return fail('invalid_custody_state', 'custodyState must be ACCEPTED or WAITING')
  }
  return { ok: true, cohort: resolved.cohort, routing: normalizedRouting }
}

export async function evaluateOwnerFollowupPreResolve({
  detail, cohort, routing, routingRead, retestGate, nowMs = Date.now(),
} = {}) {
  const resolved = resolveCohort(detail, cohort)
  if (!resolved.ok) return resolved
  const binding = validateAuthoritativeBinding(detail)
  if (!binding.ok) return binding
  if (!hasCurrentAccess(detail)) return fail('detail_access_missing', 'current access is required')
  if (detail.status !== undefined && detail.status !== 'OWNER_PENDING') {
    return fail('detail_status_not_owner_pending', 'automatic resolution requires OWNER_PENDING detail')
  }
  const gapParsed = parseOwnerFollowupGap(detail.ownerFollowupGap)
  if (!gapParsed.ok) return gapParsed
  if (gapParsed.present) {
    return handoffFailureFrom(detail, gapParsed.gap, nowMs)
  }
  if (nowMs >= binding.deadlineMs) {
    return handoffFailureFrom(detail, null, nowMs)
  }
  if (resolved.cohort === OWNER_FOLLOWUP_COHORTS.MANAGED) {
    const routingEval = normalizeActionRouting({ detail, routing, routingRead })
    if (!routingEval.ok) return routingEval
    if (routingEval.routed !== true) {
      return {
        ...fail('managed_resolve_requires_routing', 'explicit decision_routing_not_found means no latest routing exists yet'),
        notFound: routingEval.notFound === true,
      }
    }
    const normalizedRouting = routingEval.routing
    if (normalizedRouting.classification !== 'TECHNICAL') {
      return fail('managed_resolve_requires_technical_classification', `automatic technical resolution requires TECHNICAL classification, got ${normalizedRouting.classification}`)
    }
    const disposition = validateOwnerFollowupDispositionReference({
      classification: normalizedRouting.classification,
      disposition: normalizedRouting.disposition,
      detail,
    })
    if (!disposition.ok) return disposition
    const replay = evaluateOwnerFollowupReplayGate(detail, { gap: null })
    if (!replay.ok) return replay
    const custody = evaluateOwnerFollowupCustody({ detail, routing: normalizedRouting })
    if (!custody.ok) return custody
    const retest = await evaluateOwnerFollowupRetestGate(
      retestGate,
      retestContext(detail, { routing: normalizedRouting, custody: custody.custody }, 'technical_auto_resolve'),
    )
    if (!retest.ok) return retest
    return {
      ok: true,
      cohort: OWNER_FOLLOWUP_COHORTS.MANAGED,
      path: 'technical_auto_resolve',
      classification: normalizedRouting.classification,
      routing: normalizedRouting,
      custody: custody.custody,
      retestVerified: true,
      humanRequested: false,
      createsGenericGovernance: false,
    }
  }
  // LEGACY and UNKNOWN: no birth backfill, no forced managed classification.
  const legality = evaluateOwnerFollowupNormalResolveLegality({ detail, gap: null, nowMs })
  if (!legality.ok) return legality
  const retest = await evaluateOwnerFollowupRetestGate(
    retestGate,
    retestContext(detail, legality.basis, resolved.cohort === OWNER_FOLLOWUP_COHORTS.LEGACY
      ? 'legacy_normal_auto_resolve' : 'unknown_birth_normal_auto_resolve'),
  )
  if (!retest.ok) return retest
  return {
    ok: true,
    cohort: resolved.cohort,
    path: 'normal_auto_resolve',
    basis: legality.basis,
    retestVerified: true,
    humanRequested: false,
    createsGenericGovernance: false,
  }
}

export async function evaluateOwnerFollowupAction(options = {}) {
  const action = options.action
  if (action === 'classify') return evaluateOwnerFollowupClassify(options)
  if (action === 'custody') return evaluateOwnerFollowupCustodyAction(options)
  if (action === 'resolve') return evaluateOwnerFollowupPreResolve(options)
  if (action === 'escalate_to_human') return evaluateOwnerFollowupAutoEscalate(options)
  if (action === 'reconcile') return { ok: true, action: 'reconcile' }
  return fail('unsupported_operation', `unsupported owner follow-up action ${String(action)}`)
}
