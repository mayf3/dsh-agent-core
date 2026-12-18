/**
 * AGENT_CORE_TIMER_ESCALATION_V1 CTR-WTE-003 — deterministic
 * `execution-unrunnable` fast feedback to svc-workflow.
 *
 * When a managed workflow task deterministically hits `AGENT_NOT_FOUND` or
 * `AGENT_DISABLED`, the bridge reports the closed fact to
 * `POST /internal/v1/workflow-execution/execution-unrunnable` immediately.
 * The idempotency key binds `(workflowInstanceId, nodeVisitId, targetAgentId,
 * errorCode)`. Retry is bounded (finite attempts, a <= 5s per-attempt timeout
 * and a <= 5s total budget by default); a deterministic HTTP 409 means the
 * Visit/instance is stale or terminal and stops retries immediately with a
 * redacted reconciliation log. Credentials are never logged or echoed.
 */

import { workflowTimerEscalationEnabled, auditTimerEscalation, safeTimerIdentifier } from '../../workflow-execution/src/recovery/timer-escalation.js'

const httpReporters = new WeakSet()

export const EXECUTION_UNRUNNABLE_PATH = '/internal/v1/workflow-execution/execution-unrunnable'
export const EXECUTION_UNRUNNABLE_ERROR_CODES = Object.freeze(['AGENT_NOT_FOUND', 'AGENT_DISABLED'])
const ERROR_CODE_SET = new Set(EXECUTION_UNRUNNABLE_ERROR_CODES)
const MAX_TIMEOUT_MS = 5_000
const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_RETRY_DELAY_MS = 200
const DEFAULT_TOTAL_TIMEOUT_MS = 5_000
const RETRYABLE_STATUS = new Set([401, 408, 425, 429, 500, 502, 503, 504])
const RFC3339_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(code, extra = {}) {
  return { ok: false, code, ...extra }
}

function clampPositiveInt(value, fallback, maximum) {
  if (value === undefined || value === null) return fallback
  if (!Number.isFinite(value)) return fallback
  const integer = Math.floor(value)
  if (integer < 1) return 1
  return maximum === undefined ? integer : Math.min(integer, maximum)
}

function normalizeObservedAt(value) {
  if (value === undefined || value === null) return undefined
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return undefined
    return value.toISOString()
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined
    return new Date(value).toISOString()
  }
  if (typeof value === 'string') {
    if (!RFC3339_UTC_RE.test(value)) return undefined
    const parsed = Date.parse(value)
    if (!Number.isFinite(parsed)) return undefined
    return value
  }
  return undefined
}

/**
 * Deterministic idempotency key binding the four authoritative coordinates.
 * It intentionally excludes `observedAt`, so retries/restarts for the same
 * fact converge on one Svc row.
 */
export function executionUnrunnableIdempotencyKey(inputOrWorkflow, nodeVisitId, targetAgentId, errorCode) {
  const input = plainObject(inputOrWorkflow)
    ? inputOrWorkflow
    : { workflowInstanceId: inputOrWorkflow, nodeVisitId, targetAgentId, errorCode }
  for (const field of ['workflowInstanceId', 'nodeVisitId', 'targetAgentId']) {
    if (safeTimerIdentifier(input[field]) === null || input[field].length > 256) {
      throw Object.assign(new TypeError(`execution-unrunnable: ${field} must be a bounded identifier`), {
        code: 'invalid_arguments',
      })
    }
  }
  if (typeof input.errorCode !== 'string' || !ERROR_CODE_SET.has(input.errorCode)) {
    throw Object.assign(new TypeError(`execution-unrunnable: errorCode must be ${EXECUTION_UNRUNNABLE_ERROR_CODES.join('|')}`), {
      code: 'invalid_arguments',
    })
  }
  const key = `wfunrunnable:${input.workflowInstanceId}:${input.nodeVisitId}:${input.targetAgentId}:${input.errorCode}`
  if (!safeTimerIdentifier(key)) throw new TypeError('execution-unrunnable: invalid composite identifier')
  return key
}

