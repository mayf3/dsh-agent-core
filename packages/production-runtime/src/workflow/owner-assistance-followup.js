/**
 * AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1 CTR-OF-004 — initial owner wake reuse
 * and the independent restricted Owner follow-up ingress.
 *
 * Everything here is orchestration over injected seams:
 *   - original Principal resolution for the current Owner Agent;
 *   - Router delivery + caller-correlation readback for initial wake reuse;
 *   - the original workflow-execution token verifier for signer/audience/
 *     expiry checks, followed by exact trusted Svc identity matching;
 *   - durable follow-up acceptance supplied by CTR-OF-005 (this module never
 *     keeps an in-memory dedupe set or treats a process-local receipt as
 *     acceptance).
 */

import {
  canonicalUuid,
  isCanonicalUuid,
  ownerFollowupRequestDigest,
  ownerFollowupRequestId,
  validateOwnerFollowupPacket,
} from './owner-assistance-followup-contract.js'

export const OWNER_ASSISTANCE_WAKE_PATH = '/workflow-execution/owner-assistance-wakes'
export const OWNER_ASSISTANCE_FOLLOWUP_PATH = '/workflow-execution/owner-assistance-followups'
export const OWNER_FOLLOWUP_SERVICE_PRINCIPAL_TYPE = 'service'

const OWNER_FOLLOWUP_BODY_LIMIT_BYTES = 64_000
const BEARER_RE = /^Bearer\s+(.+)$/i

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorResponse(status, code, message) {
  return { status, body: { error: { code, message } } }
}

class FollowupHttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * Shared paired Svc SERVICE identity configuration used across all unified
 * `/workflow-execution/*` push endpoints (kicks, owner-assistance-wakes,
 * owner-assistance-followups). Fail-closed unless principalId (canonical UUID),
 * principalType === 'service', and non-empty clientId are all present.
 */
export function resolveTrustedWorkflowServiceConfig(config) {
  if (!plainObject(config)) {
    return { ok: false, code: 'workflow_service_identity_not_configured' }
  }
  const servicePrincipalId = canonicalUuid(config.servicePrincipalId)
  if (servicePrincipalId === undefined) {
    return { ok: false, code: 'workflow_service_identity_not_configured' }
  }
  if (config.servicePrincipalType !== OWNER_FOLLOWUP_SERVICE_PRINCIPAL_TYPE) {
    return { ok: false, code: 'workflow_service_identity_not_configured' }
  }
  if (typeof config.serviceClientId !== 'string' || config.serviceClientId.trim() === '') {
    return { ok: false, code: 'workflow_service_identity_not_configured' }
  }
  return {
    ok: true,
    config: Object.freeze({
      servicePrincipalId,
      servicePrincipalType: OWNER_FOLLOWUP_SERVICE_PRINCIPAL_TYPE,
      serviceClientId: config.serviceClientId.trim(),
    }),
  }
}

/**
 * Explicit configuration contract for the restricted follow-up ingress. The
 * endpoint stays fail-closed (503) unless BOTH the paired Svc identity and the
 * restricted Owner channel are explicitly configured.
 */
export function resolveOwnerFollowupTrustedConfig(config) {
  const base = resolveTrustedWorkflowServiceConfig(config)
  if (!base.ok) {
    return { ok: false, code: 'owner_followup_not_configured' }
  }
  const channelConfigured = config.restrictedOwnerChannel === true
    || (plainObject(config.restrictedOwnerChannel) && config.restrictedOwnerChannel.enabled === true)
  if (!channelConfigured) {
    return { ok: false, code: 'owner_followup_not_configured' }
  }
  return {
    ok: true,
    config: Object.freeze({
      ...base.config,
      restrictedOwnerChannel: true,
    }),
  }
}

/**
 * The original verifier already checked signer, audience, expiry and returned
 * the canonical principal. This adds the exact Svc identity gate: principal
 * id, principal type and clientId must all equal trusted configuration, and
 * the token must carry `workflow.execute`.
 */
