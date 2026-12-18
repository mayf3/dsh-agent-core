/**
 * AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1 CTR-OF-008 — independent re-test of
 * the original failure condition, original-execution recovery gate and
 * independent acceptance/delivery completion gate.
 *
 * Pure policy plus a read-only receipt acquisition seam. The verifier
 * identity, source and authorized role are pre-bound by the installer and
 * MUST be distinct from the proposer. A re-test never replays business side
 * effects: it only verifies a structured receipt against the exact bound
 * coordinates and the trusted original execution record.
 */

import { isCanonicalUuid, isRfc3339 } from './owner-assistance-followup-contract.js'

export const RETEST_RECEIPT_KIND = 'owner-followup-independent-retest-receipt'
export const RETEST_RECEIPT_VERSION = 1
export const OWNER_FOLLOWUP_AUTHORITATIVE_RESOLVE_SCOPE = 'ASSISTANCE_BLOCK_ONLY'

const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/

const TERMINATED_TERMINATIONS = new Set([
  'TERMINATED', 'TERMINAL', 'TERMINATION_CONFIRMED', 'COMPLETED', 'FAILED',
  'CANCELLED', 'CANCELED', 'ABORTED', 'REJECTED', 'SETTLED', 'SUCCEEDED',
])

const FORBIDDEN_TERMINATIONS = new Set([
  'EVICTED', 'DISCARDED', 'NEVER_EXISTED', 'NEVEREXISTED', 'NO_RECORD',
  'MISSING', 'NOT_FOUND', 'ABSENT', 'LOST', 'PENDING', 'RUNNING', 'ACTIVE',
  'IN_PROGRESS', 'UNKNOWN', 'EFFECT_UNKNOWN', 'OUTCOME_UNKNOWN', 'INDETERMINATE',
])

const EFFECT_FACT_KINDS = new Set(['NO_EFFECT', 'NO_BUSINESS_EFFECT', 'RECONCILED'])

const EFFECT_EXISTS_STATES = new Set([
  'APPLIED', 'COMMITTED', 'EFFECT_EXISTS', 'EXISTS', 'DELIVERED', 'SUCCEEDED',
])

const EFFECT_UNKNOWN_STATES = new Set([
  'UNKNOWN', 'EFFECT_UNKNOWN', 'OUTCOME_UNKNOWN', 'INDETERMINATE', 'AMBIGUOUS',
])

const COORDINATE_FIELDS = Object.freeze([
  'workflowInstanceId', 'nodeVisitId', 'assistanceCaseId', 'ownerPrincipalId',
  'round', 'requestCommandId', 'decisionCohort',
  'expectedWorkflowStateVersion', 'decisionRevision', 'decisionRevisionAbsent',
])

const UUID_FIELDS = Object.freeze([
  'workflowInstanceId', 'nodeVisitId', 'assistanceCaseId', 'ownerPrincipalId',
])

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(code, detail, extra = {}) {
  return { ok: false, code, ...(detail === undefined ? {} : { detail }), ...extra }
}

function isBoundedRef(value) {
  return typeof value === 'string' && SAFE_REF_RE.test(value)
}

function isNonEmptyString(value, maxLength = 65_536) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maxLength
}

