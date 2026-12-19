/**
 * HTTP tests for the /workflow-execution/* surface (WORKFLOW_EXECUTION_
 * CONTROL_V1 CTR-WEC1-003/006). Same harness discipline as scheduler-api:
 * a REAL loopback server over a fake cordis ctx, an INJECTABLE stub token
 * verifier, and a stub workflowExecutionAccess service. Pins the fail-closed
 * gate, the trace read contract, the kick contract (no payload echo,
 * kicked/coalesced both 200), and the execution-attention summary (zero
 * parameters, read-only selection over the same projection, same gate).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { apply as applyProductApi } from '../../src/index.js'
import { createStubTokenVerifier } from '../../src/scheduler-auth.js'

const INSTANCE = '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55'
const VISIT = '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11'
const INTENT = '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33'
const CASE_ID = '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e44'
const OWNER_PRINCIPAL = '6d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66'

const OK_TOKEN = 'bearer-wfexec'
const NOSCOPE_TOKEN = 'bearer-no-scope'

function fakeCtx(services) {
  const provided = new Map()
  const disposers = []
  return {
    get: (name) => services.get(name) ?? provided.get(name),
    provide: (name, value) => { provided.set(name, value) },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    async disposeAll() {
      for (const dispose of disposers.splice(0)) {
        try { await dispose() } catch { /* best effort */ }
      }
    },
  }
}

function stubRouter() {
  return {
    channelConversationId: (channel, externalId) => `${channel}:${externalId}`,
    getBinding: () => undefined,
    switchAgent: async () => ({}),
    route: async () => ({}),
  }
}

const stubDefinition = { listAgents: () => [] }

function stubAccess() {
  const calls = { traces: [], kicks: [], ownerWakes: [], attention: [] }
  return {
    calls,
    attention: async () => {
      calls.attention.push(Date.now())
      return {
        items: [{
          workflowInstanceId: INSTANCE,
          nodeVisitId: VISIT,
          executionState: 'OUTCOME_UNKNOWN',
          reason: 'run outcome unknown — reconciliation required; side effects possible (outcome_unknown fence)',
          attemptId: 'wfeat-abc',
          generation: 1,
          attemptCount: 1,
          startedAtMs: 1,
          updatedAtMs: 2,
        }],
        counts: {
          OUTCOME_UNKNOWN: 1,
          OWNER_PENDING: 0,
          RUN_ENDED_NO_TRANSITION: 0,
          STALE_NO_PROGRESS: 0,
          BLOCKED: 0,
        },
      }
    },
    traces: async ({ workflowInstanceId, nodeVisitId }) => {
      calls.traces.push({ workflowInstanceId, nodeVisitId })
      if (workflowInstanceId !== INSTANCE) return null
      return {
        workflowInstanceId: INSTANCE,
        nodeVisits: [{
          nodeVisitId: nodeVisitId ?? VISIT,
          attemptId: 'wfeat-abc',
          generation: 1,
          dispatchIntentId: INTENT,
          ownerPrincipalId: 'p-owner',
          agentId: 'agt_one',
          sessionId: 'main',
          executionState: 'RUNNING',
          attemptCount: 1,
          startedAtMs: 1,
          updatedAtMs: 2,
        }],
      }
    },
    kick: (payload) => {
      calls.kicks.push(payload)
      return calls.kicks.length > 1 ? { ok: true, coalesced: true } : { ok: true, kicked: true }
    },
    ownerAssistanceWake: async (payload) => {
      calls.ownerWakes.push(payload)
      return { ok: true, ...(calls.ownerWakes.length > 1 ? { reused: true } : {}) }
    },
  }
}

function principals() {
  return {
    [OK_TOKEN]: { principalId: 'p-one', agentId: 'agt_one', scopes: new Set(['workflow.execute']) },
    [NOSCOPE_TOKEN]: { principalId: 'p-two', agentId: 'agt_two', scopes: new Set(['forum.read']) },
  }
}

async function mount(t, { access = stubAccess(), verifier = createStubTokenVerifier(principals()) } = {}) {
  const services = new Map([
    ['agentRouter', stubRouter()],
    ['agentDefinition', stubDefinition],
    ['workflowExecutionAccess', access],
    ['schedulerTokenVerifier', verifier],
  ])
  const ctx = fakeCtx(services)
  const api = applyProductApi(ctx, { port: 0 })
  await new Promise((resolveReady) => {
    const wait = () => {
      const addr = api.address()
      if (addr?.port && addr.port !== 0) resolveReady()
      else setTimeout(wait, 10)
    }
    wait()
  })
  const addr = api.address()
  t.after(() => ctx.disposeAll())
  return { base: `http://127.0.0.1:${addr.port}`, access }
}