export function authorizeOwnerFollowupPrincipal(principal, trustedConfig) {
  if (!plainObject(trustedConfig) || trustedConfig.servicePrincipalType !== OWNER_FOLLOWUP_SERVICE_PRINCIPAL_TYPE) {
    return { ok: false, status: 503, code: 'not_ready', message: 'owner follow-up identity is not configured' }
  }
  const scopes = principal?.scopes instanceof Set
    ? principal.scopes
    : new Set(Array.isArray(principal?.scopes) ? principal.scopes : [])
  if (!scopes.has('workflow.execute')) {
    return { ok: false, status: 403, code: 'forbidden', message: 'token carries no workflow.execute scope' }
  }
  const principalId = canonicalUuid(principal?.principalId)
  if (principalId === undefined
    || principalId !== trustedConfig.servicePrincipalId
    || principal?.principalType !== trustedConfig.servicePrincipalType
    || typeof principal?.clientId !== 'string'
    || principal.clientId !== trustedConfig.serviceClientId) {
    return { ok: false, status: 403, code: 'forbidden', message: 'caller is not the configured paired Svc identity' }
  }
  return {
    ok: true,
    service: Object.freeze({
      principalId,
      principalType: trustedConfig.servicePrincipalType,
      clientId: trustedConfig.serviceClientId,
    }),
  }
}

function readBoundedJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > OWNER_FOLLOWUP_BODY_LIMIT_BYTES) {
        rejectBody(new FollowupHttpError(400, 'invalid_arguments', 'request body too large'))
        req.destroy?.()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        rejectBody(new FollowupHttpError(400, 'invalid_arguments', 'JSON body is required'))
        return
      }
      try {
        resolveBody(JSON.parse(text))
      } catch {
        rejectBody(new FollowupHttpError(400, 'invalid_arguments', 'body must be JSON'))
      }
    })
    req.on('error', () => rejectBody(new FollowupHttpError(400, 'invalid_arguments', 'request stream failed')))
  })
}

function normalizedPath(url) {
  return url.pathname.replace(/\/+$/, '') || url.pathname
}

/**
 * `POST /workflow-execution/owner-assistance-followups`.
 *
 * Only the closed OWNER_FOLLOWUP packet is accepted, only from the configured
 * paired Svc principal (verified by the original verifier), and HTTP 200 is
 * returned only after `accept` proves durable acceptance of this exact packet.
 * Any uncertainty is rejected; this handler never falls back to the legacy
 * `/workflow-execution/owner-assistance-wakes` path.
 *
 * @param {object} input
 * @param {import('node:http').IncomingMessage} input.req
 * @param {URL} input.url
 * @param {{verify:Function}|null|undefined} input.verifier
 * @param {object|null|undefined} input.config
 * @param {Function|{accept:Function}|null|undefined} input.accept - durable
 *   acceptance seam (or the seam object returned by
 *   `createOwnerFollowupAcceptance`):
 *   `({packet, requestId, requestDigest, service}) => Promise<{ok, accepted,
 *   requestId?, requestDigest?, conflict?, status?, code?}>`.
 * @returns {Promise<{status:number, body:object}>}
 */