function canonicalUuid(value) {
  return isCanonicalUuid(value) ? value.toLowerCase() : undefined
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

function cloneJson(value) {
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return undefined
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// ── installer pre-bound configuration ───────────────────────────────────────

function normalizeIdentityRef(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 256) return undefined
  return trimmed
}

/**
 * Normalize the installer pre-registered proposer/verifier separation binding.
 * Missing configuration and proposer==verifier both fail closed.
 */
export function normalizeRetestInstallerBinding(binding) {
  if (!plainObject(binding)) {
    return fail('independent_retest_unconfigured', 'pre-bound independent retest configuration is required')
  }
  const proposerRaw = plainObject(binding.proposer) ? binding.proposer : {}
  const verifierRaw = plainObject(binding.verifier) ? binding.verifier : {}
  const proposerId = normalizeIdentityRef(
    binding.proposerId ?? proposerRaw.proposerId ?? proposerRaw.principalId ?? proposerRaw.id
      ?? (typeof binding.proposer === 'string' ? binding.proposer : undefined),
  )
  const verifierId = normalizeIdentityRef(
    binding.verifierId ?? verifierRaw.verifierId ?? verifierRaw.principalId ?? verifierRaw.id
      ?? (typeof binding.verifier === 'string' ? binding.verifier : undefined),
  )
  if (proposerId === undefined) {
    return fail('independent_retest_unconfigured', 'installer-bound proposer identity is required')
  }
  if (verifierId === undefined) {
    return fail('independent_retest_unconfigured', 'installer-bound verifier identity is required')
  }
  if (proposerId.toLowerCase() === verifierId.toLowerCase()) {
    return fail('retest_verifier_not_separated', 'independent re-test verifier must be distinct from the proposer')
  }
  const source = normalizeIdentityRef(binding.source ?? verifierRaw.source ?? binding.verifierSource)
  if (source === undefined) {
    return fail('independent_retest_unconfigured', 'installer-bound verifier source is required')
  }
  const authorizedRole = normalizeIdentityRef(
    binding.authorizedRole ?? verifierRaw.authorizedRole ?? binding.verifierAuthorizedRole,
  )
  if (authorizedRole === undefined) {
    return fail('independent_retest_unconfigured', 'installer-bound verifier authorized role is required')
  }
  return {
    ok: true,
    binding: Object.freeze({
      proposerId,
      verifierId,
      source,
      authorizedRole,
    }),
    trustedOriginalExecution: binding.trustedOriginalExecution ?? binding.originalExecution
      ?? binding.trustedExecutionRecord,
  }
}

// ── coordinate binding ──────────────────────────────────────────────────────

function normalizeDecisionCohort(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (plainObject(value)) {
    if (Object.keys(value).length === 0) return undefined
    return cloneJson(value)
  }
  return undefined
}

/** Normalize and validate the exact CTR-OF-008 coordinate binding. */
export function normalizeRetestCoordinates(context) {
  const raw = plainObject(context?.coordinates) ? context.coordinates : context
  if (!plainObject(raw)) return fail('invalid_arguments', 'retest coordinates are required')
  const coordinates = {}
  for (const field of UUID_FIELDS) {
    const canonical = canonicalUuid(raw[field])
    if (canonical === undefined) {
      return fail('retest_coordinate_invalid', `${field} must be a canonical UUID`)
    }
    coordinates[field] = canonical
  }
  if (!Number.isInteger(raw.round) || raw.round < 1 || raw.round > 3) {
    return fail('retest_coordinate_invalid', 'round must be an integer 1..3')
  }
  coordinates.round = raw.round
  if (!isNonEmptyString(raw.requestCommandId, 256)) {
    return fail('retest_coordinate_invalid', 'requestCommandId is required')
  }
  coordinates.requestCommandId = raw.requestCommandId
  const cohort = normalizeDecisionCohort(raw.decisionCohort)
  if (cohort === undefined) {
    return fail('retest_coordinate_invalid', 'decisionCohort is required')
  }
  coordinates.decisionCohort = cohort
  if (!Number.isInteger(raw.expectedWorkflowStateVersion) || raw.expectedWorkflowStateVersion < 1) {
    return fail('retest_coordinate_invalid', 'expectedWorkflowStateVersion must be a positive integer')
  }
  coordinates.expectedWorkflowStateVersion = raw.expectedWorkflowStateVersion
  const revisionIsInteger = Number.isInteger(raw.decisionRevision) && raw.decisionRevision >= 0
  const revisionRaw = raw.decisionRevision
  if (!revisionIsInteger && revisionRaw !== undefined && revisionRaw !== null) {
    return fail('retest_coordinate_invalid', 'decisionRevision must be a non-negative integer when present')
  }
  if (revisionIsInteger) {
    if (raw.decisionRevisionAbsent === true) {
      return fail('retest_coordinate_invalid', 'decisionRevision and decisionRevisionAbsent contradict')
    }
    coordinates.decisionRevision = raw.decisionRevision
    coordinates.decisionRevisionAbsent = false
  } else {
    if (raw.decisionRevisionAbsent !== true) {
      return fail('retest_revision_marker_missing', 'an absent decisionRevision must be explicitly marked with decisionRevisionAbsent=true')
    }
    coordinates.decisionRevision = null
    coordinates.decisionRevisionAbsent = true
  }
  return { ok: true, coordinates: Object.freeze(coordinates) }
}

function compareCoordinates(receiptCoordinates, boundCoordinates) {
  for (const field of COORDINATE_FIELDS) {
    const left = receiptCoordinates[field]
    const right = boundCoordinates[field]
    if (canonicalJson(left) !== canonicalJson(right)) {
      return fail('retest_coordinate_mismatch', `retest receipt ${field} does not match the exact binding`, { field })
    }
  }
  return { ok: true }
}

// ── trusted original execution record ───────────────────────────────────────

function terminationToken(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : ''
}

function normalizeTrustedOriginalExecution(record) {
  if (!plainObject(record)) {
    return fail('original_execution_record_missing', 'trusted original execution record is required')
  }
  if (record.evicted === true || record.neverExisted === true || record.never_existed === true
    || record.missing === true || record.noRecord === true || record.lost === true
    || record.pending === true || record.recorded === false || record.settled === false) {
    return fail('original_attempt_not_terminated', 'original attempt is not terminated with a settled fact')
  }
  const stateToken = terminationToken(record.state ?? record.status ?? record.executionState)
  if (FORBIDDEN_TERMINATIONS.has(stateToken)) {
    return fail('original_attempt_not_terminated', `original attempt state ${stateToken} is not a settled termination`, {
      state: stateToken,
    })
  }
  const operationRef = record.originalOperationRef ?? record.operationRef
  if (!isBoundedRef(operationRef)) {
    return fail('original_execution_record_invalid', 'trusted originalOperationRef is required')
  }
  const attemptRef = record.attemptRef
  if (!isBoundedRef(attemptRef)) {
    return fail('original_execution_record_invalid', 'trusted attemptRef is required')
  }
  if (!isNonEmptyString(record.termination)) {
    return fail('original_attempt_not_terminated', 'trusted original attempt termination is required')
  }
  const termination = terminationToken(record.termination)
  if (FORBIDDEN_TERMINATIONS.has(termination)) {
    return fail('original_attempt_not_terminated', `termination ${termination} is not a settled termination`, {
      termination,
    })
  }
  if (!TERMINATED_TERMINATIONS.has(termination)) {
    return fail('original_attempt_not_terminated', `termination ${termination} does not prove the original attempt terminated`, {
      termination,
    })
  }
  return {
    ok: true,
    originalExecution: Object.freeze({
      originalOperationRef: operationRef,
      attemptRef,
      termination: record.termination,
    }),
  }
}

// ── independent receipt verification ────────────────────────────────────────

function extractReceiptVerifier(receipt) {
  const verifier = plainObject(receipt.verifier) ? receipt.verifier : receipt
  return {
    verifierId: normalizeIdentityRef(verifier.verifierId ?? verifier.principalId ?? verifier.id),
    source: normalizeIdentityRef(verifier.source ?? receipt.source ?? verifier.verifierSource),
    authorizedRole: normalizeIdentityRef(verifier.authorizedRole ?? receipt.authorizedRole),
    proposerId: normalizeIdentityRef(receipt.proposerId),
  }
}

function extractEffectFact(receipt) {
  const fact = plainObject(receipt.effectFact) ? receipt.effectFact : receipt.effectVerification
  if (!plainObject(fact)) {
    return fail('independent_effect_fact_required', 'independent no-effect or reconciled fact is required')
  }
  if (fact.independent !== true) {
    return fail('independent_effect_fact_required', 'original effect fact must be independently verified')
  }
  const kind = typeof fact.kind === 'string' ? fact.kind.trim().toUpperCase() : ''
  if (!EFFECT_FACT_KINDS.has(kind)) {
    return fail('effect_fact_invalid', 'effectFact.kind must be NO_EFFECT or RECONCILED')
  }
  const evidenceRef = fact.evidenceRef ?? fact.ref ?? fact.receiptRef
  if (!isBoundedRef(evidenceRef)) {
    return fail('effect_fact_evidence_missing', 'effectFact requires a bounded evidence reference')
  }
  return { ok: true, effectFact: Object.freeze({ kind, independent: true, evidenceRef }) }
}

function checkReceiptTiming(receipt, nowMs) {
  if (!isRfc3339(receipt.checkedAt) || !isRfc3339(receipt.expiresAt)) {
    return fail('retest_receipt_time_invalid', 'receipt checkedAt and expiresAt must be RFC3339')
  }
  if (!Number.isFinite(nowMs)) return fail('invalid_arguments', 'nowMs must be a finite millisecond time')
  const checkedAtMs = Date.parse(receipt.checkedAt)
  const expiresAtMs = Date.parse(receipt.expiresAt)
  if (!(checkedAtMs < expiresAtMs)) {
    return fail('retest_receipt_time_invalid', 'receipt checkedAt must precede expiresAt')
  }
  if (nowMs < checkedAtMs) return fail('retest_receipt_not_yet_valid', 'receipt checkedAt is in the future')
  if (!(nowMs < expiresAtMs)) return fail('retest_receipt_expired', 'receipt has expired')
  return { ok: true, checkedAtMs, expiresAtMs }
}

/**
 * Verify one independent re-test receipt field-by-field against the installer
 * binding, the exact coordinate binding and the trusted original execution
 * record. Missing config, self-reported/foreign receipts, expiry, wrong
 * case/version, evicted/never_existed/lost/pending state and replay of the
 * business effect are all rejected.
 */
export function verifyOwnerFollowupIndependentRetest({
  context, coordinates, installerBinding, receipt, trustedOriginalExecution, nowMs = Date.now(),
} = {}) {
  const bindingResult = normalizeRetestInstallerBinding(installerBinding)
  if (!bindingResult.ok) return bindingResult
  const bound = bindingResult.binding
  const coordinateResult = normalizeRetestCoordinates(coordinates ?? context)
  if (!coordinateResult.ok) return coordinateResult
  const coordinatesBound = coordinateResult.coordinates
  const originalResult = normalizeTrustedOriginalExecution(
    trustedOriginalExecution ?? bindingResult.trustedOriginalExecution,
  )
  if (!originalResult.ok) return originalResult

  if (!plainObject(receipt)) return fail('retest_receipt_unverifiable', 're-test receipt is required')
  if (receipt.kind !== RETEST_RECEIPT_KIND) {
    return fail('retest_receipt_unverifiable', 're-test receipt kind is not recognized')
  }
  if (receipt.version !== RETEST_RECEIPT_VERSION) {
    return fail('retest_receipt_version_unsupported', 're-test receipt version is not supported')
  }
  if (!isBoundedRef(receipt.receiptRef)) {
    return fail('retest_receipt_unverifiable', 're-test receipt requires a bounded receiptRef')
  }
  if (receipt.selfReported === true || receipt.reportedBySelf === true) {
    return fail('retest_receipt_self_reported', 'self-reported receipt is not an independent verification')
  }
  if (receipt.businessEffectReplayed === true) {
    return fail('retest_business_effect_replayed', 'independent re-test must not replay business side effects')
  }
  if (receipt.businessEffectReplayed !== false) {
    return fail('retest_replay_declaration_missing', 'receipt must declare businessEffectReplayed=false')
  }

  const verifier = extractReceiptVerifier(receipt)
  if (verifier.verifierId === undefined || verifier.source === undefined || verifier.authorizedRole === undefined) {
    return fail('retest_receipt_unverifiable', 're-test receipt verifier identity, source and role are required')
  }
  if (verifier.verifierId.toLowerCase() === bound.proposerId.toLowerCase()) {
    return fail('retest_verifier_not_separated', 'receipt verifier is the proposer')
  }
  if (verifier.verifierId.toLowerCase() !== bound.verifierId.toLowerCase()) {
    return fail('retest_verifier_unbound', 'receipt verifier is not the installer-bound verifier')
  }
  if (verifier.source !== bound.source) {
    return fail('retest_source_unverified', 'receipt source is not the installer-bound source')
  }
  if (verifier.authorizedRole !== bound.authorizedRole) {
    return fail('retest_role_unauthorized', 'receipt verifier role is not installer-authorized')
  }

  const receiptCoordinateSource = plainObject(receipt.coordinates) ? receipt.coordinates : receipt
  const receiptCoordinates = normalizeRetestCoordinates(receiptCoordinateSource)
  if (!receiptCoordinates.ok) return receiptCoordinates
  const coordinateMatch = compareCoordinates(receiptCoordinates.coordinates, coordinatesBound)
  if (!coordinateMatch.ok) return coordinateMatch

  const receiptOriginalSource = plainObject(receipt.originalExecution)
    ? receipt.originalExecution : receipt
  const receiptOriginal = normalizeTrustedOriginalExecution(receiptOriginalSource)
  if (!receiptOriginal.ok) return receiptOriginal
  for (const field of ['originalOperationRef', 'attemptRef', 'termination']) {
    if (receiptOriginal.originalExecution[field] !== originalResult.originalExecution[field]) {
      return fail('retest_original_execution_mismatch', `receipt ${field} does not match the trusted original execution record`, { field })
    }
  }

  if (receipt.blockerCleared !== true) {
    return fail('retest_blocker_not_cleared', 'original failure blocker is not verified cleared')
  }
  const effectFact = extractEffectFact(receipt)
  if (!effectFact.ok) return effectFact
  const timing = checkReceiptTiming(receipt, nowMs)
  if (!timing.ok) return timing

  const evidence = Object.freeze({
    verified: true,
    receiptRef: receipt.receiptRef,
    verifier: Object.freeze({ ...bound }),
    coordinates: coordinatesBound,
    originalExecution: originalResult.originalExecution,
    effectFact: effectFact.effectFact,
    blockerCleared: true,
    businessEffectReplayed: false,
    checkedAt: receipt.checkedAt,
    expiresAt: receipt.expiresAt,
    receipt: Object.freeze(cloneJson(receipt)),
  })
  return { ok: true, verified: true, evidence }
}

async function resolveTrustedOriginalExecution(source) {
  if (typeof source === 'function') {
    try {
      return normalizeTrustedOriginalExecution(await source())
    } catch {
      return fail('original_execution_record_missing', 'trusted original execution record is unavailable')
    }
  }
  return normalizeTrustedOriginalExecution(source)
}

function extractObtainedReceipt(obtained) {
  if (!plainObject(obtained)) return undefined
  if (plainObject(obtained.receipt)) return obtained.receipt
  if (obtained.kind === RETEST_RECEIPT_KIND) return obtained
  return undefined
}

/**
 * Build the pluggable CTR-OF-008 gate used by `evaluateOwnerFollowupRetestGate`.
 * `obtainReceipt` is the installer-bound read-only verifier seam; it must be
 * supplied with pre-bound config. Binding, termination and receipt validity
 * are re-checked immediately before the verified result is returned.
 */
export function createOwnerFollowupIndependentRetestGate({
  installerBinding, obtainReceipt, trustedOriginalExecution, clock = () => Date.now(),
} = {}) {
  const bindingResult = normalizeRetestInstallerBinding(installerBinding)
  const originalSource = trustedOriginalExecution ?? (bindingResult.ok ? bindingResult.trustedOriginalExecution : undefined)

  async function revalidate(context, evidence) {
    if (!plainObject(evidence) || !plainObject(evidence.receipt)) {
      return fail('retest_receipt_unverifiable', 're-test evidence is required for revalidation')
    }
    const nowMs = typeof clock === 'function' ? clock() : Date.now()
    if (!bindingResult.ok) return bindingResult
    const original = await resolveTrustedOriginalExecution(originalSource)
    if (!original.ok) return original
    return verifyOwnerFollowupIndependentRetest({
      context,
      installerBinding: installerBinding,
      receipt: evidence.receipt,
      trustedOriginalExecution: original.originalExecution,
      nowMs,
    })
  }

  async function verify(context) {
    if (!bindingResult.ok) return bindingResult
    const coordinateResult = normalizeRetestCoordinates(context)
    if (!coordinateResult.ok) return coordinateResult
    const initialOriginal = await resolveTrustedOriginalExecution(originalSource)
    if (!initialOriginal.ok) return initialOriginal
    if (typeof obtainReceipt !== 'function') {
      return fail('independent_retest_unconfigured', 'installer-bound independent verifier receipt seam is required')
    }
    let obtained
    try {
      obtained = await obtainReceipt(Object.freeze({
        path: context?.path,
        coordinates: coordinateResult.coordinates,
        originalExecution: initialOriginal.originalExecution,
      }))
    } catch (error) {
      return fail('independent_retest_unavailable', 'independent verifier receipt could not be obtained', {
        errorCode: typeof error?.code === 'string' ? error.code : undefined,
      })
    }
    if (obtained?.ok === false) {
      return fail(
        typeof obtained.code === 'string' && obtained.code !== '' ? obtained.code : 'independent_retest_unavailable',
        'independent verifier did not produce a verified receipt',
      )
    }
    const receipt = extractObtainedReceipt(obtained)
    if (receipt === undefined) {
      return fail('retest_receipt_unverifiable', 'independent verifier returned no recognizable receipt')
    }
    // Immediately before use: re-read the trusted original execution record,
    // re-check termination/binding and check current time freshness.
    const freshOriginal = await resolveTrustedOriginalExecution(originalSource)
    if (!freshOriginal.ok) return freshOriginal
    if (canonicalJson(freshOriginal.originalExecution) !== canonicalJson(initialOriginal.originalExecution)) {
      return fail('retest_original_execution_changed', 'trusted original execution record changed before use')
    }
    const nowMs = typeof clock === 'function' ? clock() : Date.now()
    return verifyOwnerFollowupIndependentRetest({
      coordinates: coordinateResult.coordinates,
      installerBinding: installerBinding,
      receipt,
      trustedOriginalExecution: freshOriginal.originalExecution,
      nowMs,
    })
  }

  return Object.freeze({ verify, revalidate })
}

/** Re-check previously obtained evidence immediately before using it. */
export function revalidateOwnerFollowupRetestEvidenceForUse({
  evidence, context, coordinates, installerBinding, trustedOriginalExecution, nowMs = Date.now(),
} = {}) {
  if (!plainObject(evidence)) return fail('retest_evidence_missing', 'verified re-test evidence is required')
  const receipt = plainObject(evidence.receipt) ? evidence.receipt : evidence
  return verifyOwnerFollowupIndependentRetest({
    context,
    coordinates,
    installerBinding,
    receipt,
    trustedOriginalExecution,
    nowMs,
  })
}

// ── original execution recovery gate ────────────────────────────────────────

function collectEffectFacts(effect, originalRaw) {
  const states = []
  let exists = false
  let unknown = false
  const addState = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return
    states.push(value.trim().toUpperCase())
  }
  const inspect = (source, depth = 0) => {
    if (depth > 3 || !plainObject(source)) return
    addState(source.state ?? source.status ?? source.outcome)
    addState(source.effectState)
    addState(source.originalEffectState)
    if (source.effectExists === true || source.exists === true) exists = true
    if (source.effectUnknown === true || source.unknown === true) unknown = true
    if (source.effect !== undefined) {
      if (plainObject(source.effect)) {
        addState(source.effect.state ?? source.effect.status ?? source.effect.outcome)
        if (source.effect.exists === true) exists = true
        if (source.effect.unknown === true) unknown = true
      } else {
        addState(source.effect)
      }
    }
    if (plainObject(source.originalEffect)) inspect(source.originalEffect, depth + 1)
  }
  inspect(effect)
  inspect(originalRaw)
  for (const state of states) {
    if (EFFECT_EXISTS_STATES.has(state)) exists = true
    if (EFFECT_UNKNOWN_STATES.has(state)) unknown = true
  }
  return { exists, unknown, states }
}

