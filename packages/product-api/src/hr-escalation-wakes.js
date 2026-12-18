/**
 * AGENT_CORE_TIMER_ESCALATION_V1 CTR-WTE-001/002: restricted loopback
 * `POST /workflow-execution/hr-escalation-wakes` route.
 *
 * The route reuses the existing workflow-execution token verifier seam
 * (`workflow.execute` scope) plus the configured trusted Svc principal /
 * clientId match, accepts only the closed HR_ESCALATION payload, and delegates
 * durable acceptance to the injectable `workflowExecutionAccess.hrEscalationWake`
 * seam. Persistence (and fsync) happens before the HTTP 200 ACK.
 */

import { createHash } from 'node:crypto'
import {
  auditTimerEscalation, safeTimerIdentifier, workflowTimerEscalationEnabled,
} from '../../workflow-execution/src/recovery/timer-escalation.js'

export const HR_ESCALATION_WAKE_PATH = '/workflow-execution/hr-escalation-wakes'
export const HR_ESCALATION_PHASE = 'HR_ESCALATION'
export const HR_ESCALATION_REASONS = Object.freeze([
  'AGENT_NOT_FOUND',
  'AGENT_DISABLED',
  'SLA_EXHAUSTED',
  'OWNER_UNASSIGNED',
  'GOV_ESCALATION',
])
const HR_ESCALATION_REASON_SET = new Set(HR_ESCALATION_REASONS)
const HR_ESCALATION_BODY_FIELDS = new Set([
  'phase', 'workflowInstanceId', 'nodeVisitId', 'ownerPrincipalId',
  'targetAgentId', 'reason', 'generation', 'deadlineAt', 'requestId',
])
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const RFC3339_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/
const MAX_BODY_BYTES = 64_000
const MAX_TEXT_FIELD = 256

export class HrEscalationHttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function validTextOrNull(value) {
  return value === null || (safeTimerIdentifier(value) !== null && value.length <= MAX_TEXT_FIELD)
}

function isUtcRfc3339(value) {
  if (typeof value !== 'string') return false
  const match = RFC3339_UTC_RE.exec(value)
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false
  const parsed = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day && parsed.getUTCHours() === hour
    && parsed.getUTCMinutes() === minute && parsed.getUTCSeconds() === second
}

/** Canonical requestId per CTR-WTE-001. */
export function hrEscalationRequestId({ workflowInstanceId, nodeVisitId, reason, generation }) {
  return `wfhr-${workflowInstanceId}-${nodeVisitId}-${reason}-${generation}`
}

/** Canonical request digest: same requestId must carry the same closed body. */
export function hrEscalationRequestDigest(payload) {
  const canonical = [
    payload.phase,
    payload.workflowInstanceId,
    payload.nodeVisitId,
    payload.ownerPrincipalId,
    payload.targetAgentId,
    payload.reason,
    payload.generation,
    payload.deadlineAt,
    payload.requestId,
  ]
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

/**
 * Strictly validate the closed HR_ESCALATION wake body. Returns the normalized
 * payload (fixed field order) or throws HrEscalationHttpError(400).
 */
export function validateHrEscalationWakePayload(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HrEscalationHttpError(400, 'invalid_arguments', 'body must be a JSON object')
  }
  for (const key of Object.keys(body)) {
    if (!HR_ESCALATION_BODY_FIELDS.has(key)) {
      throw new HrEscalationHttpError(400, 'invalid_arguments', 'unknown body field')
    }
  }
  for (const field of HR_ESCALATION_BODY_FIELDS) {
    if (!Object.hasOwn(body, field)) {
      throw new HrEscalationHttpError(400, 'invalid_arguments', `${field} is required`)
    }
  }
  if (body.phase !== HR_ESCALATION_PHASE) {
    throw new HrEscalationHttpError(400, 'invalid_arguments', `phase must be ${HR_ESCALATION_PHASE}`)
  }
  if (typeof body.workflowInstanceId !== 'string' || !UUID_RE.test(body.workflowInstanceId)) {
    throw new HrEscalationHttpError(400, 'invalid_arguments', 'workflowInstanceId must be a UUID')
  }
  if (typeof body.nodeVisitId !== 'string' || !UUID_RE.test(body.nodeVisitId)) {
    throw new HrEscalationHttpError(400, 'invalid_arguments', 'nodeVisitId must be a UUID')
  }
  if (!validTextOrNull(body.ownerPrincipalId)) {
    throw new HrEscalationHttpError(400, 'invalid_arguments', 'ownerPrincipalId must be a bounded non-empty string or null')
  }
  if (!validTextOrNull(body.targetAgentId)) {
    throw new HrEscalationHttpError(400, 'invalid_arguments', 'targetAgentId must be a bounded non-empty string or null')
  }
  if (typeof body.reason !== 'string' || !HR_ESCALATION_REASON_SET.has(body.reason)) {
    throw new HrEscalationHttpError(400, 'invalid_arguments', `reason must be one of ${HR_ESCALATION_REASONS.join('|')}`)
  }
  if (!Number.isSafeInteger(body.generation) || body.generation <= 0) {
    throw new HrEscalationHttpError(400, 'invalid_arguments', 'generation must be a positive integer')
  }
  if (!isUtcRfc3339(body.deadlineAt)) {
    throw new HrEscalationHttpError(400, 'invalid_arguments', 'deadlineAt must be a UTC RFC3339 timestamp')
  }
  const expectedRequestId = hrEscalationRequestId(body)
  if (typeof body.requestId !== 'string' || body.requestId !== expectedRequestId) {
    throw new HrEscalationHttpError(400, 'invalid_arguments', `requestId must equal ${expectedRequestId}`)
  }
  return {
    phase: body.phase,
    workflowInstanceId: body.workflowInstanceId,
    nodeVisitId: body.nodeVisitId,
    ownerPrincipalId: body.ownerPrincipalId,
    targetAgentId: body.targetAgentId,
    reason: body.reason,
    generation: body.generation,
    deadlineAt: body.deadlineAt,
    requestId: body.requestId,
  }
}