export async function handleOwnerAssistanceFollowupRequest({ req, url, verifier, config, accept }) {
  if (req?.method !== 'POST' || normalizedPath(url) !== OWNER_ASSISTANCE_FOLLOWUP_PATH) {
    return errorResponse(404, 'not_found', 'no such owner follow-up endpoint')
  }
  if (url.search !== '') {
    return errorResponse(400, 'invalid_arguments', 'owner follow-up endpoint takes no query parameters')
  }
  const trusted = resolveOwnerFollowupTrustedConfig(config)
  if (!trusted.ok) {
    return errorResponse(503, 'not_ready', 'owner follow-up ingress is not configured')
  }
  if (typeof verifier?.verify !== 'function') {
    return errorResponse(503, 'not_ready', 'workflow execution token verifier is unavailable')
  }
  const acceptFn = typeof accept === 'function'
    ? accept
    : (plainObject(accept) && typeof accept.accept === 'function' ? accept.accept.bind(accept) : undefined)
  if (typeof acceptFn !== 'function') {
    return errorResponse(503, 'not_ready', 'owner follow-up durable acceptance is unavailable')
  }

  const header = req.headers?.authorization ?? ''
  const match = BEARER_RE.exec(header)
  if (match === null) {
    return errorResponse(401, 'unauthenticated', 'missing bearer token')
  }
  let principal
  try {
    principal = await verifier.verify(match[1].trim())
  } catch {
    return errorResponse(401, 'unauthenticated', 'token verification failed')
  }
  if (!plainObject(principal)) {
    return errorResponse(401, 'unauthenticated', 'token verification failed')
  }
  const authorized = authorizeOwnerFollowupPrincipal(principal, trusted.config)
  if (!authorized.ok) {
    return errorResponse(authorized.status, authorized.code, authorized.message)
  }

  let body
  try {
    body = await readBoundedJsonBody(req)
  } catch (error) {
    if (error instanceof FollowupHttpError) {
      return errorResponse(error.status, error.code, error.message)
    }
    return errorResponse(400, 'invalid_arguments', 'request body is invalid')
  }
  return acceptOwnerFollowupPacket({ body, service: authorized.service, accept: acceptFn })
}

/**
 * Shared durable acceptance dispatcher for `OWNER_FOLLOWUP` packets, invoked
 * by both the unified `POST /workflow-execution/owner-assistance-wakes` route
 * (`phase === 'OWNER_FOLLOWUP'`) and the deprecated compatibility alias
 * `POST /workflow-execution/owner-assistance-followups`.
 */
export async function acceptOwnerFollowupPacket({ body, service, accept }) {
  const acceptFn = typeof accept === 'function'
    ? accept
    : (plainObject(accept) && typeof accept.accept === 'function' ? accept.accept.bind(accept) : undefined)
  if (typeof acceptFn !== 'function') {
    return errorResponse(503, 'not_ready', 'owner follow-up durable acceptance is unavailable')
  }
  const validated = validateOwnerFollowupPacket(body)
  if (!validated.ok) {
    return errorResponse(400, validated.code ?? 'invalid_arguments', validated.detail ?? 'invalid owner follow-up packet')
  }

  const packet = validated.packet
  const requestId = ownerFollowupRequestId(packet)
  const requestDigest = ownerFollowupRequestDigest(packet)
  let outcome
  try {
    outcome = await acceptFn(Object.freeze({
      packet,
      requestId,
      requestDigest,
      service,
    }))
  } catch (error) {
    return errorResponse(
      503,
      typeof error?.code === 'string' && error.code !== '' ? error.code : 'unavailable',
      'owner follow-up durable acceptance unavailable',
    )
  }
  if (!plainObject(outcome)) {
    return errorResponse(503, 'unavailable', 'owner follow-up durable acceptance returned no result')
  }
  if (outcome.ok !== true) {
    if (outcome.conflict === true
      || outcome.code === 'owner_followup_conflict'
      || outcome.code === 'conflict') {
      return errorResponse(409, 'owner_followup_conflict', 'same request key carries a different follow-up packet')
    }
    const status = Number.isInteger(outcome.status) && [400, 401, 403, 409, 503].includes(outcome.status)
      ? outcome.status
      : 503
    return errorResponse(
      status,
      typeof outcome.code === 'string' && outcome.code !== '' ? outcome.code : 'unavailable',
      'owner follow-up was not durably accepted',
    )
  }
  // Empty or partial acceptance receipts are NOT durable acceptance.
  if (outcome.accepted !== true) {
    return errorResponse(503, 'unavailable', 'owner follow-up durable acceptance was not proven')
  }
  if (outcome.requestId !== undefined && outcome.requestId !== requestId) {
    return errorResponse(503, 'unavailable', 'owner follow-up acceptance returned an inconsistent request key')
  }
  if (outcome.requestDigest !== undefined && outcome.requestDigest !== requestDigest) {
    return errorResponse(503, 'unavailable', 'owner follow-up acceptance returned an inconsistent packet digest')
  }
  return { status: 200, body: { ok: true, requestId } }
}