/** Build the closed CTR-WTE-004 payload accepted by svc-workflow. */
export function buildExecutionUnrunnablePayload(input, { clock = () => Date.now() } = {}) {
  if (!plainObject(input)) {
    throw Object.assign(new TypeError('execution-unrunnable: payload input must be an object'), { code: 'invalid_arguments' })
  }
  const { workflowInstanceId, nodeVisitId, targetAgentId, errorCode } = input
  const idempotencyKey = executionUnrunnableIdempotencyKey({ workflowInstanceId, nodeVisitId, targetAgentId, errorCode })
  if (input.idempotencyKey !== undefined
    && (typeof input.idempotencyKey !== 'string' || input.idempotencyKey !== idempotencyKey)) {
    throw Object.assign(new TypeError('execution-unrunnable: idempotencyKey must equal the deterministic derivation'), {
      code: 'invalid_arguments',
    })
  }
  const observedAt = input.observedAt === undefined
    ? new Date(clock()).toISOString()
    : normalizeObservedAt(input.observedAt)
  if (observedAt === undefined) {
    throw Object.assign(new TypeError('execution-unrunnable: observedAt must be a UTC RFC3339 timestamp'), {
      code: 'invalid_arguments',
    })
  }
  return Object.freeze({
    workflowInstanceId,
    nodeVisitId,
    targetAgentId,
    errorCode,
    idempotencyKey,
    observedAt,
  })
}

function safeJsonObject(value) {
  if (!plainObject(value) && typeof value !== 'string') return null
  if (plainObject(value)) return value
  try {
    const parsed = JSON.parse(value)
    return plainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Extract workflow coordinates from a scheduler invocation request. Supports
 * the direct request fields plus bounded nested workflow/correlation shapes
 * used by managed-workflow task producers.
 */
export function extractWorkflowCoordinates(request) {
  if (!plainObject(request)) return null
  const candidates = [
    request,
    request.workflow,
    request.workflowContext,
    request.managedWorkflow,
    request.context?.workflow,
    request.metadata?.workflow,
    request.job?.workflow,
    request.job?.payload?.workflow,
    request.lightContext,
    safeJsonObject(request.lightContext),
    request.metadata,
  ]
  for (const candidate of candidates) {
    if (!plainObject(candidate)) continue
    const workflowInstanceId = candidate.workflowInstanceId ?? candidate.workflow_instance_id
    const nodeVisitId = candidate.nodeVisitId ?? candidate.node_visit_id
    if (typeof workflowInstanceId === 'string' && workflowInstanceId !== ''
      && typeof nodeVisitId === 'string' && nodeVisitId !== '') {
      const generation = candidate.generation
      return Object.freeze({ workflowInstanceId, nodeVisitId,
        ...(Number.isSafeInteger(generation) && generation > 0 ? { generation } : {}),
      })
    }
  }
  return null
}

export function isDeterministicUnrunnableError(error) {
  return ERROR_CODE_SET.has(error?.code)
}

export function resolveExecutionUnrunnableContext({ request, error } = {}) {
  if (!isDeterministicUnrunnableError(error)) return null
  const coordinates = extractWorkflowCoordinates(request)
  const targetAgentId = request?.agentId ?? request?.targetAgentId
  if (coordinates === null || typeof targetAgentId !== 'string' || targetAgentId === '') return null
  return Object.freeze({
    ...coordinates,
    targetAgentId,
    errorCode: error.code,
  })
}

function resolveEndpoint({ endpoint, url, baseUrl, origin } = {}) {
  let candidate = endpoint ?? url ?? null
  if (candidate === null && (typeof baseUrl === 'string' || typeof origin === 'string')) {
    const base = String(baseUrl ?? origin).replace(/\/+$/, '')
    candidate = `${base}${EXECUTION_UNRUNNABLE_PATH}`
  }
  if (typeof candidate !== 'string' || candidate === '') {
    throw new TypeError('execution-unrunnable: endpoint/baseUrl is required')
  }
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    throw new TypeError('execution-unrunnable: endpoint must be a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError('execution-unrunnable: endpoint must use http or https')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new TypeError('execution-unrunnable: endpoint must not carry embedded credentials')
  }
  if (parsed.pathname !== EXECUTION_UNRUNNABLE_PATH) {
    throw new TypeError(`execution-unrunnable: endpoint path must be ${EXECUTION_UNRUNNABLE_PATH}`)
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new TypeError('execution-unrunnable: endpoint must not carry query or fragment')
  }
  return parsed.toString()
}

function sleepWith(ms, sleepFn) {
  if (!(ms > 0)) return Promise.resolve()
  if (typeof sleepFn === 'function') return sleepFn(ms)
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function raceWithTimeout(promiseFactory, timeoutMs, onTimeout) {
  let timer
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { onTimeout?.() } catch { /* best effort */ }
      reject(Object.assign(new Error('execution-unrunnable report timed out'), { code: 'timeout', timeout: true }))
    }, timeoutMs)
  })
  try {
    return await Promise.race([Promise.resolve().then(promiseFactory), timeoutPromise])
  } finally {
    clearTimeout(timer)
  }
}

