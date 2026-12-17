/**
 * AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1 CTR-OF-004/006 — closed packet,
 * request-key derivation, and authoritative detail/ownerFollowup validation.
 *
 * Pure data/validation only: no I/O, no credential handling, no authority
 * minting. The Svc detail read is the sole source of deadline/round/state;
 * nothing here scans timelines or invents responsibility.
 */
import { createHash } from 'node:crypto'

export const OWNER_FOLLOWUP_PHASE = 'OWNER_FOLLOWUP'
export const OWNER_FOLLOWUP_REASONS = Object.freeze(['RECHECK', 'OWNER_CHANGED', 'DEADLINE'])
const REASON_SET = new Set(OWNER_FOLLOWUP_REASONS)
export const OWNER_FOLLOWUP_MIN_ROUND = 1
export const OWNER_FOLLOWUP_MAX_ROUND = 3
export const OWNER_FOLLOWUP_PACKET_FIELDS = Object.freeze([
  'phase', 'workflowInstanceId', 'nodeVisitId', 'assistanceCaseId',
  'ownerPrincipalId', 'round', 'reason',
])

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

export function isCanonicalUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value)
}

export function canonicalUuid(value) {
  return isCanonicalUuid(value) ? value.toLowerCase() : undefined
}

export function isRfc3339(value) {
  return typeof value === 'string' && RFC3339_RE.test(value) && Number.isFinite(Date.parse(value))
}