// ── initial owner wake (CTR-OF-004 paragraph 1) ────────────────────────────

/** Initial wake key remains `wfassist-<assistanceCaseId>` (canonical UUID). */
export function ownerAssistanceInitialWakeRequestId(assistanceCaseId) {
  const canonical = canonicalUuid(assistanceCaseId)
  return canonical === undefined ? undefined : `wfassist-${canonical}`
}

export function ownerAssistanceWakeCorrelation(assistanceCaseId) {
  const canonical = canonicalUuid(assistanceCaseId)
  return canonical === undefined ? undefined : `workflow-assistance:${canonical}`
}

/**
 * Updated initial-wake guidance: read the original case and cohort first,
 * classify/accept a MANAGED case truthfully, keep LEGACY cases on their
 * original permissions/path, and act from the governance binding or verified
 * troubleshooting result. The old "if you cannot solve it, transfer to a
 * human" instruction is intentionally absent.
 */
export function buildOwnerAssistanceInitialWakeMessage({
  workflowInstanceId,
  nodeVisitId,
  assistanceCaseId,
  reason,
}) {
  return [
    '[WORKFLOW_OWNER_ASSISTANCE]',
    `Workflow ${workflowInstanceId} node visit ${nodeVisitId} is OWNER_PENDING (${reason ?? 'ATTENTION_REQUIRED'}).`,
    `Assistance case: ${assistanceCaseId}.`,
    'You are the enabled Domain Owner. Do not take over the original assignee execution by default.',
    'First use workflow_assistance_read detail to re-read the original case, its decisionCohort, and the existing evidence; use owner_inbox to confirm the current assignment. Never infer authority, cohort, or state from this wake message.',
    'For a MANAGED case, classify it truthfully through workflow_assistance_action decision_routing and accept the routing task through custody only when the authoritative detail and cohort support it.',
    'For a LEGACY case, continue under its original permissions and path; do not retrofit it into managed routing from this wake.',
    'If governance work is needed, inspect exact published Definition Context/terminal schemas and case facts with workflow_definition_read; select one same-Domain version and acceptance transition by acceptance-task fit, never names. Unresolved ambiguity stops before mutation. Use workflow_assistance_action create_and_bind_governance_child once atomically. On ambiguous response read the exact case detail and match child/version/binding/acceptance digest/prerequisite; unproven commit remains UNKNOWN with no replacement or new-key call.',
    'When a governance binding exists, follow it; otherwise act on the actual troubleshooting result you verify.',
    'If you can remove the blocker, use workflow_assistance_action resolve.',
    'Do not claim workflow completion unless the authoritative workflow transition/receipt says so.',
  ].join('\n')
}

/**
 * Decide whether an existing Router record may be reused for the initial wake.
 * Only a verifiable pending/settled record for the exact key, the currently
 * resolved target Agent and the canonical main session may be reused. A
 * malformed/foreign/unverifiable record MUST reject false confirmation; it is
 * never renamed or replayed.
 *
 * @returns {{action:'deliver'}|{action:'reuse'}|{action:'reject', code:string, detail:string}}
 */