async function call(base, path, { token, method = 'GET', body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const parsed = await res.json().catch(() => null)
  return { status: res.status, body: parsed }
}

test('CTR-WEC1-003 gate: no token / bad token / wrong scope / unconfigured seam all fail closed', async (t) => {
  const { base } = await mount(t)

  let res = await call(base, `/workflow-execution/traces?workflowInstanceId=${INSTANCE}`)
  assert.equal(res.status, 401)
  assert.equal(res.body.error.code, 'unauthenticated')

  res = await call(base, `/workflow-execution/traces?workflowInstanceId=${INSTANCE}`, { token: 'nonsense' })
  assert.equal(res.status, 401)

  res = await call(base, `/workflow-execution/traces?workflowInstanceId=${INSTANCE}`, { token: NOSCOPE_TOKEN })
  assert.equal(res.status, 403)
  assert.equal(res.body.error.code, 'forbidden')

  // Unconfigured verifier seam: 401 even WITH a token (fail-closed, R-H9).
  const { base: bare } = await mount(t, { verifier: null })
  res = await call(bare, `/workflow-execution/traces?workflowInstanceId=${INSTANCE}`, { token: OK_TOKEN })
  assert.equal(res.status, 401)
})

test('CTR-WEC1-003 traces: valid query hits the seam; unknown instance 404; bad params 400', async (t) => {
  const { base, access } = await mount(t)

  const res = await call(base, `/workflow-execution/traces?workflowInstanceId=${INSTANCE}`, { token: OK_TOKEN })
  assert.equal(res.status, 200)
  assert.equal(res.body.workflowInstanceId, INSTANCE)
  assert.equal(res.body.nodeVisits[0].executionState, 'RUNNING')
  assert.equal(typeof res.body.generatedAtMs, 'number')
  assert.deepEqual(access.calls.traces, [{ workflowInstanceId: INSTANCE, nodeVisitId: undefined }])

  const withVisit = await call(base, `/workflow-execution/traces?workflowInstanceId=${INSTANCE}&nodeVisitId=${VISIT}`, { token: OK_TOKEN })
  assert.equal(withVisit.status, 200)
  assert.deepEqual(access.calls.traces.at(-1), { workflowInstanceId: INSTANCE, nodeVisitId: VISIT })

  const badUuid = await call(base, `/workflow-execution/traces?workflowInstanceId=not-a-uuid`, { token: OK_TOKEN })
  assert.equal(badUuid.status, 400)

  const missing = await call(base, `/workflow-execution/traces`, { token: OK_TOKEN })
  assert.equal(missing.status, 400)

  const unknown = await call(base, `/workflow-execution/traces?workflowInstanceId=9d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e99`, { token: OK_TOKEN })
  assert.equal(unknown.status, 404)
})

test('CTR-WEC1-006 kicks: valid kick 200 (kicked), never echoes the payload; malformed 400', async (t) => {
  const { base, access } = await mount(t)

  const res = await call(base, '/workflow-execution/kicks', {
    token: OK_TOKEN,
    method: 'POST',
    body: { workflowInstanceId: INSTANCE, nodeVisitId: VISIT, dispatchIntentId: INTENT },
  })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.kicked, true)
  assert.deepEqual(access.calls.kicks, [{ workflowInstanceId: INSTANCE, nodeVisitId: VISIT, dispatchIntentId: INTENT }])

  // A second kick coalesces server-side (stub returns coalesced) — still 200.
  const res2 = await call(base, '/workflow-execution/kicks', {
    token: OK_TOKEN,
    method: 'POST',
    body: { workflowInstanceId: INSTANCE, nodeVisitId: VISIT, dispatchIntentId: INTENT },
  })
  assert.equal(res2.status, 200)
  assert.equal(res2.body.coalesced, true)

  const bad = await call(base, '/workflow-execution/kicks', {
    token: OK_TOKEN,
    method: 'POST',
    body: { workflowInstanceId: INSTANCE },
  })
  assert.equal(bad.status, 400)

  const get = await call(base, '/workflow-execution/kicks', { token: OK_TOKEN })
  assert.equal(get.status, 404)
})

