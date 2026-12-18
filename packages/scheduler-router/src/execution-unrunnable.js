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

export const EXECUTION_UNRUNNABLE_PATH = '/internal/v1/workflow-execution/execution-unrunnable'
export const EXECUTION_UNRUNNABLE_ERROR_CODES = Object.freeze(['AGENT_NOT_FOUND', 'AGENT_DISABLED'])
const ERROR_CODE_SET = new Set(EXECUTION_UNRUNNABLE_ERROR_CODES)
const MAX_TIMEOUT_MS = 5_000
const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_RETRY_DELAY_MS = 200
const DEFAULT_TOTAL_TIMEOUT_MS = 5_000
const SAFE_FIELD_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/
const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/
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
    if (typeof input?.[field] !== 'string' || !SAFE_FIELD_RE.test(input[field])) {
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
  return `wfunrunnable:${input.workflowInstanceId}:${input.nodeVisitId}:${input.targetAgentId}:${input.errorCode}`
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
      return Object.freeze({ workflowInstanceId, nodeVisitId })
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
  const targetAgentId = request?.targetAgentId ?? request?.agentId
  if (coordinates === null || typeof targetAgentId !== 'string' || targetAgentId === '') return null
  return Object.freeze({
    workflowInstanceId: coordinates.workflowInstanceId,
    nodeVisitId: coordinates.nodeVisitId,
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

function emitLog(log, kind, message, fields) {
  if (typeof log === 'function') {
    try { log(message, fields) } catch { /* logging is best effort */ }
    return
  }
  if (log === null || typeof log !== 'object') return
  const target = kind === 'reconciliation'
    ? (log.reconciliation ?? log.warn ?? log.log)
    : (log[kind] ?? log.log)
  if (typeof target === 'function') {
    try { target.call(log, message, fields) } catch { /* logging is best effort */ }
  }
}

/**
 * Create the bounded svc-workflow execution-unrunnable reporter.
 *
 * @param {object} options
 * @param {string} [options.endpoint] - full URL (path pinned)
 * @param {string} [options.baseUrl] - origin/base URL; path appended
 * @param {Function} [options.fetch] - injectable fetch implementation
 * @param {string|Function} [options.token] / [options.getAccessToken] - bearer seam
 * @param {Function} [options.clock] - clock for observedAt/budget
 * @param {number} [options.timeoutMs] - per-attempt timeout, clamped <= 5000
 * @param {number} [options.totalTimeoutMs] - total budget, clamped <= 5000
 * @param {number} [options.maxAttempts] - finite attempts (default 3)
 * @param {number} [options.retryDelayMs] - exponential base delay
 * @param {Function} [options.sleep] - injectable sleep for tests
 * @param {object|Function} [options.log] - redacted log seam
 * @param {Function} [options.onConflict] - reconciliation callback on HTTP 409
 */
export function createExecutionUnrunnableReporter(options = {}) {
  const endpoint = resolveEndpoint(options)
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('execution-unrunnable: fetch implementation is required')
  }
  const clock = options.clock ?? (() => Date.now())
  const timeoutMs = clampPositiveInt(options.timeoutMs, MAX_TIMEOUT_MS, MAX_TIMEOUT_MS)
  const totalTimeoutMs = clampPositiveInt(options.totalTimeoutMs, DEFAULT_TOTAL_TIMEOUT_MS, MAX_TIMEOUT_MS)
  const maxAttempts = clampPositiveInt(options.maxAttempts, DEFAULT_MAX_ATTEMPTS, 10)
  const retryDelayMs = options.retryDelayMs === undefined ? DEFAULT_RETRY_DELAY_MS : Math.max(0, Number(options.retryDelayMs) || 0)
  const sleepFn = options.sleep
  const log = options.log
  const tokenSource = options.getAccessToken ?? options.getToken ?? options.tokenProvider
    ?? options.accessToken ?? options.token

  async function resolveToken() {
    if (typeof tokenSource === 'function') {
      const result = await tokenSource()
      return typeof result === 'string' ? result : (result?.accessToken ?? result?.token)
    }
    return typeof tokenSource === 'string' ? tokenSource : undefined
  }

  async function report(input) {
    let payload
    try {
      payload = buildExecutionUnrunnablePayload(input, { clock })
    } catch (error) {
      return fail('invalid_arguments', {
        skipped: true,
        error: String(error?.message ?? error).slice(0, 200),
      })
    }
    const startedAt = clock()
    let attempts = 0
    let lastFailure = null
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const elapsed = Math.max(0, clock() - startedAt)
      const remaining = totalTimeoutMs - elapsed
      if (remaining <= 0) {
        lastFailure = { code: 'timeout', timeout: true }
        break
      }
      attempts = attempt
      let token
      try {
        token = await resolveToken()
      } catch {
        lastFailure = { code: 'token_unavailable' }
        token = undefined
        if (attempt < maxAttempts) {
          const delay = Math.min(retryDelayMs * (2 ** (attempt - 1)), Math.max(0, totalTimeoutMs - Math.max(0, clock() - startedAt)))
          await sleepWith(delay, sleepFn)
        }
        continue
      }
      const attemptTimeout = Math.min(timeoutMs, remaining)
      const controller = new AbortController()
      const headers = {
        'content-type': 'application/json',
        ...(typeof token === 'string' && token !== '' ? { authorization: `Bearer ${token}` } : {}),
        ...(plainObject(options.headers) ? options.headers : {}),
      }
      try {
        const response = await raceWithTimeout(
          () => fetchImpl(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            redirect: 'error',
            signal: controller.signal,
          }),
          attemptTimeout,
          () => controller.abort(),
        )
        const status = response?.status
        if (status === 409) {
          const result = {
            ok: false,
            conflict: true,
            stopped: true,
            reconciliation: true,
            httpStatus: 409,
            code: 'execution_unrunnable_conflict',
            attempts,
            idempotencyKey: payload.idempotencyKey,
            payload,
          }
          const fields = {
            event: 'execution_unrunnable_conflict',
            requestId: payload.idempotencyKey,
            workflowInstanceId: payload.workflowInstanceId,
            nodeVisitId: payload.nodeVisitId,
            targetAgentId: payload.targetAgentId,
            errorCode: payload.errorCode,
            httpStatus: 409,
            attempts,
          }
          emitLog(
            log,
            'reconciliation',
            `execution-unrunnable HTTP 409 reconciliation stop requestId=${payload.idempotencyKey}`,
            fields,
          )
          if (typeof options.onConflict === 'function') {
            try { options.onConflict(result) } catch { /* callback best effort */ }
          }
          return result
        }
        if (Number.isInteger(status) && status >= 200 && status < 300) {
          emitLog(log, 'log', `execution-unrunnable reported requestId=${payload.idempotencyKey} httpStatus=${status}`, {
            event: 'execution_unrunnable_reported',
            requestId: payload.idempotencyKey,
            workflowInstanceId: payload.workflowInstanceId,
            nodeVisitId: payload.nodeVisitId,
            targetAgentId: payload.targetAgentId,
            errorCode: payload.errorCode,
            httpStatus: status,
            attempts,
          })
          return {
            ok: true,
            reported: true,
            accepted: true,
            httpStatus: status,
            attempts,
            idempotencyKey: payload.idempotencyKey,
            payload,
          }
        }
        const retryable = Number.isInteger(status)
          && (retryableStatusSetHas(status))
        lastFailure = {
          code: Number.isInteger(status) ? `http_${status}` : 'invalid_response',
          httpStatus: Number.isInteger(status) ? status : undefined,
          retryable,
        }
        if (!retryable) {
          emitLog(log, 'warn', `execution-unrunnable stopped requestId=${payload.idempotencyKey} httpStatus=${String(status)}`, {
            event: 'execution_unrunnable_failed',
            requestId: payload.idempotencyKey,
            workflowInstanceId: payload.workflowInstanceId,
            nodeVisitId: payload.nodeVisitId,
            targetAgentId: payload.targetAgentId,
            errorCode: payload.errorCode,
            httpStatus: status,
            attempts,
          })
          return {
            ok: false,
            stopped: true,
            stop: true,
            httpStatus: Number.isInteger(status) ? status : undefined,
            code: lastFailure.code,
            attempts,
            idempotencyKey: payload.idempotencyKey,
            payload,
          }
        }
      } catch (error) {
        const timedOut = error?.timeout === true || error?.code === 'timeout'
        lastFailure = {
          code: timedOut ? 'timeout' : 'network_error',
          ...(timedOut ? { timeout: true } : {}),
        }
      } finally {
        // AbortController only aborts the in-flight fetch; the race timeout
        // already guarantees settlement even for fetch fakes that ignore signals.
        void controller
      }
      if (attempt < maxAttempts) {
        const elapsedAfter = Math.max(0, clock() - startedAt)
        const remainingAfter = totalTimeoutMs - elapsedAfter
        if (remainingAfter <= 0) break
        const delay = Math.min(retryDelayMs * (2 ** (attempt - 1)), remainingAfter)
        await sleepWith(delay, sleepFn)
      }
    }
    const result = {
      ok: false,
      exhausted: true,
      stopped: true,
      stop: true,
      code: lastFailure?.code ?? 'report_failed',
      ...(lastFailure?.httpStatus === undefined ? {} : { httpStatus: lastFailure.httpStatus }),
      ...(lastFailure?.timeout === true ? { timeout: true } : {}),
      attempts,
      idempotencyKey: payload.idempotencyKey,
      payload,
    }
    emitLog(log, 'warn', `execution-unrunnable failed requestId=${payload.idempotencyKey} attempts=${attempts} code=${result.code}`, {
      event: 'execution_unrunnable_failed',
      requestId: payload.idempotencyKey,
      workflowInstanceId: payload.workflowInstanceId,
      nodeVisitId: payload.nodeVisitId,
      targetAgentId: payload.targetAgentId,
      errorCode: payload.errorCode,
      attempts,
      code: result.code,
    })
    return result
  }

  report.endpoint = endpoint
  report.path = EXECUTION_UNRUNNABLE_PATH
  report.buildPayload = (input) => buildExecutionUnrunnablePayload(input, { clock })
  return report
}

function retryableStatusSetHas(status) {
  return RETRYABLE_STATUS.has(status) || status >= 500
}

/** Normalize the injectable reporter option accepted by createRouterInvoker. */
export function resolveExecutionUnrunnableReporter(options = {}) {
  const candidate = options.executionUnrunnable
    ?? options.unrunnableReporter
    ?? options.onExecutionUnrunnable
    ?? options.reportExecutionUnrunnable
    ?? null
  if (candidate === null || candidate === undefined) return null
  if (typeof candidate === 'function') return candidate
  if (typeof candidate.report === 'function') return candidate.report.bind(candidate)
  if (typeof candidate.reportExecutionUnrunnable === 'function') return candidate.reportExecutionUnrunnable.bind(candidate)
  if (typeof candidate === 'object' && (candidate.endpoint || candidate.baseUrl || candidate.url || candidate.origin)
    && typeof (candidate.fetch ?? globalThis.fetch) === 'function') {
    return createExecutionUnrunnableReporter(candidate).report
  }
  return null
}

export { fail as executionUnrunnableFail }