export function classifyOwnerAssistanceWakeReuse({ record, requestId, ownerAgentId, sessionMode = 'main' }) {
  if (record === undefined) return { action: 'deliver' }
  if (!plainObject(record)) {
    return { action: 'reject', code: 'owner_wake_record_unverifiable', detail: 'router correlation record is not an object' }
  }
  if (record.state === 'never_existed') return { action: 'deliver' }
  if (record.state !== 'pending' && record.state !== 'settled') {
    return {
      action: 'reject',
      code: 'owner_wake_outcome_unknown',
      detail: `router record state ${String(record.state)} is not pending/settled`,
    }
  }
  const snapshot = record.snapshot
  if (!plainObject(snapshot)) {
    return { action: 'reject', code: 'owner_wake_record_unverifiable', detail: 'router record carries no verifiable snapshot' }
  }
  if (snapshot.handle !== undefined && record.handle !== undefined && snapshot.handle !== record.handle) {
    return { action: 'reject', code: 'owner_wake_record_unverifiable', detail: 'router record handle does not match its snapshot' }
  }
  if (snapshot.callerCorrelation?.requestId !== requestId) {
    return { action: 'reject', code: 'owner_wake_key_mismatch', detail: 'router record does not prove the original wake key' }
  }
  if (snapshot.agentId !== ownerAgentId) {
    return { action: 'reject', code: 'owner_wake_target_mismatch', detail: 'router record targets a different Agent than the currently resolved Owner' }
  }
  if (snapshot.sessionId !== sessionMode) {
    return { action: 'reject', code: 'owner_wake_session_mismatch', detail: `router record is not for the canonical ${sessionMode} session` }
  }
  return { action: 'reuse' }
}

/**
 * Deliver the initial Owner assistance wake using the stable key
 * `wfassist-<assistanceCaseId>` and `inter_agent` main-session delivery.
 * Reuse after first hit or delivery anomaly requires the exact key, current
 * resolved target Agent and Router-recorded pending/settled state.
 */
export async function wakeDomainOwnerAssistanceInitial({
  router,
  principalAccess,
  pollerAgentId,
  workflowInstanceId,
  nodeVisitId,
  assistanceCaseId,
  ownerPrincipalId,
  reason,
}) {
  if (typeof assistanceCaseId !== 'string' || assistanceCaseId === '') {
    return { ok: false, code: 'assistance_case_missing' }
  }
  const canonicalCaseId = canonicalUuid(assistanceCaseId)
  if (canonicalCaseId === undefined) {
    return { ok: false, code: 'invalid_arguments', detail: 'assistanceCaseId must be a canonical UUID' }
  }
  if (typeof ownerPrincipalId !== 'string' || ownerPrincipalId === '') {
    return { ok: false, code: 'owner_principal_missing' }
  }
  if (!isCanonicalUuid(ownerPrincipalId)) {
    return { ok: false, code: 'invalid_arguments', detail: 'ownerPrincipalId must be a canonical UUID' }
  }
  const resolved = await principalAccess.handlers.agent_resolve_principal.resolve(
    { principalId: ownerPrincipalId },
    { callerAgentId: pollerAgentId },
  )
  if (!resolved?.ok || typeof resolved.result?.agentId !== 'string' || resolved.result.agentId === '') {
    return { ok: false, code: resolved?.error?.code ?? 'owner_resolution_failed', detail: resolved?.error?.detail }
  }

  const ownerAgentId = resolved.result.agentId
  const requestId = ownerAssistanceInitialWakeRequestId(canonicalCaseId)
  const correlation = ownerAssistanceWakeCorrelation(canonicalCaseId)
  const inspect = () => {
    if (typeof router?.resolveCallerCorrelation !== 'function') {
      return {
        action: 'reject',
        code: 'owner_wake_reconciliation_unavailable',
        detail: 'router correlation readback is unavailable',
      }
    }
    let record
    try {
      record = router.resolveCallerCorrelation({ requestId })
    } catch (error) {
      return {
        action: 'reject',
        code: 'owner_wake_record_unverifiable',
        detail: String(error?.message ?? error).slice(0, 200),
      }
    }
    return classifyOwnerAssistanceWakeReuse({ record, requestId, ownerAgentId, sessionMode: 'main' })
  }
  const reject = (outcome) => ({
    ok: false,
    code: outcome.code,
    detail: outcome.detail,
  })

  const before = inspect()
  if (before.action === 'reuse') return { ok: true, ownerAgentId, requestId, reused: true }
  if (before.action === 'reject') return reject(before)

  const message = buildOwnerAssistanceInitialWakeMessage({
    workflowInstanceId,
    nodeVisitId,
    assistanceCaseId: canonicalCaseId,
    reason,
  })
  try {
    const receipt = await router.deliver(
      { requestId, agentId: ownerAgentId, sessionMode: 'main', message },
      { messageOrigin: Object.freeze({ kind: 'inter_agent', sourceAgentId: pollerAgentId, correlation }) },
    )
    return { ok: true, ownerAgentId, requestId, sessionId: receipt?.sessionId }
  } catch (error) {
    const after = inspect()
    if (after.action === 'reuse') return { ok: true, ownerAgentId, requestId, reused: true }
    if (after.action === 'reject') return reject(after)
    return {
      ok: false,
      code: error?.code ?? error?.status ?? 'owner_wake_failed',
      detail: String(error?.message ?? error).slice(0, 200),
    }
  }
}