function evaluateWecV5({ wecV5, original }) {
  if (!plainObject(wecV5)) {
    return fail('wec_recovery_evidence_missing', 'WEC V5 recovery evidence is required')
  }
  if (wecV5.version !== 5) {
    return fail('wec_version_unsupported', 'WEC recovery evidence must be V5')
  }
  if (!isBoundedRef(wecV5.attemptRef)) {
    return fail('wec_attempt_missing', 'WEC V5 evidence requires the exact attemptRef')
  }
  if (wecV5.attemptRef !== original.attemptRef) {
    return fail('wec_attempt_mismatch', 'WEC V5 attemptRef does not match the original attempt')
  }
  if (wecV5.originalOperationRef !== undefined
    && wecV5.originalOperationRef !== original.originalOperationRef) {
    return fail('wec_operation_mismatch', 'WEC V5 originalOperationRef does not match the original operation')
  }
  if (wecV5.evicted === true || wecV5.neverExisted === true || wecV5.never_existed === true) {
    return fail('wec_attempt_not_settled', 'evicted or never_existed attempt cannot be treated as settled')
  }
  const state = terminationToken(wecV5.state ?? wecV5.status ?? wecV5.outcome)
  if (state === 'EVICTED' || state === 'DISCARDED') {
    return fail('wec_attempt_not_settled', 'evicted original attempt is not a settled termination', { state })
  }
  if (state === 'NEVER_EXISTED' || state === 'NEVEREXISTED' || state === 'NO_RECORD') {
    return fail('wec_attempt_not_settled', 'never_existed original attempt is not a settled termination', { state })
  }
  if (FORBIDDEN_TERMINATIONS.has(state) || !['SETTLED', 'TERMINATED'].includes(state)
    || wecV5.settled === false) {
    return fail('wec_attempt_not_settled', `WEC V5 attempt state ${state || '<missing>'} is not an exact settled termination`, {
      state,
    })
  }
  if (!isNonEmptyString(wecV5.termination)) {
    return fail('wec_termination_missing', 'WEC V5 exact attempt termination is required')
  }
  const termination = terminationToken(wecV5.termination)
  if (FORBIDDEN_TERMINATIONS.has(termination)) {
    return fail('wec_attempt_not_settled', `WEC V5 termination ${termination} is not a settled termination`, {
      termination,
    })
  }
  if (wecV5.termination !== original.termination) {
    return fail('wec_termination_mismatch', 'WEC V5 termination does not exactly match the original attempt')
  }
  const normalizedTerm = normalizeTerminationToken(wecV5.termination)
  if (!normalizedTerm.ok) return normalizedTerm
  return { ok: true, wecV5: Object.freeze({ version: 5, attemptRef: original.attemptRef, termination: original.termination }) }
}