// The Svc wire envelope is closed. Generation is audit metadata only, and
// remains unknown until supplied by the caller or a matching Svc receipt.
function auditReport(log, payload, result, generation, receipt) {
  const accepted = result.ok && receipt?.accepted === true
    && receipt.workflowInstanceId === payload.workflowInstanceId
    && receipt.nodeVisitId === payload.nodeVisitId && receipt.reason === payload.errorCode
    && Number.isSafeInteger(receipt.generation) && receipt.generation > 0
    && receipt.requestId === `wfhr-${payload.workflowInstanceId}-${payload.nodeVisitId}-${payload.errorCode}-${receipt.generation}`
  const status = result.conflict ? 'conflict' : result.ok ? 'reported' : result.timeout ? 'timeout' : 'failed'
  const event = result.conflict ? 'execution_unrunnable_conflict'
    : result.ok ? 'execution_unrunnable_reported' : 'execution_unrunnable_failed'
  return auditTimerEscalation(log, event, {
    ...payload,
    requestId: accepted ? receipt.requestId : payload.idempotencyKey,
    generation: accepted ? receipt.generation : generation,
  }, status, result)
}

/** Bounded HTTP reporter. Authentication, fetch, response and backoff share
 * one budget. A late token must never start a request after the timeout. */
export function createExecutionUnrunnableReporter(options = {}) {
  if (!workflowTimerEscalationEnabled(options)) {
    return async () => fail('timer_escalation_disabled', { skipped: true })
  }
  const endpoint = resolveEndpoint(options)
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('execution-unrunnable: fetch implementation is required')
  }
  const clock = options.clock ?? Date.now
  const timeoutMs = clampPositiveInt(options.timeoutMs, MAX_TIMEOUT_MS, MAX_TIMEOUT_MS)
  const totalTimeoutMs = clampPositiveInt(options.totalTimeoutMs, DEFAULT_TOTAL_TIMEOUT_MS, MAX_TIMEOUT_MS)
  const maxAttempts = clampPositiveInt(options.maxAttempts, DEFAULT_MAX_ATTEMPTS, 10)
  const retryDelayMs = options.retryDelayMs === undefined ? DEFAULT_RETRY_DELAY_MS : Math.max(0, Number(options.retryDelayMs) || 0)
  const tokenSource = options.getAccessToken ?? options.getToken ?? options.tokenProvider
    ?? options.accessToken ?? options.token

  async function send(payload, signal) {
    let token
    try {
      const credentials = typeof tokenSource === 'function' ? await tokenSource() : tokenSource
      token = typeof credentials === 'string' ? credentials : (credentials?.accessToken ?? credentials?.token)
    } catch {
      return { code: 'token_unavailable', retryable: true }
    }
    signal.throwIfAborted()
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(typeof token === 'string' && token !== '' ? { authorization: `Bearer ${token}` } : {}),
        ...(plainObject(options.headers) ? options.headers : {}),
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal,
    })
    const status = response?.status
    if (!Number.isInteger(status) || status < 100 || status > 599) return { code: 'invalid_response' }
    if (status === 409) {
      return { httpStatus: status, conflict: true, reconciliation: true, code: 'execution_unrunnable_conflict' }
    }
    if (status >= 200 && status < 300) {
      return { ok: true, httpStatus: status, reported: true, accepted: true, response }
    }
    return { code: `http_${status}`, httpStatus: status, retryable: RETRYABLE_STATUS.has(status) || status >= 500 }
  }

  async function report(input, { generation = input?.generation } = {}) {
    let payload
    try {
      payload = buildExecutionUnrunnablePayload(input, { clock })
    } catch {
      auditTimerEscalation(options.log, 'execution_unrunnable_failed', null, 'invalid_arguments')
      return fail('invalid_arguments', { skipped: true })
    }
    const startedAt = clock()
    const start = performance.now()
    const remaining = () => totalTimeoutMs - Math.max(performance.now() - start, clock() - startedAt)
    let attempts = 0
    let outcome = { code: 'timeout', timeout: true, retryable: true }
    while (attempts < maxAttempts && remaining() > 0) {
      attempts += 1
      const controller = new AbortController()
      const attemptDeadline = performance.now() + timeoutMs
      try {
        outcome = await raceWithTimeout(
          () => send(payload, controller.signal),
          Math.min(timeoutMs, remaining()),
          () => controller.abort(),
        )
      } catch (error) {
        outcome = error?.timeout === true || controller.signal.aborted
          ? { code: 'timeout', timeout: true, retryable: true }
          : { code: 'network_error', retryable: true }
      }
      if (outcome.ok) {
        // A successful POST is final even when the optional Svc receipt
        // cannot be parsed within what remains of the attempt budget.
        const receiptBudget = Math.min(remaining(), attemptDeadline - performance.now())
        if (receiptBudget > 0 && typeof outcome.response.json === 'function') {
          try {
            outcome.receipt = await raceWithTimeout(
              () => outcome.response.json(), receiptBudget, () => controller.abort(),
            )
          } catch { /* keep the original correlation key */ }
        }
        delete outcome.response
        break
      }
      if (!outcome.retryable || attempts >= maxAttempts) break
      const delay = retryDelayMs * (2 ** (attempts - 1))
      if (delay >= remaining()) break
      try {
        await raceWithTimeout(() => sleepWith(delay, options.sleep), remaining())
      } catch {
        outcome = { code: 'timeout', timeout: true, retryable: true }
        break
      }
    }
    const { receipt, retryable, ...summary } = outcome
    const result = {
      ok: false, ...summary, attempts, idempotencyKey: payload.idempotencyKey, payload,
      ...(outcome.ok ? {} : { stopped: true, stop: true }),
      ...(retryable ? { exhausted: true } : {}),
    }
    result.audit = auditReport(options.log, payload, result, generation, receipt)
    if (result.conflict && typeof options.onConflict === 'function') {
      try { options.onConflict(result) } catch { /* reconciliation callback is best effort */ }
    }
    return result
  }

  httpReporters.add(report)
  report.endpoint = endpoint
  report.path = EXECUTION_UNRUNNABLE_PATH
  report.buildPayload = (input) => buildExecutionUnrunnablePayload(input, { clock })
  return report
}

