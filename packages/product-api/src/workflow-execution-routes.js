/**
 * /workflow-execution/* routes for product-api (WORKFLOW_EXECUTION_CONTROL_V1
 * CTR-WEC1-003 / CTR-WEC1-006).
 *
 *   GET  /workflow-execution/traces   execution trace read model
 *                                     ?workflowInstanceId=<uuid>[&nodeVisitId=<uuid>]
 *   GET  /workflow-execution/attention  fleet-level execution-attention summary
 *                                     (zero parameters; read-only selection over
 *                                     the same ledger projection; same gate)
 *   POST /workflow-execution/kicks    push-first poll trigger
 *                                     {workflowInstanceId, nodeVisitId, dispatchIntentId}
 *   POST /workflow-execution/owner-assistance-wakes
 *                                     durable Domain Owner assistance wake
 *   POST /workflow-execution/owner-assistance-followups
 *                                     restricted Owner follow-up ingress
 *
 * The restricted follow-up route keeps its own fail-closed configuration /
 * identity / durable-acceptance handler (CTR-OF-004/005) while sharing the
 * same workflow-execution verifier and access service.
 *
 * Both routes pass the Bearer token gate FIRST (the scheduler-routes R-H9
 * discipline, reused verbatim): the verification seam unconfigured or any
 * verification failure = 401 fail-closed; the token must carry
 * `workflow.execute`. The loopback-only bind is the transport boundary; the
 * token gate is the authorization boundary — there is no unauthenticated
 * path.
 *
 * The kick is a LATENCY OPTIMIZATION ONLY: it triggers one coalesced engine
 * poll (kicks never stack; a poll already running absorbs them). The due
 * poll loop remains the correctness path, and the one-attempt fence makes
 * any double trigger harmless. 4xx kicks are permanent outcomes (no retry
 * value); only transport-level failures could be retried by the sender.
 *
 * Error envelope = the product-api frozen { error: { code, message } }.
 */

// WPB R2-A port（B3 F12 触发面）：loopback-only + token 摘要鉴权的 dueWake。
import { createHash, timingSafeEqual } from 'node:crypto'
import {
  acceptOwnerFollowupPacket,
  authorizeOwnerFollowupPrincipal,
  handleOwnerAssistanceFollowupRequest,
  resolveOwnerFollowupTrustedConfig,
  resolveTrustedWorkflowServiceConfig,
} from '../../production-runtime/src/workflow/owner-assistance-followup.js'

export const WORKFLOW_DUE_WAKE_PATH = '/internal/workflow/due-wake'
const WAKE_DIGEST = /^[0-9a-f]{64}$/
const WAKE_BEARER = /^Bearer ([A-Za-z0-9._~-]{32,256})$/

function loopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** The bearer is scoped by construction to this one no-payload operation. */
export function handleWorkflowDueWakeRequest({ req, url, access, wakeTokenSha256 }) {
  if (typeof access?.wakeDue !== 'function') throw new HttpError(404, 'not_found', 'wake is disabled')
  if (req.method !== 'POST' || url.pathname !== WORKFLOW_DUE_WAKE_PATH) {
    throw new HttpError(404, 'not_found', 'no such wake endpoint')
  }
  if (!loopbackAddress(req.socket?.remoteAddress)) {
    throw new HttpError(403, 'forbidden', 'wake requires a local peer')
  }
  if (typeof wakeTokenSha256 !== 'string' || !WAKE_DIGEST.test(wakeTokenSha256)) {
    throw new HttpError(503, 'not_ready', 'wake authentication is not configured')
  }
  const supplied = WAKE_BEARER.exec(req.headers?.authorization ?? '')
  const digest = supplied && createHash('sha256').update(supplied[1]).digest()
  if (!digest || !timingSafeEqual(digest, Buffer.from(wakeTokenSha256, 'hex'))) {
    throw new HttpError(401, 'unauthenticated', 'wake authentication failed')
  }
  if (url.search !== '' || req.headers['transfer-encoding'] !== undefined
    || req.headers.expect !== undefined
    || (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) {
    throw new HttpError(400, 'invalid_arguments', 'wake requires an empty request')
  }
  const result = access.wakeDue()
  if (!result?.ok) throw new HttpError(503, 'not_ready', 'due scan is unavailable')
  return { status: 202, body: { accepted: true } }
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const SHA256_RE = /^[0-9a-f]{64}$/i
const REVIEW_WAKE_PHASE = 'GOVERNANCE_CHILD_REVIEW'
const REVIEW_WAKE_REQUIRED_FIELDS = [
  'workflowInstanceId', 'nodeVisitId', 'assistanceCaseId', 'ownerPrincipalId',
  'ownerBindingId', 'reviewWakeId', 'bindingId', 'governanceChildInstanceId',
  'childNodeVisitId', 'childDefinitionVersionId', 'childTerminalEventId', 'acceptanceTransitionId',
]
const REVIEW_WAKE_OPTIONAL_FIELDS = ['childSubmissionId', 'childSubmissionDigest']

class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function requireAccess(access) {
  if (access === undefined || access === null || typeof access !== 'object') {
    throw new HttpError(503, 'not_ready', 'workflow execution runtime is not wired into this runtime')
  }
  return access
}

async function verifyToken(verifier, req) {
  const header = req.headers?.authorization ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(header)
  if (verifier === undefined || verifier === null || match === null) {
    throw new HttpError(401, 'unauthenticated', 'missing bearer token or unconfigured verification seam')
  }
  try {
    const principal = await verifier.verify(match[1].trim())
    const scopes = principal?.scopes instanceof Set ? principal.scopes : new Set()
    if (!scopes.has('workflow.execute')) {
      throw new HttpError(403, 'forbidden', 'token carries no workflow.execute scope')
    }
    return principal
  } catch (error) {
    if (error instanceof HttpError) throw error
    // Fail-closed: every verification failure is 401; the error detail is
    // never echoed to the caller.
    throw new HttpError(401, 'unauthenticated', 'token verification failed')
  }
}

function requireUuidQuery(url, name) {
  const value = url.searchParams.get(name)
  if (value === null || value === '') {
    throw new HttpError(400, 'invalid_query', `${name} is required`)
  }
  if (!UUID_RE.test(value)) {
    throw new HttpError(400, 'invalid_query', `${name} must be a UUID`)
  }
  return value
}

function requireUuidBodyField(body, name) {
  const value = body?.[name]
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new HttpError(400, 'invalid_arguments', `${name} must be a UUID`)
  }
  return value
}

function requireClosedBody(body, allowed) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid_arguments', 'body must be a JSON object')
  }
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw new HttpError(400, 'invalid_arguments', `unknown body field: ${key}`)
  }
}

/** Read a bounded JSON request body. */
function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64_000) {
        rejectBody(new HttpError(400, 'invalid_arguments', 'request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        rejectBody(new HttpError(400, 'invalid_arguments', 'JSON body is required'))
        return
      }
      try {
        resolveBody(JSON.parse(text))
      } catch {
        rejectBody(new HttpError(400, 'invalid_arguments', 'body must be JSON'))
      }
    })
    req.on('error', () => rejectBody(new HttpError(400, 'invalid_arguments', 'request stream failed')))
  })
}

/**
 * Gate + dispatch one /workflow-execution/* request.
 * @param {object} input
 * @param {import('node:http').IncomingMessage} input.req
 * @param {URL} input.url
 * @param {{traces:Function, kick:Function, ownerAssistanceWake?:Function}|null} input.access - compose-provided
 *   workflowExecutionAccess service (resolved at request time).
 * @param {{verify:Function}|null} input.verifier - the shared scheduler token verifier seam.
 * @returns {Promise<{status:number, body:object}>}
 */