function normalizeTerminationToken(value) {
  const token = terminationToken(value)
  if (FORBIDDEN_TERMINATIONS.has(token)) {
    return fail('original_attempt_not_terminated', `termination ${token} is not a settled termination`)
  }
  if (!TERMINATED_TERMINATIONS.has(token)) {
    return fail('original_attempt_not_terminated', `termination ${token} does not prove termination`)
  }
  return { ok: true, termination: token }
}

function evaluateSvcRecovery({ svcRecovery, expected }) {
  if (!plainObject(svcRecovery)) {
    return fail('svc_recovery_evidence_missing', 'Svc recovery evidence is required')
  }
  if (svcRecovery.evicted === true || svcRecovery.neverExisted === true || svcRecovery.never_existed === true) {
    return fail('svc_recovery_not_verified', 'evicted or never_existed recovery evidence is not valid')
  }
  const state = terminationToken(svcRecovery.state ?? svcRecovery.status ?? svcRecovery.outcome)
  if (FORBIDDEN_TERMINATIONS.has(state)) {
    return fail('svc_recovery_not_verified', `Svc recovery state ${state} is not verified`)
  }
  const recovered = svcRecovery.recovered === true
    || state === 'RECOVERED' || state === 'RECOVERY_READY' || state === 'RECOVERABLE'
  if (svcRecovery.recovered === false || !recovered || svcRecovery.verified === false) {
    return fail('svc_recovery_not_verified', 'Svc recovery evidence is missing explicit recovery verification')
  }
  const evidenceRef = svcRecovery.evidenceRef ?? svcRecovery.receiptRef ?? svcRecovery.ref
  if (!isBoundedRef(evidenceRef)) {
    return fail('svc_recovery_evidence_ref_missing', 'Svc recovery evidence requires a bounded reference')
  }
  const binding = plainObject(expected) ? expected : {}
  for (const field of ['assistanceCaseId', 'workflowInstanceId', 'ownerPrincipalId', 'nodeVisitId']) {
    if (binding[field] === undefined) continue
    if (svcRecovery[field] === undefined) {
      return fail('svc_recovery_binding_missing', `Svc recovery evidence is missing ${field}`, { field })
    }
    if (!sameUuid(svcRecovery[field], binding[field])) {
      return fail('svc_recovery_binding_mismatch', `Svc recovery evidence ${field} does not match`, { field })
    }
  }
  if (binding.requestCommandId !== undefined) {
    if (svcRecovery.requestCommandId !== binding.requestCommandId) {
      return fail('svc_recovery_binding_mismatch', 'Svc recovery evidence requestCommandId does not match', {
        field: 'requestCommandId',
      })
    }
  }
  return { ok: true, svcRecovery: Object.freeze({ recovered: true, evidenceRef }) }
}

