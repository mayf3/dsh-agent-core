/**
 * Route-wiring test for the restricted Owner follow-up ingress
 * (CTR-OF-004/005): mounts the real product-api HTTP server over a fake ctx
 * with the shared workflowExecutionTokenVerifier + workflowExecutionAccess
 * seam and pins fail-closed rejection plus handler dispatch through the
 * durable acceptance seam.
 */

import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createOwnerFollowupConsumer } from '../../../production-runtime/src/workflow/owner-followup-consumer.js'
import { createOwnerFollowupAcceptance } from '../../../production-runtime/src/workflow/owner-assistance-followup-acceptance.js'
import assert from 'node:assert/strict'

import { apply as applyProductApi } from '../../src/index.js'
import { createStubTokenVerifier } from '../../src/scheduler-auth.js'
import { OWNER_ASSISTANCE_FOLLOWUP_PATH, OWNER_ASSISTANCE_WAKE_PATH } from '../../../production-runtime/src/workflow/owner-assistance-followup.js'
import {
  ownerFollowupRequestDigest,
  ownerFollowupRequestId,
} from '../../../production-runtime/src/workflow/owner-assistance-followup-contract.js'

const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111'
const VISIT_ID = '22222222-2222-4222-8222-222222222222'
const CASE_ID = '33333333-3333-4333-8333-333333333333'
const OWNER_PRINCIPAL = '44444444-4444-4444-8444-444444444444'
const SVC_PRINCIPAL = '55555555-5555-4555-8555-555555555555'
const OTHER_PRINCIPAL = '66666666-6666-4666-8666-666666666666'
const SERVICE_CLIENT_ID = 'svc-workflow'

const SVC_TOKEN = 'svc-workflow-access-token'
const WRONG_PRINCIPAL_TOKEN = 'wrong-principal-token'
const WRONG_CLIENT_TOKEN = 'wrong-client-token'
const NOSCOPE_TOKEN = 'no-scope-token'

const CONFIG = Object.freeze({
  servicePrincipalId: SVC_PRINCIPAL,
  servicePrincipalType: 'service',
  serviceClientId: SERVICE_CLIENT_ID,
  restrictedOwnerChannel: true,
})

const PACKET = Object.freeze({
  phase: 'OWNER_FOLLOWUP',
  workflowInstanceId: WORKFLOW_ID,
  nodeVisitId: VISIT_ID,
  assistanceCaseId: CASE_ID,
  ownerPrincipalId: OWNER_PRINCIPAL,
  round: 1,
  reason: 'RECHECK',
})

const EXPECTED_KEY = `wfassist-followup-${CASE_ID}-${OWNER_PRINCIPAL}-1`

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

function principals() {
  return {
    [SVC_TOKEN]: {
      principalId: SVC_PRINCIPAL,
      principalType: 'service',
      clientId: SERVICE_CLIENT_ID,
      scopes: new Set(['workflow.execute']),
    },
    [WRONG_PRINCIPAL_TOKEN]: {
      principalId: OTHER_PRINCIPAL,
      principalType: 'service',
      clientId: SERVICE_CLIENT_ID,
      scopes: new Set(['workflow.execute']),
    },
    [WRONG_CLIENT_TOKEN]: {
      principalId: SVC_PRINCIPAL,
      principalType: 'service',
      clientId: 'svc-other',
      scopes: new Set(['workflow.execute']),
    },
    [NOSCOPE_TOKEN]: {
      principalId: SVC_PRINCIPAL,
      principalType: 'service',
      clientId: SERVICE_CLIENT_ID,
      scopes: new Set(['workflow.read']),
    },
  }
}