function requireTrustedSvc(trustedSvc) {
  if (trustedSvc === null || trustedSvc === undefined || typeof trustedSvc !== 'object') {
    throw new HrEscalationHttpError(503, 'not_ready', 'trusted Svc identity is not configured')
  }
  const principalId = trustedSvc.principalId ?? trustedSvc.svcPrincipalId ?? trustedSvc.servicePrincipalId
  const clientId = trustedSvc.clientId ?? trustedSvc.svcClientId ?? trustedSvc.serviceClientId
  const principalType = trustedSvc.principalType ?? 'service'
  if (typeof principalId !== 'string' || principalId === ''
    || typeof clientId !== 'string' || clientId === '') {
    throw new HrEscalationHttpError(503, 'not_ready', 'trusted Svc identity is not configured')
  }
  return { principalId, clientId, principalType }
}

async function verifyToken(verifier, req) {
  const header = req.headers?.authorization ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(header)
  if (verifier === undefined || verifier === null || match === null) {
    throw new HrEscalationHttpError(401, 'unauthenticated', 'missing bearer token or unconfigured verification seam')
  }
  let principal
  try {
    principal = await verifier.verify(match[1].trim())
  } catch {
    // Fail-closed: every verification failure is 401; never echo details.
    throw new HrEscalationHttpError(401, 'unauthenticated', 'token verification failed')
  }
  const scopes = principal?.scopes instanceof Set
    ? principal.scopes
    : new Set(Array.isArray(principal?.scopes) ? principal.scopes : [])
  if (!scopes.has('workflow.execute')) {
    throw new HrEscalationHttpError(403, 'forbidden', 'token carries no workflow.execute scope')
  }
  return principal
}

function verifyTrustedSvcPrincipal(principal, trustedSvc) {
  const expected = requireTrustedSvc(trustedSvc)
  if (principal?.principalType !== expected.principalType) {
    throw new HrEscalationHttpError(403, 'forbidden', 'token principal is not the trusted Svc identity')
  }
  if (principal?.principalId !== expected.principalId
    || principal?.clientId !== expected.clientId) {
    throw new HrEscalationHttpError(403, 'forbidden', 'token does not match the trusted Svc principal/clientId')
  }
  return Object.freeze({
    principalId: expected.principalId,
    principalType: expected.principalType,
    clientId: expected.clientId,
  })
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        rejectBody(new HrEscalationHttpError(400, 'invalid_arguments', 'request body too large'))
        // Drain without buffering so the caller still receives the 400.
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) return
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        rejectBody(new HrEscalationHttpError(400, 'invalid_arguments', 'JSON body is required'))
        return
      }
      try {
        resolveBody(JSON.parse(text))
      } catch {
        rejectBody(new HrEscalationHttpError(400, 'invalid_arguments', 'body must be JSON'))
      }
    })
    req.on('error', () => rejectBody(new HrEscalationHttpError(400, 'invalid_arguments', 'request stream failed')))
  })
}