export async function handleWorkflowExecutionRequest({
  req,
  url,
  access,
  verifier,
  wakeTokenSha256,
  ownerFollowup = null,
  ownerFollowupHandler = handleOwnerAssistanceFollowupRequest,
}) {
  const path = url.pathname.replace(/\/+$/, '') || url.pathname
  // CTR-OF-004: the restricted Owner follow-up ingress keeps its own
  // fail-closed handler (configuration, verifier, durable acceptance, exact
  // Svc identity); it never falls back to the legacy wake route.
  if (path === '/workflow-execution/owner-assistance-followups') {
    const seam = ownerFollowup ?? access?.ownerFollowup ?? null
    if (typeof ownerFollowupHandler !== 'function') {
      throw new HttpError(503, 'not_ready', 'owner follow-up handler is unavailable')
    }
    const response = await ownerFollowupHandler({
      req,
      url,
      verifier,
      config: seam?.config ?? null,
      accept: seam?.accept ?? null,
    })
    if (response === null || typeof response !== 'object'
      || !Number.isInteger(response.status) || response.body === undefined) {
      throw new HttpError(503, 'not_ready', 'owner follow-up handler returned no response')
    }
    return response
  }
  // WPB R2-A port：due-wake 先于 Bearer 闸（自带 loopback+digest 鉴权，no-payload）。
  if (req.method === 'POST' && url.pathname === WORKFLOW_DUE_WAKE_PATH) {
    return handleWorkflowDueWakeRequest({ req, url, access, wakeTokenSha256 })
  }
  const principal = await verifyToken(verifier, req)
  const rawTrustedService = access?.trustedWorkflowService
    ?? ownerFollowup?.config
    ?? access?.ownerFollowup?.config
    ?? null
  const requirePairedWorkflowService = () => {
    if (rawTrustedService === null || rawTrustedService === undefined) return null
    const resolved = resolveTrustedWorkflowServiceConfig(rawTrustedService)
    if (!resolved.ok) {
      throw new HttpError(503, 'not_ready', 'workflow service identity is not configured')
    }
    const authorized = authorizeOwnerFollowupPrincipal(principal, resolved.config)
    if (!authorized.ok) {
      throw new HttpError(authorized.status, authorized.code, authorized.message)
    }
    return authorized.service
  }

  if (req.method === 'GET' && path === '/workflow-execution/traces') {
    const store = requireAccess(access)
    if (typeof store.traces !== 'function') throw new HttpError(503, 'not_ready', 'trace seam is not wired')
    const workflowInstanceId = requireUuidQuery(url, 'workflowInstanceId')
    const nodeVisitId = url.searchParams.get('nodeVisitId')
    if (nodeVisitId !== null && nodeVisitId !== '' && !UUID_RE.test(nodeVisitId)) {
      throw new HttpError(400, 'invalid_query', 'nodeVisitId must be a UUID')
    }
    const trace = await store.traces({ workflowInstanceId, ...(nodeVisitId ? { nodeVisitId } : {}) })
    if (trace === null) {
      throw new HttpError(404, 'not_found', 'no execution attempts recorded for this workflow instance on this runtime')
    }
    return { status: 200, body: { ...trace, generatedAtMs: Date.now() } }
  }

  // Execution-attention summary: a zero-parameter, fleet-level, read-only
  // selection over the SAME CTR-WEC1-001/002 ledger projection (attention =
  // the frozen attention executionStates; conditions are ledger facts, never
  // inferred). Same bearer gate and envelope discipline as CTR-WEC1-003.
  if (req.method === 'GET' && path === '/workflow-execution/attention') {
    const store = requireAccess(access)
    if (typeof store.attention !== 'function') throw new HttpError(503, 'not_ready', 'attention seam is not wired')
    const firstParam = url.searchParams.keys().next()
    if (!firstParam.done) {
      throw new HttpError(400, 'invalid_query', `attention is a zero-parameter summary; unexpected query parameter: ${firstParam.value}`)
    }
    const attention = await store.attention()
    return { status: 200, body: { ...attention, generatedAtMs: Date.now() } }
  }

  if (req.method === 'POST' && path === '/workflow-execution/kicks') {
    requirePairedWorkflowService()
    const store = requireAccess(access)
    if (typeof store.kick !== 'function') throw new HttpError(503, 'not_ready', 'kick seam is not wired')
    const body = await readJsonBody(req)
    const kick = store.kick({
      workflowInstanceId: requireUuidBodyField(body, 'workflowInstanceId'),
      nodeVisitId: requireUuidBodyField(body, 'nodeVisitId'),
      dispatchIntentId: requireUuidBodyField(body, 'dispatchIntentId'),
    })
    if (kick?.ok === false) throw new HttpError(503, 'not_ready', 'workflow poll trigger is unavailable')
    // The kick result carries no semantics beyond latency: kicked vs
    // coalesced are both successes, and the payload is not echoed back.
    return { status: 200, body: { ok: true, ...(kick?.coalesced ? { coalesced: true } : { kicked: true }) } }
  }

  if (req.method === 'POST' && path === '/workflow-execution/owner-assistance-wakes') {
    requirePairedWorkflowService()
    const body = await readJsonBody(req)
    if (body?.phase === 'OWNER_FOLLOWUP') {
      if (url.search !== '') {
        throw new HttpError(400, 'invalid_arguments', 'owner follow-up endpoint takes no query parameters')
      }
      const seam = ownerFollowup ?? access?.ownerFollowup ?? null
      const trusted = resolveOwnerFollowupTrustedConfig(seam?.config ?? null)
      if (!trusted.ok) {
        throw new HttpError(503, 'not_ready', 'owner follow-up ingress is not configured')
      }
      const authorized = authorizeOwnerFollowupPrincipal(principal, trusted.config)
      if (!authorized.ok) {
        throw new HttpError(authorized.status, authorized.code, authorized.message)
      }
      return acceptOwnerFollowupPacket({
        body,
        service: authorized.service,
        accept: seam?.accept ?? null,
      })
    }
    const store = requireAccess(access)
    if (typeof store.ownerAssistanceWake !== 'function') {
      throw new HttpError(503, 'not_ready', 'owner assistance wake seam is not wired')
    }
    let wake
    if (body?.phase === REVIEW_WAKE_PHASE) {
      requireClosedBody(body, new Set(['phase', 'acceptanceContractDigest', ...REVIEW_WAKE_REQUIRED_FIELDS, ...REVIEW_WAKE_OPTIONAL_FIELDS]))
      for (const field of REVIEW_WAKE_REQUIRED_FIELDS) requireUuidBodyField(body, field)
      if (typeof body.acceptanceContractDigest !== 'string' || !SHA256_RE.test(body.acceptanceContractDigest)) {
        throw new HttpError(400, 'invalid_arguments', 'acceptanceContractDigest must be a 64-character SHA-256 digest')
      }
      for (const field of ['childSubmissionDigest']) {
        if (body[field] !== undefined && (typeof body[field] !== 'string' || !SHA256_RE.test(body[field]))) {
          throw new HttpError(400, 'invalid_arguments', `${field} must be a 64-character SHA-256 digest`)
        }
      }
      if ((body.childSubmissionId === undefined) !== (body.childSubmissionDigest === undefined)) {
        throw new HttpError(400, 'invalid_arguments', 'childSubmissionId and childSubmissionDigest must be provided together')
      }
      if (body.childSubmissionId !== undefined) requireUuidBodyField(body, 'childSubmissionId')
      wake = { ...body }
    } else {
      requireClosedBody(body, new Set([
        'workflowInstanceId', 'nodeVisitId', 'assistanceCaseId', 'ownerPrincipalId', 'reason',
      ]))
      const reason = body.reason
      if (reason !== undefined && (typeof reason !== 'string' || reason === '' || reason.length > 128)) {
        throw new HttpError(400, 'invalid_arguments', 'reason must be a non-empty string <= 128 chars when present')
      }
      wake = {
        workflowInstanceId: requireUuidBodyField(body, 'workflowInstanceId'),
        nodeVisitId: requireUuidBodyField(body, 'nodeVisitId'),
        assistanceCaseId: requireUuidBodyField(body, 'assistanceCaseId'),
        ownerPrincipalId: requireUuidBodyField(body, 'ownerPrincipalId'),
        ...(reason === undefined ? {} : { reason }),
      }
    }
    const outcome = await store.ownerAssistanceWake(wake)
    if (!outcome?.ok) {
      throw new HttpError(503, outcome?.code ?? 'owner_wake_failed', 'Domain Owner wake was not admitted')
    }
    return { status: 200, body: { ok: true, ...(outcome.reused ? { reused: true } : { delivered: true }) } }
  }

  throw new HttpError(404, 'not_found', `no such workflow-execution endpoint: ${req.method} ${path}`)
}