async function prepared(t, config, monitor) {
  const dir = mkdtempSync(join(tmpdir(), 'route-accept-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binding = {
    ownerPrincipalId: OWNER_PRINCIPAL, agentId: 'agt_owner', enabled: true,
    capabilities: ['workflow.read', 'workflow.execute'],
  }
  const acceptance = createOwnerFollowupAcceptance({
    dir, ownerChannels: [binding], pollerAgentId: 'agt_poller',
    principalAccess: { handlers: { agent_resolve_principal: {
      resolve: async () => ({ ok: true, result: { agentId: binding.agentId } }),
    } } },
  })
  const accept = acceptance.store.accept.bind(acceptance.store)
  acceptance.store.accept = input => {
    if (monitor.calls) {
      monitor.calls.push(input)
      return accept(input)
    }
    return monitor(input)
  }
  const unavailable = async () => ({ ok: false })
  const consumer = createOwnerFollowupConsumer({
    acceptance, service: config, consumers: [{
      ...binding, ready: () => true, nextSuggestion: unavailable, retestGate: unavailable,
      io: {
        readDetail: unavailable, readDecisionRouting: unavailable, readOwnerInbox: unavailable,
        classify: unavailable, custody: unavailable, resolve: unavailable,
        escalateToHuman: unavailable, reconcile: unavailable,
      },
    }],
  })
  await consumer.start()
  t.after(() => consumer.stop())
  return consumer
}

async function mount(t, { ownerFollowup, bare = false, verifier = createStubTokenVerifier(principals()) } = {}) {
  if (ownerFollowup && !bare) {
    ownerFollowup.accept = await prepared(t, ownerFollowup.config, ownerFollowup.accept)
  }
  const services = new Map([
    ['agentRouter', stubRouter()],
    ['agentDefinition', { listAgents: () => [] }],
    ['workflowExecutionAccess', { ownerFollowup }],
    ['workflowExecutionTokenVerifier', verifier],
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
  return { base: `http://127.0.0.1:${addr.port}` }
}

async function call(base, path, { token, method = 'POST', body } = {}) {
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

function recordingAccept() {
  return { calls: [] }
}

test('CTR-OF-004 route: unauthorized and malformed follow-up requests fail closed', async (t) => {
  const accept = recordingAccept()
  const { base } = await mount(t, { ownerFollowup: { config: CONFIG, accept } })

  let res = await call(base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { body: PACKET })
  assert.equal(res.status, 401)
  assert.equal(res.body.error.code, 'unauthenticated')

  res = await call(base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { token: 'unknown', body: PACKET })
  assert.equal(res.status, 401)

  res = await call(base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { token: WRONG_PRINCIPAL_TOKEN, body: PACKET })
  assert.equal(res.status, 403)
  assert.equal(res.body.error.code, 'forbidden')

  res = await call(base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { token: WRONG_CLIENT_TOKEN, body: PACKET })
  assert.equal(res.status, 403)

  res = await call(base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { token: NOSCOPE_TOKEN, body: PACKET })
  assert.equal(res.status, 403)

  res = await call(base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { token: SVC_TOKEN, method: 'GET' })
  assert.equal(res.status, 404)

  res = await call(base, `${OWNER_ASSISTANCE_FOLLOWUP_PATH}?round=1`, { token: SVC_TOKEN, body: PACKET })
  assert.equal(res.status, 400)
  assert.equal(res.body.error.code, 'invalid_arguments')

  res = await call(base, OWNER_ASSISTANCE_FOLLOWUP_PATH, {
    token: SVC_TOKEN,
    body: { ...PACKET, extra: true },
  })
  assert.equal(res.status, 400)
  assert.equal(res.body.error.code, 'invalid_arguments')

  assert.equal(accept.calls.length, 0)

  const unconfigured = await mount(t, { ownerFollowup: null })
  res = await call(unconfigured.base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { token: SVC_TOKEN, body: PACKET })
  assert.equal(res.status, 503)
  assert.equal(res.body.error.code, 'not_ready')

  const invalidConfig = await mount(t, {
    ownerFollowup: { config: { ...CONFIG, servicePrincipalType: 'agent' }, accept },
  })
  res = await call(invalidConfig.base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { token: SVC_TOKEN, body: PACKET })
  assert.equal(res.status, 503)
  assert.equal(res.body.error.code, 'not_ready')
  assert.equal(accept.calls.length, 0)
})

test('CTR-OF-004 route: valid verified packet dispatches through handler into durable acceptance', async (t) => {
  const accept = recordingAccept()
  const { base } = await mount(t, { ownerFollowup: { config: CONFIG, accept } })

  const res = await call(base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { token: SVC_TOKEN, body: PACKET })
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { ok: true, requestId: EXPECTED_KEY })
  assert.equal(accept.calls.length, 1)
  assert.deepEqual(accept.calls[0].packet, PACKET)
  assert.equal(accept.calls[0].requestId, ownerFollowupRequestId(PACKET))
  assert.equal(accept.calls[0].requestDigest, ownerFollowupRequestDigest(PACKET))
  assert.deepEqual(accept.calls[0].service, {
    principalId: SVC_PRINCIPAL,
    principalType: 'service',
    clientId: SERVICE_CLIENT_ID,
  })

  const conflictAccept = async (input) => {
    assert.equal(input.requestId, EXPECTED_KEY)
    return { ok: false, conflict: true, code: 'owner_followup_conflict' }
  }
  const conflicting = await mount(t, { ownerFollowup: { config: CONFIG, accept: conflictAccept } })
  const conflict = await call(conflicting.base, OWNER_ASSISTANCE_FOLLOWUP_PATH, {
    token: SVC_TOKEN,
    body: { ...PACKET, reason: 'OWNER_CHANGED' },
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'owner_followup_conflict')
})

test('CTR-OF-004: mandatory pairing and durable receipt, no legacy fallback', async (t) => {
  const accept = recordingAccept()
  const { base } = await mount(t, { ownerFollowup: { config: CONFIG, accept } })
  const legacy = await call(base, OWNER_ASSISTANCE_WAKE_PATH, { token: SVC_TOKEN, body: PACKET })
  assert.equal(legacy.status, 400)
  assert.equal(accept.calls.length, 0)
  const wrongPhase = await call(base, OWNER_ASSISTANCE_FOLLOWUP_PATH, {
    token: SVC_TOKEN, body: { ...PACKET, phase: 'GOVERNANCE_CHILD_REVIEW' },
  })
  assert.equal(wrongPhase.status, 400)
  assert.equal(accept.calls.length, 0)
  const incomplete = await mount(t, {
    ownerFollowup: { config: CONFIG, accept: async () => ({ ok: true, accepted: true }) },
  })
  const response = await call(incomplete.base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { token: SVC_TOKEN, body: PACKET })
  assert.equal(response.status, 503)
})

test('CTR-OF-005: bare acceptance callbacks cannot provide an unconsumed HTTP ACK', async t => {
  const { base } = await mount(t, {
    bare: true, ownerFollowup: {
      config: CONFIG,
      accept: async ({ requestId, requestDigest }) => ({ ok: true, accepted: true, requestId, requestDigest }),
    },
  })
  const res = await call(base, OWNER_ASSISTANCE_FOLLOWUP_PATH, { token: SVC_TOKEN, body: PACKET })
  assert.equal(res.status, 503)
})