test('CTR-WEC1-006 kick reports not ready when the disabled poller declines the trigger', async (t) => {
  const { base } = await mount(t, {
    access: { kick: () => ({ ok: false, code: 'poller_unconfigured' }) },
  })
  const res = await call(base, '/workflow-execution/kicks', {
    token: OK_TOKEN,
    method: 'POST',
    body: { workflowInstanceId: INSTANCE, nodeVisitId: VISIT, dispatchIntentId: INTENT },
  })
  assert.equal(res.status, 503)
  assert.equal(res.body.error.code, 'not_ready')
})

test('owner-assistance wake: closed body + workflow.execute gate + retryable runtime failure', async (t) => {
  const { base, access } = await mount(t)
  const body = {
    workflowInstanceId: INSTANCE,
    nodeVisitId: VISIT,
    assistanceCaseId: CASE_ID,
    ownerPrincipalId: OWNER_PRINCIPAL,
    reason: 'RETURN_POLICY_EXHAUSTED',
  }

  let res = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body,
  })
  assert.equal(res.status, 200)
  assert.equal(res.body.delivered, true)
  assert.deepEqual(access.calls.ownerWakes, [body])

  res = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body,
  })
  assert.equal(res.status, 200)
  assert.equal(res.body.reused, true)

  const extra = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body: { ...body, principalId: OWNER_PRINCIPAL },
  })
  assert.equal(extra.status, 400)
  assert.equal(extra.body.error.code, 'invalid_arguments')

  const denied = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: NOSCOPE_TOKEN, method: 'POST', body,
  })
  assert.equal(denied.status, 403)

  const failing = {
    ...stubAccess(),
    ownerAssistanceWake: async () => ({ ok: false, code: 'principal_disabled' }),
  }
  const { base: failBase } = await mount(t, { access: failing })
  const retryable = await call(failBase, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body,
  })
  assert.equal(retryable.status, 503)
  assert.equal(retryable.body.error.code, 'principal_disabled')
})

test('governance child review wake accepts the closed typed phase and paired optional submission proof', async (t) => {
  const { base, access } = await mount(t)
  const body = {
    phase: 'GOVERNANCE_CHILD_REVIEW',
    workflowInstanceId: INSTANCE,
    nodeVisitId: VISIT,
    assistanceCaseId: CASE_ID,
    ownerPrincipalId: OWNER_PRINCIPAL,
    ownerBindingId: '7d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77',
    reviewWakeId: '8d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e88',
    bindingId: '9d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e99',
    governanceChildInstanceId: 'ad5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9eaa',
    childNodeVisitId: 'bd5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9ebb',
    childDefinitionVersionId: 'cd5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9ecc',
    childTerminalEventId: 'dd5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9edd',
    acceptanceTransitionId: 'ed5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9eee',
    acceptanceContractDigest: 'a'.repeat(64),
    childSubmissionId: 'fd5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9eff',
    childSubmissionDigest: 'b'.repeat(64),
  }

  const res = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body,
  })
  assert.equal(res.status, 200)
  assert.deepEqual(access.calls.ownerWakes, [body])

  const withoutSubmission = { ...body }
  delete withoutSubmission.childSubmissionId
  delete withoutSubmission.childSubmissionDigest
  const noSubmission = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body: withoutSubmission,
  })
  assert.equal(noSubmission.status, 200)
  assert.deepEqual(access.calls.ownerWakes[1], withoutSubmission)

  const missingContractDigest = { ...withoutSubmission }
  delete missingContractDigest.acceptanceContractDigest
  const missingDigest = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body: missingContractDigest,
  })
  assert.equal(missingDigest.status, 400)

  const invalidDigest = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body: { ...body, childSubmissionDigest: 'not-a-sha256' },
  })
  assert.equal(invalidDigest.status, 400)
  assert.equal(invalidDigest.body.error.code, 'invalid_arguments')

  const unpairedSubmission = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body: (() => { const { childSubmissionDigest, ...unpaired } = body; return unpaired })(),
  })
  assert.equal(unpairedSubmission.status, 400)

  const invalidIdentity = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body: { ...withoutSubmission, bindingId: 'not-a-uuid' },
  })
  assert.equal(invalidIdentity.status, 400)

  const unknown = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN, method: 'POST', body: { ...body, phase: 'INITIAL', reason: 'contradictory' },
  })
  assert.equal(unknown.status, 400)
  assert.equal(access.calls.ownerWakes.length, 2)
})

test('CTR-WEC1-003: access service absent → 503 not_ready (fail-closed, honest)', async (t) => {
  const { base } = await mount(t, { access: null })
  const res = await call(base, `/workflow-execution/traces?workflowInstanceId=${INSTANCE}`, { token: OK_TOKEN })
  assert.equal(res.status, 503)
})