function targetAccessAllows(value) {
  if (value === undefined || value === null || value === '' || value === false) return false
  if (value === true) return true
  if (typeof value === 'string') {
    return !['none', 'denied', 'disabled', 'revoked', 'forbidden', 'inactive']
      .includes(value.trim().toLowerCase())
  }
  if (plainObject(value)) {
    if (Object.keys(value).length === 0) return false
    if (value.allowed === false || value.granted === false || value.enabled === false
      || value.active === false || value.visible === false || value.owner === false) return false
    if (typeof value.status === 'string'
      && ['NONE', 'DENIED', 'DISABLED', 'REVOKED', 'FORBIDDEN', 'INACTIVE']
        .includes(value.status.trim().toUpperCase())) return false
    return true
  }
  return false
}

function extractTargetRef(value) {
  if (!plainObject(value)) return undefined
  const ref = value.targetRef ?? value.targetId ?? value.targetAgentId ?? value.deliveryTargetRef
  return isBoundedRef(ref) ? ref : undefined
}

/**
 * Mark the original task complete ONLY from a real authoritative business
 * event, current target access and an independent acceptance/delivery
 * receipt. Wake, classification, custody, resolve or recovery-dispatchable
 * are never substitutes.
 */
export function evaluateOwnerFollowupOriginalTaskCompletion({
  authoritativeEvent, targetAccess, deliveryReceipt,
} = {}) {
  if (!plainObject(authoritativeEvent)
    || (authoritativeEvent.verified !== true && authoritativeEvent.authoritative !== true)) {
    return {
      ...fail('authoritative_business_event_required', 'verified authoritative business event is required'),
      completed: false,
      substitutesAccepted: false,
    }
  }
  const eventRef = authoritativeEvent.eventRef ?? authoritativeEvent.evidenceRef ?? authoritativeEvent.authoritativeEventRef
  if (!isBoundedRef(eventRef)) {
    return {
      ...fail('authoritative_business_event_unverifiable', 'authoritative event requires a bounded reference'),
      completed: false,
      substitutesAccepted: false,
    }
  }
  const targetRef = extractTargetRef(authoritativeEvent)
  if (targetRef === undefined) {
    return {
      ...fail('authoritative_business_event_target_missing', 'authoritative event target is required'),
      completed: false,
      substitutesAccepted: false,
    }
  }
  if (!targetAccessAllows(targetAccess)) {
    return {
      ...fail('target_access_required', 'current target access is required'),
      completed: false,
      substitutesAccepted: false,
    }
  }
  const accessTargetRef = extractTargetRef(targetAccess)
  if (accessTargetRef !== undefined && accessTargetRef !== targetRef) {
    return {
      ...fail('target_access_mismatch', 'target access does not match the authoritative event target'),
      completed: false,
      substitutesAccepted: false,
    }
  }
  if (!plainObject(deliveryReceipt) || deliveryReceipt.independent !== true
    || deliveryReceipt.verified === false) {
    return {
      ...fail('independent_delivery_receipt_required', 'independent acceptance/delivery receipt is required'),
      completed: false,
      substitutesAccepted: false,
    }
  }
  const receiptRef = deliveryReceipt.receiptRef ?? deliveryReceipt.deliveryReceiptRef ?? deliveryReceipt.ref
  if (!isBoundedRef(receiptRef)) {
    return {
      ...fail('independent_delivery_receipt_required', 'delivery receipt requires a bounded receiptRef'),
      completed: false,
      substitutesAccepted: false,
    }
  }
  const accepted = deliveryReceipt.accepted === true || deliveryReceipt.delivered === true
    || deliveryReceipt.acceptedAt !== undefined || deliveryReceipt.deliveredAt !== undefined
  if (!accepted) {
    return {
      ...fail('independent_delivery_receipt_required', 'receipt must record independent acceptance or delivery'),
      completed: false,
      substitutesAccepted: false,
    }
  }
  const receiptTargetRef = extractTargetRef(deliveryReceipt)
  if (receiptTargetRef === undefined || receiptTargetRef !== targetRef) {
    return {
      ...fail('delivery_receipt_target_mismatch', 'independent delivery receipt target must match the authoritative event'),
      completed: false,
      substitutesAccepted: false,
    }
  }
  return {
    ok: true,
    completed: true,
    authoritativeEventRef: eventRef,
    targetRef,
    deliveryReceiptRef: receiptRef,
    substitutesAccepted: false,
  }
}

