import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildExecutionUnrunnablePayload, createExecutionUnrunnableReporter, createRouterInvoker,
  EXECUTION_UNRUNNABLE_PATH, executionUnrunnableIdempotencyKey, resolveExecutionUnrunnableReporter,
} from '../src/index.js'

const enabled = { workflowTimerEscalationEnabled: true }
const baseUrl = 'https://workflow.invalid'
const workflow = {
  workflowInstanceId: 'db3f1008-d7b2-499c-9040-c3ca01a767c6',
  nodeVisitId: '14bc316d-a7cf-4c6d-a78b-11087207c7d2',
}
const fact = { ...workflow, targetAgentId: 'agt_test', errorCode: 'AGENT_NOT_FOUND' }
const request = { agentId: fact.targetAgentId, workflow, sessionId: 's', message: 'private chat body' }
const never = () => new Promise(() => {})
const failure = code => Object.assign(new Error('Bearer secret-value private chat body'), { code })
const absent = {
  getAgent() {
    throw Object.assign(failure('AGENT_NOT_FOUND'), {
      evidence: { token: 'secret-value' }, reconciliationHandle: 'Bearer secret-value', deadlineAtWallMs: request.message,
    })
  },
}
const router = { runTurnWithRouteChain() { assert.fail('pre-start rejection must not dispatch') } }
const noSecrets = value => assert.doesNotMatch(JSON.stringify(value), /Bearer|secret-value|private chat body/)

test('Slice 1 regression: URL configuration resolves to the factory function and posts a closed envelope', async () => {
  const calls = []
  const report = resolveExecutionUnrunnableReporter({
    ...enabled,
    executionUnrunnable: {
      baseUrl, token: 'secret-value',
      fetch: async (url, options) => { calls.push([url, options]); return { status: 200 } },
    },
  })
  assert.equal(typeof report, 'function')
  const result = await report({ ...fact, generation: 7, message: request.message })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  const [url, options] = calls[0]
  assert.equal(url, baseUrl + EXECUTION_UNRUNNABLE_PATH)
  assert.equal(options.method, 'POST')
  assert.equal(options.redirect, 'error')
  assert.equal(options.headers.authorization, 'Bearer secret-value')
  assert.deepEqual(JSON.parse(options.body), { ...fact, idempotencyKey: result.idempotencyKey, observedAt: result.payload.observedAt })
  assert.equal(result.audit.generation, 7)
  noSecrets(result)
})

for (const code of ['AGENT_NOT_FOUND', 'AGENT_DISABLED']) {
  test(`managed ${code} is reported before returning the original pre-start failure`, async () => {
    const calls = []
    const audit = []
    const requestId = `wfhr-${workflow.workflowInstanceId}-${workflow.nodeVisitId}-${code}-1`
    const invoke = createRouterInvoker(router, {
      ...enabled,
      definition: code === 'AGENT_DISABLED' ? { getAgent: () => ({ disabled: true }) } : absent,
      log: (event, item) => audit.push(item),
      executionUnrunnable: {
        baseUrl, getAccessToken: () => 'secret-value',
        fetch: async (_, { body }) => {
          calls.push(JSON.parse(body))
          return {
            status: 200,
            json: async () => ({
              ...workflow, reason: code, accepted: true, generation: 1, requestId,
              message: request.message, token: 'secret-value',
            }),
          }
        },
      },
    })
    const outcome = await invoke({ ...request, targetAgentId: 'wrong' })
    assert.equal(outcome.status, 'error')
    assert.equal(outcome.started, false)
    assert.equal(outcome.executionUnrunnable.reported, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].errorCode, code)
    assert.equal(calls[0].targetAgentId, request.agentId)
    assert.deepEqual(audit, [{
      event: 'execution_unrunnable_reported', requestId, ...workflow, reason: code, generation: 1,
      status: 'reported', redacted: true, httpStatus: 200, attempts: 1,
    }])
    noSecrets([outcome, calls, audit, invoke.calls])
  })
}

test('idempotency binds all four coordinates and survives time changes', () => {
  const first = buildExecutionUnrunnablePayload(fact, { clock: () => 10 })
  const later = buildExecutionUnrunnablePayload(fact, { clock: () => 1000 })
  assert.notEqual(first.observedAt, later.observedAt)
  assert.equal(first.idempotencyKey, later.idempotencyKey)
  for (const key of Object.keys(fact)) {
    const other = key === 'errorCode' ? 'AGENT_DISABLED' : 'other'
    assert.notEqual(executionUnrunnableIdempotencyKey({ ...fact, [key]: other }), first.idempotencyKey)
  }
  assert.throws(() => buildExecutionUnrunnablePayload({ ...fact, idempotencyKey: 'fake' }))
  assert.throws(() => buildExecutionUnrunnablePayload({ ...fact, targetAgentId: 'token:secret-value' }))
})

test('finite exponential retries reuse the exact body and sanitize final errors', async () => {
  const bodies = []
  const delays = []
  const audit = []
  const report = createExecutionUnrunnableReporter({
    ...enabled, baseUrl, token: 'secret-value', maxAttempts: 3, retryDelayMs: 5,
    log: (event, item) => audit.push(item), sleep: ms => delays.push(ms),
    fetch: async (_, { body }) => {
      bodies.push(body)
      if (bodies.length === 2) throw failure('transport')
      return { status: 503, body: request.message }
    },
  })
  const result = await report(fact)
  assert.equal(result.exhausted, true)
  assert.equal(result.attempts, 3)
  assert.deepEqual(delays, [5, 10])
  assert.deepEqual(bodies, Array(3).fill(bodies[0]))
  assert.equal(audit[0].status, 'failed')
  assert.equal(audit[0].generation, null)
  noSecrets([result, audit])
})