test('attention: zero-parameter fleet summary 200; read-only boundary (no kick/wake/trace side calls)', async (t) => {
  const { base, access } = await mount(t)

  const res = await call(base, '/workflow-execution/attention', { token: OK_TOKEN })
  assert.equal(res.status, 200)
  assert.equal(res.body.items.length, 1)
  assert.equal(res.body.items[0].workflowInstanceId, INSTANCE)
  assert.equal(res.body.items[0].executionState, 'OUTCOME_UNKNOWN')
  assert.match(res.body.items[0].reason, /outcome unknown/)
  assert.equal(res.body.counts.OUTCOME_UNKNOWN, 1)
  assert.equal(typeof res.body.generatedAtMs, 'number')
  assert.equal(access.calls.attention.length, 1)

  // Read-only boundary at the dispatch level: the attention read triggered
  // no mutation-shaped seams (kicks / owner wakes / instance-scoped reads).
  assert.deepEqual(access.calls.kicks, [])
  assert.deepEqual(access.calls.ownerWakes, [])
  assert.deepEqual(access.calls.traces, [])

  // POST to the read surface is not a route (method boundary).
  const post = await call(base, '/workflow-execution/attention', { token: OK_TOKEN, method: 'POST', body: {} })
  assert.equal(post.status, 404)
})

test('attention: same fail-closed gate (no token / wrong scope / unconfigured seam) + closed query', async (t) => {
  const { base } = await mount(t)

  const noToken = await call(base, '/workflow-execution/attention')
  assert.equal(noToken.status, 401)
  assert.equal(noToken.body.error.code, 'unauthenticated')

  const noScope = await call(base, '/workflow-execution/attention', { token: NOSCOPE_TOKEN })
  assert.equal(noScope.status, 403)
  assert.equal(noScope.body.error.code, 'forbidden')

  const { base: bare } = await mount(t, { verifier: null })
  const unconfigured = await call(bare, '/workflow-execution/attention', { token: OK_TOKEN })
  assert.equal(unconfigured.status, 401)

  const { base: strict } = await mount(t)
  const withParams = await call(strict, '/workflow-execution/attention?workflowInstanceId=9d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e99', { token: OK_TOKEN })
  assert.equal(withParams.status, 400)
  assert.equal(withParams.body.error.code, 'invalid_query')

  const unwired = await mount(t, { access: { traces: async () => null } })
  const noSeam = await call(unwired.base, '/workflow-execution/attention', { token: OK_TOKEN })
  assert.equal(noSeam.status, 503)
  assert.equal(noSeam.body.error.code, 'not_ready')
})