/**
 * Unified Owner follow-up prompt delivered through the same `router.deliver`
 * main-session channel as the initial Owner assistance wake.
 */
export function buildOwnerAssistanceFollowupMessage({
  workflowInstanceId,
  nodeVisitId,
  assistanceCaseId,
  round,
  reason,
}) {
  return [
    '[WORKFLOW_OWNER_FOLLOWUP]',
    `Workflow ${workflowInstanceId} node visit ${nodeVisitId} is still OWNER_PENDING (follow-up round ${round}, reason: ${reason ?? 'RECHECK'}).`,
    `Assistance case: ${assistanceCaseId}.`,
    'You are the current Domain Owner. Re-read authoritative case state first using workflow_assistance_read detail and owner_inbox; never infer authority, cohort, or status from this follow-up message.',
    'If the case is already resolved or no longer assigned to you, stop without mutating workflow state.',
    'Otherwise act on the authoritative case detail: follow any active governance binding, classify/accept managed routing via workflow_assistance_action when supported, or use workflow_assistance_action resolve if you can remove the blocker.',
    'Do not claim workflow completion unless the authoritative workflow transition/receipt says so.',
  ].join('\n')
}

/**
 * Unified production delivery for `OWNER_FOLLOWUP` packets: resolves the
 * current Domain Owner dynamically via `principalAccess` (exact same live
 * resolution path as initial wake — no static ownerChannels registry), checks
 * idempotent reuse via `router.resolveCallerCorrelation`, and delivers into
 * the Owner Agent's canonical `main` session via `router.deliver`.
 */