/**
 * CTR-OF-008 recovery gate. Authoritative resolve only clears the assistance
 * block; the original execution channel may advance only with an exact WEC V5
 * settled termination and Svc recovery evidence. `evicted` and `never_existed`
 * are never settled. If an original effect already exists, only
 * reconciliation is allowed and re-creating the effect is forbidden.
 */
export function evaluateOwnerFollowupRecoveryGate({
  originalExecution, wecV5, svcRecovery, effect, expected, completion,
} = {}) {
  const originalResult = normalizeTrustedOriginalExecution(originalExecution)
  if (!originalResult.ok) return originalResult
  const original = originalResult.originalExecution
  const originalRaw = plainObject(originalExecution) ? originalExecution : {}
  const effectFacts = collectEffectFacts(effect, originalRaw)
  if (effectFacts.unknown) {
    return fail('original_effect_unknown_reconcile_required', 'unknown original effect requires reconciliation, not replay', {
      advanceAllowed: false,
      replayForbidden: true,
    })
  }
  const completionInput = plainObject(completion) ? completion : {}
  const completionResult = evaluateOwnerFollowupOriginalTaskCompletion({
    authoritativeEvent: completionInput.authoritativeEvent ?? completionInput.event,
    targetAccess: completionInput.targetAccess,
    deliveryReceipt: completionInput.deliveryReceipt ?? completionInput.receipt,
  })
  if (effectFacts.exists) {
    return {
      ok: true,
      mode: 'RECONCILE_ONLY',
      authoritativeResolveScope: OWNER_FOLLOWUP_AUTHORITATIVE_RESOLVE_SCOPE,
      assistanceResolveClearsBlockOnly: true,
      advanceAllowed: false,
      replayAllowed: false,
      replayForbidden: true,
      originalEffectReplayForbidden: true,
      originalTaskComplete: completionResult.completed === true,
      completion: completionResult,
    }
  }
  const wec = evaluateWecV5({ wecV5, original })
  if (!wec.ok) return wec
  const svc = evaluateSvcRecovery({ svcRecovery, expected })
  if (!svc.ok) return svc
  return {
    ok: true,
    mode: 'ORIGINAL_CHANNEL_RECOVERY',
    authoritativeResolveScope: OWNER_FOLLOWUP_AUTHORITATIVE_RESOLVE_SCOPE,
    assistanceResolveClearsBlockOnly: true,
    advanceAllowed: true,
    requiresOriginalExecutionChannel: true,
    replayForbidden: false,
    originalTaskComplete: completionResult.completed === true,
    completion: completionResult,
    wecV5: wec.wecV5,
    svcRecovery: svc.svcRecovery,
  }
}