function requireHrWakeAccess(access) {
  if (typeof access === 'function') return { seam: access, config: null }
  if (access === null || access === undefined || typeof access !== 'object') {
    throw new HrEscalationHttpError(503, 'not_ready', 'HR escalation wake seam is not wired')
  }
  const candidate = access.hrEscalationWake
  if (typeof candidate === 'function') {
    return { seam: candidate.bind(access), config: access.hrEscalationTrustedSvc ?? access.trustedSvc ?? null }
  }
  if (candidate !== null && typeof candidate === 'object' && typeof candidate.accept === 'function') {
    return {
      seam: candidate.accept.bind(candidate),
      config: candidate.config ?? access.hrEscalationTrustedSvc ?? access.trustedSvc ?? null,
    }
  }
  if (typeof access.accept === 'function' && access.phase === HR_ESCALATION_PHASE) {
    return { seam: access.accept.bind(access), config: access.config ?? null }
  }
  throw new HrEscalationHttpError(503, 'not_ready', 'HR escalation wake seam is not wired')
}

/**
 * Gate + accept one HR_ESCALATION wake request.
 * @param {object} input
 * @param {import('node:http').IncomingMessage} input.req
 * @param {URL} input.url
 * @param {object|null} input.access - workflowExecutionAccess service
 * @param {{verify:Function}|null} input.verifier - workflowExecutionTokenVerifier
 * @param {{principalId:string, clientId:string, principalType?:string}|null} input.trustedSvc
 * @returns {Promise<{status:number, body:object}>}
 */
export async function handleHrEscalationWakeRequest(input) {
  const { req, url, access, verifier, trustedSvc, log } = input
  if (!workflowTimerEscalationEnabled(input)) {
    throw new HrEscalationHttpError(503, 'not_ready', 'HR escalation is disabled')
  }
  // CTR-WTE-001: zero persistence on rejection.
  if (req.method !== 'POST') {
    throw new HrEscalationHttpError(405, 'method_not_allowed', 'HR escalation wake requires POST')
  }
  const principal = await verifyToken(verifier, req)
  const accessInfo = trustedSvc == null ? requireHrWakeAccess(access) : null
  const service = verifyTrustedSvcPrincipal(principal, trustedSvc ?? accessInfo.config)
  if (url.search !== '') {
    throw new HrEscalationHttpError(400, 'invalid_query', 'HR escalation wake accepts no query parameters')
  }
  const body = await readJsonBody(req)
  const payload = Object.freeze(validateHrEscalationWakePayload(body))
  try {
    const result = await acceptWake(payload, accessInfo ?? requireHrWakeAccess(access), service)
    auditTimerEscalation(log, 'hr_escalation_wake', payload, 'accepted', { httpStatus: 200 })
    return result
  } catch (error) {
    const httpStatus = error instanceof HrEscalationHttpError ? error.status : 503
    auditTimerEscalation(log, 'hr_escalation_wake', payload, httpStatus === 409 ? 'conflict' : 'rejected', { httpStatus })
    throw error
  }
}

async function acceptWake(payload, { seam }, service) {
  const requestDigest = hrEscalationRequestDigest(payload)
  let outcome
  try {
    outcome = await seam(payload, Object.freeze({
      service,
      requestDigest,
      requestId: payload.requestId,
    }))
  } catch {
    throw new HrEscalationHttpError(503, 'storage_unavailable', 'HR escalation wake was not admitted')
  }
  if (outcome?.ok === true) {
    if (outcome.accepted !== true || outcome.requestId !== payload.requestId
      || outcome.requestDigest !== requestDigest) {
      throw new HrEscalationHttpError(503, 'storage_unavailable', 'HR escalation wake acceptance is not proven')
    }
    return { status: 200, body: { ok: true, requestId: payload.requestId } }
  }
  if (outcome?.status === 409 || outcome?.conflict === true
    || outcome?.code === 'conflict' || outcome?.code === 'hr_escalation_conflict') {
    throw new HrEscalationHttpError(409, 'conflict', 'requestId is already accepted with a different payload')
  }
  if (outcome?.status === 400 || outcome?.code === 'invalid_payload' || outcome?.code === 'invalid_arguments') {
    throw new HrEscalationHttpError(400, 'invalid_arguments', 'HR escalation wake payload is invalid')
  }
  throw new HrEscalationHttpError(503, 'storage_unavailable', 'HR escalation wake was not admitted')
}