function sameUuid(left, right) {
  return isCanonicalUuid(left) && isCanonicalUuid(right) && left.toLowerCase() === right.toLowerCase()
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function detailAccessAllows(value) {
  if (value === undefined || value === null || value === '' || value === false) return false
  if (value === true) return true
  if (typeof value === 'string') {
    return !['none', 'denied', 'disabled', 'revoked', 'forbidden', 'inactive'].includes(value.toLowerCase())
  }
  if (plainObject(value)) {
    if (Object.keys(value).length === 0) return false
    if (value.allowed === false || value.granted === false || value.enabled === false
      || value.active === false || value.visible === false || value.owner === false) {
      return false
    }
    if (typeof value.status === 'string'
      && ['NONE', 'DENIED', 'DISABLED', 'REVOKED', 'FORBIDDEN', 'INACTIVE'].includes(value.status.toUpperCase())) {
      return false
    }
    return true
  }
  return false
}

function detailGrantAllows(value) {
  return detailAccessAllows(value)
}

/**
 * Validate the exact closed `POST /workflow-execution/owner-assistance-followups`
 * object. Returns the canonical (lowercased-UUID) packet; the supplemental key
 * and digest are always derived from the canonical form so a case-only UUID
 * variation cannot create a second key or bypass conflict detection.
 */
export function validateOwnerFollowupPacket(body) {
  if (!plainObject(body)) return { ok: false, code: 'invalid_arguments', detail: 'body must be a JSON object' }
  const keys = Object.keys(body)
  if (keys.length !== OWNER_FOLLOWUP_PACKET_FIELDS.length
    || !OWNER_FOLLOWUP_PACKET_FIELDS.every((field) => Object.hasOwn(body, field))) {
    return { ok: false, code: 'invalid_arguments', detail: 'body must contain exactly the closed follow-up fields' }
  }
  if (body.phase !== OWNER_FOLLOWUP_PHASE) {
    return { ok: false, code: 'invalid_arguments', detail: 'phase must be OWNER_FOLLOWUP' }
  }
  for (const field of ['workflowInstanceId', 'nodeVisitId', 'assistanceCaseId', 'ownerPrincipalId']) {
    if (!isCanonicalUuid(body[field])) {
      return { ok: false, code: 'invalid_arguments', detail: `${field} must be a canonical UUID` }
    }
  }
  if (!Number.isInteger(body.round) || body.round < OWNER_FOLLOWUP_MIN_ROUND || body.round > OWNER_FOLLOWUP_MAX_ROUND) {
    return { ok: false, code: 'invalid_arguments', detail: 'round must be an integer 1..3' }
  }
  if (!REASON_SET.has(body.reason)) {
    return { ok: false, code: 'invalid_arguments', detail: 'reason must be RECHECK, OWNER_CHANGED, or DEADLINE' }
  }
  const packet = Object.freeze({
    phase: OWNER_FOLLOWUP_PHASE,
    workflowInstanceId: body.workflowInstanceId.toLowerCase(),
    nodeVisitId: body.nodeVisitId.toLowerCase(),
    assistanceCaseId: body.assistanceCaseId.toLowerCase(),
    ownerPrincipalId: body.ownerPrincipalId.toLowerCase(),
    round: body.round,
    reason: body.reason,
  })
  return { ok: true, packet }
}

/** Unique supplemental request key: wfassist-followup-<case>-<owner>-<round>. */
export function ownerFollowupRequestId(packet) {
  if (!plainObject(packet)) throw new TypeError('owner-followup: packet is required')
  return `wfassist-followup-${String(packet.assistanceCaseId).toLowerCase()}-${String(packet.ownerPrincipalId).toLowerCase()}-${packet.round}`
}

/** Canonical request digest (same key must carry the same identity and body). */
export function ownerFollowupRequestDigest(packet) {
  const canonical = [
    OWNER_FOLLOWUP_PHASE,
    String(packet.workflowInstanceId).toLowerCase(),
    String(packet.nodeVisitId).toLowerCase(),
    String(packet.assistanceCaseId).toLowerCase(),
    String(packet.ownerPrincipalId).toLowerCase(),
    packet.round,
    packet.reason,
  ]
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

function fail(code, detail) {
  return { ok: false, code, ...(detail === undefined ? {} : { detail }) }
}

/**
 * CTR-OF-006 readback validation. Accepts `detail.ownerFollowup.round` 0..3
 * (round 0 is a projection only and never triggers execution) while the
 * execution round itself stays 1..3. Ordinary PENDING/WAITING work is allowed
 * only before the authoritative deadline; DEADLINE requires matching
 * GOV_REQUIRED. Any missing/mismatched/terminal field stops automatic writes.
 */
export function validateOwnerFollowupDetail(response, expected, { nowMs = Date.now() } = {}) {
  if (!plainObject(expected)) return fail('invalid_arguments', 'expected context is required')
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    return fail('detail_unavailable', 'detail response is not an object')
  }
  if (response.ok !== true) {
    return fail(response.error?.code ?? 'detail_unavailable', 'detail read was not successful')
  }
  const body = response.result
  if (!plainObject(body)) return fail('detail_invalid', 'detail result is not an object')
  if (!sameUuid(body.assistanceCaseId, expected.assistanceCaseId)) {
    return fail('detail_case_mismatch', 'detail assistanceCaseId does not match the accepted case')
  }
  if (!sameUuid(body.workflowInstanceId, expected.workflowInstanceId)) {
    return fail('detail_instance_mismatch', 'detail workflowInstanceId does not match the accepted instance')
  }
  if (body.nodeVisitId === undefined) {
    return fail('detail_visit_missing', 'detail nodeVisitId is required')
  }
  if (!sameUuid(body.nodeVisitId, expected.nodeVisitId)) {
    return fail('detail_visit_mismatch', 'detail nodeVisitId does not match the accepted visit')
  }
  const access = body.currentAccess ?? body.access
    ?? (body.visibility === 'full' || body.visibility === 'owner' ? body.visibility : undefined)
  if (!detailAccessAllows(access)) {
    return fail('detail_access_missing', 'current access is missing or not owner-visible')
  }
  for (const grantField of ['currentGrant', 'ownerGrant']) {
    if (Object.hasOwn(body, grantField) && !detailGrantAllows(body[grantField])) {
      return fail('detail_grant_missing', `${grantField} does not grant current authority`)
    }
  }
  for (const booleanGrantField of ['canAct', 'authorized']) {
    if (Object.hasOwn(body, booleanGrantField) && body[booleanGrantField] !== true) {
      return fail('detail_grant_missing', `${booleanGrantField} does not grant current authority`)
    }
  }
  if (!Number.isInteger(body.workflowStateVersion) || body.workflowStateVersion < 1) {
    return fail('detail_version_missing', 'workflowStateVersion must be a positive integer')
  }
  if (expected.expectedWorkflowStateVersion !== undefined
    && body.workflowStateVersion !== expected.expectedWorkflowStateVersion) {
    return fail('detail_version_changed', 'workflowStateVersion no longer matches the suggestion basis')
  }
  if (typeof body.requestCommandId !== 'string' || body.requestCommandId === '') {
    return fail('detail_request_command_missing', 'requestCommandId is required')
  }
  if (body.decisionCohort === undefined || body.decisionCohort === null || body.decisionCohort === '') {
    return fail('detail_cohort_missing', 'decisionCohort is required')
  }
  if (body.decisionRevision !== undefined && body.decisionRevision !== null
    && !(Number.isInteger(body.decisionRevision) && body.decisionRevision >= 0)) {
    return fail('detail_revision_invalid', 'decisionRevision must be a non-negative integer when present')
  }
  const decisionRevision = Number.isInteger(body.decisionRevision) && body.decisionRevision >= 0
    ? body.decisionRevision : null
  if (expected.expectedDecisionRevision !== undefined && decisionRevision !== expected.expectedDecisionRevision) {
    return fail('detail_revision_changed', 'decisionRevision no longer matches the suggestion basis')
  }
  const followup = body.ownerFollowup
  if (!plainObject(followup)) return fail('detail_owner_followup_missing', 'ownerFollowup is required')
  if (!sameUuid(followup.ownerPrincipalId, expected.ownerPrincipalId)) {
    return fail('owner_followup_principal_mismatch', 'ownerFollowup.ownerPrincipalId does not match')
  }
  if (!Number.isInteger(followup.round) || followup.round < 0 || followup.round > OWNER_FOLLOWUP_MAX_ROUND) {
    return fail('owner_followup_round_invalid', 'ownerFollowup.round must be an integer 0..3')
  }
  if (followup.round === 0) {
    return fail('owner_followup_round_zero', 'round=0 is an awaiting-first-check projection only')
  }
  if (!Number.isInteger(expected.round) || expected.round < OWNER_FOLLOWUP_MIN_ROUND
    || expected.round > OWNER_FOLLOWUP_MAX_ROUND) {
    return fail('invalid_arguments', 'execution round must be an integer 1..3')
  }
  if (followup.round !== expected.round) {
    return fail('owner_followup_round_mismatch', 'ownerFollowup.round does not match the accepted round')
  }
  if (!REASON_SET.has(followup.reason) || !REASON_SET.has(expected.reason)
    || followup.reason !== expected.reason) {
    return fail('owner_followup_reason_mismatch', 'ownerFollowup.reason does not match the accepted reason')
  }
  if (typeof followup.state !== 'string' || followup.state === '') {
    return fail('owner_followup_state_missing', 'ownerFollowup.state is required')
  }
  if (!isRfc3339(followup.deadlineAt)) {
    return fail('owner_followup_deadline_invalid', 'ownerFollowup.deadlineAt must be RFC3339')
  }
  if (followup.nextCheckAt !== null && !isRfc3339(followup.nextCheckAt)) {
    return fail('owner_followup_next_check_invalid', 'ownerFollowup.nextCheckAt must be RFC3339 or null')
  }
  const deadlineMs = Date.parse(followup.deadlineAt)
  if (expected.reason === 'DEADLINE') {
    if (body.status !== 'GOV_REQUIRED' || followup.state !== 'GOV_REQUIRED') {
      return fail('owner_followup_not_gov_required', 'DEADLINE requires matching case and follow-up GOV_REQUIRED state')
    }
  } else {
    if (body.status !== 'OWNER_PENDING') {
      return fail('detail_status_not_owner_pending', 'case is not OWNER_PENDING')
    }
    if (followup.state !== 'PENDING' && followup.state !== 'WAITING') {
      return fail('owner_followup_state_not_executable', `ownerFollowup.state ${followup.state} is not PENDING/WAITING`)
    }
    if (!(nowMs < deadlineMs)) {
      return fail('owner_followup_deadline_passed', 'ordinary follow-up is only allowed before the deadline')
    }
  }
  return {
    ok: true,
    detail: body,
    basis: Object.freeze({
      workflowStateVersion: body.workflowStateVersion,
      requestCommandId: body.requestCommandId,
      decisionCohort: body.decisionCohort,
      decisionRevision,
      ownerFollowup: {
        ownerPrincipalId: followup.ownerPrincipalId.toLowerCase(),
        round: followup.round,
        reason: followup.reason,
        state: followup.state,
        deadlineAt: followup.deadlineAt,
        nextCheckAt: followup.nextCheckAt,
      },
    }),
  }
}

/**
 * Existing STOP, managed effect descriptor, Owner obligation, governance
 * binding, PPR, GCR or pending old write requires its original path. This
 * restricted channel never downgrades or proxies those paths.
 */
export function requiresSpecialPath(detail) {
  if (!plainObject(detail)) return { required: true, reason: 'detail_unavailable' }
  if (detail.stop === true || detail.status === 'STOP' || detail.ownerFollowup?.state === 'STOP') {
    return { required: true, reason: 'stop' }
  }
  const flags = [
    ['governanceBinding', 'governance_binding'],
    ['governanceTerminalProof', 'governance_binding'],
    ['governanceChildReview', 'governance_binding'],
    ['managedEffectDescriptor', 'managed_effect_descriptor'],
    ['ownerObligation', 'owner_obligation'],
    ['ppr', 'ppr'],
    ['pendingPreAdmissionRecovery', 'ppr'],
    ['gcr', 'gcr'],
    ['pendingWrite', 'pending_write'],
    ['pendingOperation', 'pending_write'],
    ['pendingOldWrite', 'pending_write'],
  ]
  for (const [key, reason] of flags) {
    const value = detail[key]
    if (value !== undefined && value !== null && value !== false) return { required: true, reason }
  }
  return { required: false }
}