test('Phase 3 unified SERVICE ingress: paired SERVICE gate covers kicks, wakes, and OWNER_FOLLOWUP on /owner-assistance-wakes', async (t) => {
  const SVC_PRINCIPAL = '5693f6ef-a369-4de4-890b-ab3f7d6a2847'
  const SVC_CLIENT = 'mc_svc_workflow_unified_test'
  const SVC_TOKEN = 'bearer-svc-paired'
  const WRONG_SVC_TOKEN = 'bearer-svc-wrong-client'
  const AGENT_TOKEN = 'bearer-legacy-agent'

  const followupAccepted = []
  const baseAccess = stubAccess()
  const trustedWorkflowService = {
    servicePrincipalId: SVC_PRINCIPAL,
    servicePrincipalType: 'service',
    serviceClientId: SVC_CLIENT,
  }
  const access = {
    ...baseAccess,
    trustedWorkflowService,
    ownerFollowup: {
      config: { ...trustedWorkflowService, restrictedOwnerChannel: true },
      accept: async ({ packet, requestId, requestDigest, service }) => {
        followupAccepted.push({ packet, requestId, service })
        return { ok: true, accepted: true, requestId, requestDigest }
      },
    },
  }
  const verifier = createStubTokenVerifier({
    [SVC_TOKEN]: {
      principalId: SVC_PRINCIPAL,
      principalType: 'service',
      clientId: SVC_CLIENT,
      scopes: new Set(['workflow.execute']),
    },
    [WRONG_SVC_TOKEN]: {
      principalId: SVC_PRINCIPAL,
      principalType: 'service',
      clientId: 'mc_other_client',
      scopes: new Set(['workflow.execute']),
    },
    [AGENT_TOKEN]: {
      principalId: '11111111-1111-4111-8111-111111111111',
      principalType: 'agent',
      agentId: 'agt_legacy',
      clientId: 'mc_legacy_agent',
      scopes: new Set(['workflow.execute']),
    },
  })

  const { base } = await mount(t, { access, verifier })

  // 1. Legacy agent token is rejected (403) on kicks and wakes when paired SERVICE identity is configured.
  const kickAgent = await call(base, '/workflow-execution/kicks', {
    token: AGENT_TOKEN,
    method: 'POST',
    body: { workflowInstanceId: INSTANCE, nodeVisitId: VISIT, dispatchIntentId: INTENT },
  })
  assert.equal(kickAgent.status, 403)

  const wakeAgent = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: AGENT_TOKEN,
    method: 'POST',
    body: {
      workflowInstanceId: INSTANCE,
      nodeVisitId: VISIT,
      assistanceCaseId: CASE_ID,
      ownerPrincipalId: OWNER_PRINCIPAL,
      reason: 'RETURN_POLICY_EXHAUSTED',
    },
  })
  assert.equal(wakeAgent.status, 403)

  // Wrong SERVICE clientId is also rejected (403).
  const kickWrongClient = await call(base, '/workflow-execution/kicks', {
    token: WRONG_SVC_TOKEN,
    method: 'POST',
    body: { workflowInstanceId: INSTANCE, nodeVisitId: VISIT, dispatchIntentId: INTENT },
  })
  assert.equal(kickWrongClient.status, 403)

  // Read-only traces still work for agent tokens with workflow.execute.
  const traceAgent = await call(base, `/workflow-execution/traces?workflowInstanceId=${INSTANCE}`, {
    token: AGENT_TOKEN,
  })
  assert.equal(traceAgent.status, 200)

  // 2. Paired SERVICE token succeeds on kicks, initial wakes, AND unified OWNER_FOLLOWUP on /owner-assistance-wakes.
  const kickSvc = await call(base, '/workflow-execution/kicks', {
    token: SVC_TOKEN,
    method: 'POST',
    body: { workflowInstanceId: INSTANCE, nodeVisitId: VISIT, dispatchIntentId: INTENT },
  })
  assert.equal(kickSvc.status, 200)
  assert.equal(kickSvc.body.ok, true)

  const wakeSvc = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: SVC_TOKEN,
    method: 'POST',
    body: {
      workflowInstanceId: INSTANCE,
      nodeVisitId: VISIT,
      assistanceCaseId: CASE_ID,
      ownerPrincipalId: OWNER_PRINCIPAL,
      reason: 'RETURN_POLICY_EXHAUSTED',
    },
  })
  assert.equal(wakeSvc.status, 200)
  assert.equal(wakeSvc.body.delivered, true)

  const followupBody = {
    phase: 'OWNER_FOLLOWUP',
    workflowInstanceId: INSTANCE,
    nodeVisitId: VISIT,
    assistanceCaseId: CASE_ID,
    ownerPrincipalId: OWNER_PRINCIPAL,
    round: 1,
    reason: 'RECHECK',
  }
  const unifiedFollowup = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: SVC_TOKEN,
    method: 'POST',
    body: followupBody,
  })
  assert.equal(unifiedFollowup.status, 200)
  assert.equal(unifiedFollowup.body.ok, true)
  assert.equal(followupAccepted.length, 1)
  assert.equal(followupAccepted[0].service.clientId, SVC_CLIENT)
  assert.equal(baseAccess.calls.ownerWakes.length, 1)

  // Retired /owner-assistance-followups route is gone (404); all Owner notifications use /owner-assistance-wakes.
  const retiredFollowup = await call(base, '/workflow-execution/owner-assistance-followups', {
    token: SVC_TOKEN,
    method: 'POST',
    body: { ...followupBody, round: 2 },
  })
  assert.equal(retiredFollowup.status, 404)
  assert.equal(followupAccepted.length, 1)
})

test('Phase 3 unified /owner-assistance-wakes fails closed (503) for OWNER_FOLLOWUP when ownerFollowup seam is absent', async (t) => {
  const { base, access } = await mount(t)
  const res = await call(base, '/workflow-execution/owner-assistance-wakes', {
    token: OK_TOKEN,
    method: 'POST',
    body: {
      phase: 'OWNER_FOLLOWUP',
      workflowInstanceId: INSTANCE,
      nodeVisitId: VISIT,
      assistanceCaseId: CASE_ID,
      ownerPrincipalId: OWNER_PRINCIPAL,
      round: 1,
      reason: 'RECHECK',
    },
  })
  assert.equal(res.status, 503)
  assert.equal(res.body.error.code, 'not_ready')
  assert.equal(access.calls.ownerWakes.length, 0)
})