test('409 immediately stops with one redacted reconciliation and no backoff', async () => {
  const logged = []
  let conflicts = 0, calls = 0, delays = 0
  const report = createExecutionUnrunnableReporter({
    ...enabled, baseUrl, maxAttempts: 8, sleep: () => { delays++ },
    fetch: () => { calls++; return { status: 409, body: 'Bearer secret-value' } },
    onConflict: () => { conflicts++ },
    log: { reconciliation: message => logged.push(JSON.parse(message)) },
  })
  const result = await report(fact)
  assert.equal(result.stopped, true)
  assert.equal(result.reconciliation, true)
  assert.deepEqual([calls, conflicts, delays, logged.length], [1, 1, 0, 1])
  assert.equal(logged[0].requestId, result.idempotencyKey)
  assert.equal(logged[0].httpStatus, 409)
  assert.equal(logged[0].reason, fact.errorCode)
  noSecrets([result, logged])
})

test('deadline fences hung fetches, token providers, late credentials and injected reporters', { timeout: 3000 }, async () => {
  let signal, resolveToken, sent = 0
  const options = { ...enabled, baseUrl, maxAttempts: 1, timeoutMs: 20 }
  const hung = createExecutionUnrunnableReporter({
    ...options, fetch: (_, request) => { signal = request.signal; return never() },
  })
  assert.equal((await hung(fact)).timeout, true)
  assert.equal(signal.aborted, true)
  const stalled = createExecutionUnrunnableReporter({
    ...options, getToken: () => new Promise(resolve => { resolveToken = resolve }),
    fetch: () => { sent++; return { status: 200 } },
  })
  assert.equal((await stalled(fact)).timeout, true)
  resolveToken('secret-value')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sent, 0)
  const invoke = createRouterInvoker(router, {
    ...enabled, definition: absent, executionUnrunnable: never, executionUnrunnableTimeoutMs: 20,
  })
  assert.equal((await invoke(request)).executionUnrunnable.timeout, true)
})

test('a stalled optional 2xx receipt never retries an accepted POST', { timeout: 3000 }, async () => {
  let posts = 0
  const report = createExecutionUnrunnableReporter({
    ...enabled, baseUrl, timeoutMs: 20, retryDelayMs: 0,
    fetch: () => { posts++; return { status: 200, json: never } },
  })
  const result = await report(fact)
  assert.equal(result.ok, true)
  assert.equal(result.audit.requestId, result.idempotencyKey)
  assert.equal(posts, 1)
})

test('default-off and rollback suppress callbacks and HTTP, including an explicitly wired client', async t => {
  const prior = process.env.WORKFLOW_TIMER_ESCALATION_ENABLED
  t.after(() => {
    if (prior === undefined) delete process.env.WORKFLOW_TIMER_ESCALATION_ENABLED
    else process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = prior
  })
  delete process.env.WORKFLOW_TIMER_ESCALATION_ENABLED
  let attempts = 0
  const http = { baseUrl, fetch: () => { attempts++; return { status: 200 } } }
  const invoke = options => createRouterInvoker(router, { definition: absent, executionUnrunnable: http, ...options })(request)
  assert.equal((await invoke()).executionUnrunnable, undefined)
  assert.equal((await createExecutionUnrunnableReporter(http)(fact)).skipped, true)
  process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = 'true'
  assert.equal((await invoke()).executionUnrunnable.ok, true)
  assert.equal((await invoke({ workflowTimerEscalationEnabled: false })).executionUnrunnable, undefined)
  process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = 'false'
  assert.equal((await invoke({ executionUnrunnable: () => { attempts++ } })).executionUnrunnable, undefined)
  assert.equal(attempts, 1)
})

test('no fast feedback for unmanaged, unknown, or already dispatched outcomes', async () => {
  let reports = 0
  const opts = { ...enabled, executionUnrunnable: () => { reports++ } }
  const unmanaged = createRouterInvoker(router, { ...opts, definition: absent })
  await unmanaged({ agentId: 'agt_test', message: 'no coordinates' })
  for (const dispatched of [false, true]) {
    const invoke = createRouterInvoker({
      async runTurnWithRouteChain(_, { opts }) {
        if (dispatched) opts.onDispatch()
        throw Object.assign(failure('AGENT_DISABLED'), dispatched ? {} : { envelope: 'outcome_unknown' })
      },
    }, opts)
    assert.equal((await invoke(request)).status, 'outcome_unknown')
  }
  assert.equal(reports, 0)
})

test('injected callback results and exceptions are projected before scheduler evidence', async () => {
  for (const callback of [
    () => { throw failure('secret-value') },
    () => ({ ok: true, text: request.message, authorization: 'Bearer secret-value' }),
  ]) {
    const invoke = createRouterInvoker(router, { ...enabled, definition: absent, executionUnrunnable: callback })
    const result = await invoke(request)
    assert.equal(result.started, false)
    noSecrets([result, invoke.calls])
  }
})