export async function deliverOwnerAssistanceFollowup({
  router,
  principalAccess,
  pollerAgentId,
  packet,
  requestId,
  requestDigest,
}) {
  const canonicalCaseId = canonicalUuid(packet?.assistanceCaseId)
  if (canonicalCaseId === undefined) {
    return { ok: false, status: 400, code: 'invalid_arguments', detail: 'assistanceCaseId must be a canonical UUID' }
  }
  const ownerPrincipalId = canonicalUuid(packet?.ownerPrincipalId)
  if (ownerPrincipalId === undefined) {
    return { ok: false, status: 400, code: 'invalid_arguments', detail: 'ownerPrincipalId must be a canonical UUID' }
  }
  if (typeof principalAccess?.handlers?.agent_resolve_principal?.resolve !== 'function') {
    return { ok: false, status: 503, code: 'owner_resolution_unavailable', detail: 'principal resolution is unavailable' }
  }

  let resolved
  try {
    resolved = await principalAccess.handlers.agent_resolve_principal.resolve(
      { principalId: ownerPrincipalId },
      { callerAgentId: pollerAgentId },
    )
  } catch {
    return { ok: false, status: 503, code: 'owner_resolution_unavailable', detail: 'principal resolution is unavailable' }
  }
  if (!plainObject(resolved) || resolved.ok !== true) {
    const code = typeof resolved?.error?.code === 'string' && resolved.error.code !== ''
      ? resolved.error.code
      : 'owner_resolution_failed'
    return { ok: false, status: 503, code, detail: resolved?.error?.detail }
  }
  const result = resolved.result
  if (!plainObject(result) || typeof result.agentId !== 'string' || result.agentId === '') {
    return { ok: false, status: 403, code: 'owner_resolution_invalid', detail: 'principal resolution returned no exact Agent' }
  }
  if (result.enabled === false || result.disabled === true || result.status === 'disabled') {
    return { ok: false, status: 403, code: 'owner_principal_disabled', detail: 'resolved Owner Agent is disabled' }
  }
  const ownerAgentId = result.agentId
  if (ownerAgentId === pollerAgentId) {
    return { ok: false, status: 403, code: 'owner_channel_invalid', detail: 'the resolver caller cannot be the delegated Owner target' }
  }

  const key = typeof requestId === 'string' && requestId !== ''
    ? requestId
    : ownerFollowupRequestId(packet)
  const digest = typeof requestDigest === 'string' && requestDigest !== ''
    ? requestDigest
    : ownerFollowupRequestDigest(packet)
  const correlation = ownerAssistanceWakeCorrelation(canonicalCaseId)

  const inspect = () => {
    if (typeof router?.resolveCallerCorrelation !== 'function') {
      return {
        action: 'reject',
        code: 'owner_wake_reconciliation_unavailable',
        detail: 'router correlation readback is unavailable',
      }
    }
    let record
    try {
      record = router.resolveCallerCorrelation({ requestId: key })
    } catch (error) {
      return {
        action: 'reject',
        code: 'owner_wake_record_unverifiable',
        detail: String(error?.message ?? error).slice(0, 200),
      }
    }
    return classifyOwnerAssistanceWakeReuse({ record, requestId: key, ownerAgentId, sessionMode: 'main' })
  }

  const before = inspect()
  if (before.action === 'reuse') {
    return { ok: true, accepted: true, requestId: key, requestDigest: digest, ownerAgentId, reused: true }
  }
  if (before.action === 'reject') {
    return { ok: false, status: 503, code: before.code, detail: before.detail }
  }

  if (typeof router?.deliver !== 'function') {
    return { ok: false, status: 503, code: 'router_unavailable', detail: 'agent router deliver seam is unavailable' }
  }

  const message = buildOwnerAssistanceFollowupMessage({
    workflowInstanceId: packet.workflowInstanceId,
    nodeVisitId: packet.nodeVisitId,
    assistanceCaseId: canonicalCaseId,
    round: packet.round,
    reason: packet.reason,
  })
  try {
    await router.deliver(
      { requestId: key, agentId: ownerAgentId, sessionMode: 'main', message },
      { messageOrigin: Object.freeze({ kind: 'inter_agent', sourceAgentId: pollerAgentId, correlation }) },
    )
    return { ok: true, accepted: true, requestId: key, requestDigest: digest, ownerAgentId }
  } catch (error) {
    const after = inspect()
    if (after.action === 'reuse') {
      return { ok: true, accepted: true, requestId: key, requestDigest: digest, ownerAgentId, reused: true }
    }
    if (after.action === 'reject') {
      return { ok: false, status: 503, code: after.code, detail: after.detail }
    }
    return {
      ok: false,
      status: 503,
      code: typeof error?.code === 'string' && error.code !== '' ? error.code : 'owner_followup_delivery_failed',
      detail: String(error?.message ?? error).slice(0, 200),
    }
  }
}