/** Normalize injectable callbacks and HTTP configuration into a callable. */
export function resolveExecutionUnrunnableReporter(options = {}) {
  if (!workflowTimerEscalationEnabled(options)) return null
  const candidate = options.executionUnrunnable
    ?? options.unrunnableReporter
    ?? options.onExecutionUnrunnable
    ?? options.reportExecutionUnrunnable
  if (typeof candidate === 'function') return candidate
  if (typeof candidate?.report === 'function') return candidate.report.bind(candidate)
  if (typeof candidate?.reportExecutionUnrunnable === 'function') return candidate.reportExecutionUnrunnable.bind(candidate)
  if (plainObject(candidate) && (candidate.endpoint || candidate.baseUrl || candidate.url || candidate.origin)) {
    const budget = clampPositiveInt(options.executionUnrunnableTimeoutMs, MAX_TIMEOUT_MS, MAX_TIMEOUT_MS)
    return createExecutionUnrunnableReporter({
      ...candidate,
      workflowTimerEscalationEnabled: true,
      totalTimeoutMs: clampPositiveInt(candidate.totalTimeoutMs, budget, budget),
      log: candidate.log ?? options.log,
    })
  }
  return null
}

// Both the scheduler and managed workflow runtime use this pre-start seam.
// Callback return objects are untrusted and must not enter scheduler evidence.
export function createExecutionUnrunnableFeedback(options = {}) {
  if (!workflowTimerEscalationEnabled(options)) return async () => undefined
  const reporter = resolveExecutionUnrunnableReporter(options)
  const timeout = clampPositiveInt(options.executionUnrunnableTimeoutMs, MAX_TIMEOUT_MS, MAX_TIMEOUT_MS)
  return async (request, error) => {
    if (error?.status === 'outcome_unknown' || error?.envelope === 'outcome_unknown') return
    const context = resolveExecutionUnrunnableContext({ request, error })
    if (context === null) return
    let payload
    try {
      payload = buildExecutionUnrunnablePayload(context, { clock: options.clock })
    } catch {
      auditTimerEscalation(options.log, 'execution_unrunnable_failed', null, 'invalid_arguments')
      return fail('invalid_arguments', { skipped: true })
    }
    const generation = context.generation
    // The built-in reporter owns its timeout, cancellation and audit. Only
    // host callbacks need an outer deadline and a closed result projection.
    if (httpReporters.has(reporter)) return reporter(payload, { generation })
    let result
    try {
      if (!reporter) result = fail('reporter_unconfigured', { skipped: true })
      else {
        const value = await raceWithTimeout(() => reporter(payload), timeout)
        const httpStatus = Number.isInteger(value?.httpStatus) ? value.httpStatus : undefined
        const conflict = httpStatus === 409 || value?.conflict === true
        result = { ok: !conflict && value?.ok === true, conflict, httpStatus }
      }
    } catch (error) {
      result = error?.timeout === true ? fail('report_timeout', { timeout: true }) : fail('report_failed')
    }
    const audit = auditReport(options.log, payload, result, generation)
    return { ...result, idempotencyKey: payload.idempotencyKey, audit }
  }
}

export { fail as executionUnrunnableFail }
