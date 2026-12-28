// CTR-OF-004/005. Exercise the actual loopback API, verifier, capability
// assembly and durable store. Only the issuer, registry and resolver are
// synthetic. The restricted worker uses controlled read and stop fixtures.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { apply } from '../../src/index.js'
import { ownerFollowupRequestDigest } from '../../../production-runtime/src/workflow/owner-assistance-followup-contract.js'
import { createJwksTokenVerifier } from '../../src/scheduler-auth.js'
import { mountWorkflowCapabilityRuntime } from '../../../production-runtime/src/workflow/capability-runtime.js'
import { OWNER_ASSISTANCE_FOLLOWUP_PATH, OWNER_ASSISTANCE_WAKE_PATH } from '../../../production-runtime/src/workflow/owner-assistance-followup.js'

const service = {
  servicePrincipalId: randomUUID(),
  servicePrincipalType: 'service',
  serviceClientId: 'workflow-test-client',
}
const packet = {
  phase: 'OWNER_FOLLOWUP',
  workflowInstanceId: randomUUID(),
  nodeVisitId: randomUUID(),
  assistanceCaseId: randomUUID(),
  ownerPrincipalId: randomUUID(),
  round: 1,
  reason: 'RECHECK',
}
const requestId = `wfassist-followup-${packet.assistanceCaseId}-${packet.ownerPrincipalId}-1`
const issuer = 'local-issuer'
const audience = 'workflow-test'
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const kid = 'ephemeral-test-key'
const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' }

function token(overrides = {}) {
  const now = Math.floor(Date.now() / 1000)
  const claims = {
    iss: issuer, aud: audience, sub: service.servicePrincipalId, principal_type: 'service',
    client_id: service.serviceClientId, scope: 'workflow.execute', type: 'access',
    token_use: 'access', version: 'v1', iat: now, nbf: now, exp: now + 300,
    jti: randomUUID(), ...overrides,
  }
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const data = encode({ alg: 'RS256', typ: 'JWT', kid }) + '.' + encode(claims)
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')
}

const flags = [
  'WORKFLOW_SERVICE_PRINCIPAL_ID', 'WORKFLOW_SERVICE_CLIENT_ID',
  'WORKFLOW_OWNER_FOLLOWUP_ENABLED', 'WORKFLOW_OWNER_FOLLOWUP_SERVICE_PRINCIPAL_ID',
  'WORKFLOW_OWNER_FOLLOWUP_SERVICE_CLIENT_ID',
]
const original = new Map(flags.map(key => [key, process.env[key]]))
beforeEach(() => {
  for (const key of flags) delete process.env[key]
})
afterEach(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function binding() {
  return {
    ownerPrincipalId: packet.ownerPrincipalId, agentId: 'agt_owner', enabled: true,
    capabilities: ['workflow.read', 'workflow.execute'],
  }
}

function host() {
  const calls = []
  const unexpected = async () => {
    calls.push('unexpected')
    throw new Error('unexpected owner operation')
  }
  return {
    ownerPrincipalId: packet.ownerPrincipalId, agentId: 'agt_owner', calls,
    ready: async () => true,
    io: {
      async readDetail() {
        calls.push('detail')
        return { ok: true, result: {
          ...packet, currentNodeVisitId: packet.nodeVisitId, workflowStateVersion: 3,
          requestCommandId: randomUUID(), decisionCohort: 'UNKNOWN', status: 'OWNER_PENDING',
          ownerFollowup: {
            ownerPrincipalId: packet.ownerPrincipalId, round: packet.round, reason: packet.reason,
            state: 'WAITING', deadlineAt: new Date(Date.now() + 60_000).toISOString(), nextCheckAt: null,
          },
        } }
      },
      readDecisionRouting: unexpected, readOwnerInbox: unexpected,
      classify: unexpected, custody: unexpected, resolve: unexpected,
      escalateToHuman: unexpected, reconcile: unexpected,
    },
    nextSuggestion: async () => {
      calls.push('decide')
      return { kind: 'stop' }
    },
    retestGate: { verify: unexpected },
  }
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'owner-http-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const keys = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ keys: [jwk] }))
  })
  keys.listen(0, '127.0.0.1')
  await once(keys, 'listening')
  t.after(() => {
    keys.closeAllConnections()
    keys.close()
  })
  const jwksUrl = `http://127.0.0.1:${keys.address().port}/jwks`
  const calls = { resolve: [], deliver: 0, broker: 0 }
  const router = {
    deliver: async () => { calls.deliver += 1 },
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    getTurnReconciliation: () => ({ state: 'pending' }),
    registrySnapshot: () => [],
  }
  async function start(ownerFollowup, options = {}) {
    const auth = createJwksTokenVerifier({ issuer, audience, jwksUrl })
    const values = new Map([
      ['agentRouter', router],
      ['agentDefinition', { listAgents: () => [] }],
      ['schedulerTokenVerifier', auth],
      ['workflowExecutionTokenVerifier', options.noVerifier ? null : auth],
      ['agentPrincipalResolutionAccess', { handlers: { agent_resolve_principal: {
        async resolve({ principalId }, { callerAgentId }) {
          calls.resolve.push({ principalId, callerAgentId })
          return { ok: true, result: { principalId, agentId: 'agt_owner' } }
        },
      } } }],
      ['brokerGateway', options.broker ?? { execute: async () => { calls.broker += 1 } }],
    ])
    const cleanups = []
    const ctx = {
      get: name => values.get(name),
      provide: (name, value) => values.set(name, value),
      effect: callback => cleanups.push(callback()),
    }
    const api = apply(ctx, { port: 0 })
    const mounted = mountWorkflowCapabilityRuntime({
      ctx,
      layout: { workflowExecutionDir: root, developmentExecutionDir: join(root, 'dev') },
      router,
      log: { log() {}, error() {}, warn() {} },
      opts: { ownerFollowupInstallation: options.installation, workflowExecution: {
        pollerAgentId: 'agt_resolver', ownerFollowup,
        dedicatedPollerEnabled: false, ...options.config,
      } },
    })
    const consumer = mounted.ownerFollowup?.accept
    if (!options.deferStart) await consumer?.start?.()
    async function close() {
      if (!cleanups.length) return
      for (const dispose of cleanups.splice(0)) await dispose?.()
      await mounted.stop()
    }
    t.after(close)
    for (let i = 0; i < 100 && !api.address().port; i++) await delay(10)
    assert.ok(api.address().port)
    async function post({ body = packet, jwt = token(), path = OWNER_ASSISTANCE_FOLLOWUP_PATH } = {}) {
      const res = await fetch(`http://127.0.0.1:${api.address().port}${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + jwt, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      })
      return { status: res.status, body: await res.json() }
    }
    return { post, close, acceptance: consumer, mounted }
  }
  return { start, root, calls }
}

test('paired JWT, private durable acceptance, concurrent original-key replay and remount', async t => {
  const { start, root, calls } = await fixture(t)
  const owner = binding()
  const runner = host()
  const config = { ...service, restrictedOwnerChannel: true, ownerChannels: [owner], consumers: [runner] }
  const first = await start(config)
  for (const [claims, status] of [
    [{ iss: 'another' }, 401], [{ aud: 'another' }, 401],
    [{ iat: 1, nbf: 1, exp: 61 }, 401],
    [{ client_id: 'other' }, 403], [{ sub: randomUUID() }, 403],
    [{ principal_type: 'agent', agent_id: 'agt_other' }, 403],
    [{ scope: 'workflow.read' }, 403],
  ]) {
    assert.equal((await first.post({ jwt: token(claims) })).status, status)
  }
  assert.equal((await first.post({ path: OWNER_ASSISTANCE_WAKE_PATH })).status, 400)
  assert.equal((await first.post({ body: { ...packet, agentId: owner.agentId } })).status, 400)
  assert.equal((await first.post({ body: { ...packet, reason: 'a'.repeat(64_001) } })).status, 400)
  assert.deepEqual(calls, { resolve: [], deliver: 0, broker: 0 })
  assert.equal((await first.acceptance.scanRecovery()).acceptedUnwritten.length, 0)

  const jwt = token()
  const ack = { status: 200, body: { ok: true, requestId } }
  const results = await Promise.all([first.post({ jwt }), first.post({ jwt })])
  assert.deepEqual(results, [ack, ack])
  assert.equal((await first.post({ body: { ...packet, reason: 'OWNER_CHANGED' } })).status, 409)
  assert.deepEqual(calls.resolve[0], { principalId: packet.ownerPrincipalId, callerAgentId: 'agt_resolver' })
  const dir = join(root, 'owner-followup')
  const files = readdirSync(dir).filter(name => name.startsWith('record-'))
  assert.equal(files.length, 1)
  const file = join(dir, files[0])
  assert.equal(statSync(dir).mode & 0o077, 0)
  assert.equal(statSync(file).mode & 0o077, 0)
  const stored = readFileSync(file, 'utf8')
  assert.equal(stored.includes(jwt), false)
  assert.equal(JSON.parse(stored).requestId, requestId)
  await first.close()
  assert.deepEqual(runner.calls, ['detail', 'decide'])

  const restarted = await start(config)
  const pending = await restarted.acceptance.scanRecovery()
  assert.equal(pending.acceptedUnwritten.length, 1)
  assert.deepEqual(pending.acceptedUnwritten[0].packet, packet)
  assert.equal(pending.acceptedUnwritten[0].target.agentId, owner.agentId)
  assert.deepEqual(await restarted.post(), ack)
  owner.enabled = false
  assert.equal((await restarted.post()).status, 403)
  const retained = (await restarted.acceptance.store.readRecord(requestId)).record
  assert.equal(retained.state, 'ACCEPTED')
  assert.equal(retained.failures.at(-1).step, 'AUTHORITY_CHECK')
  assert.equal(retained.failures.at(-1).code, 'owner_channel_disabled')
  assert.equal(calls.deliver, 0)
  assert.equal(calls.broker, 0)
})

test('a flag or a service identity never creates a delegated Owner channel', async t => {
  const { start, calls } = await fixture(t)
  const config = { ...service, restrictedOwnerChannel: true }
  const registered = { ...config, ownerChannels: [binding()], consumers: [host()] }
  for (const [input, options] of [
    [undefined], [config], [{ ...registered, enabled: false }],
    [{ ...registered, consumers: undefined }],
    [{ ...registered, restrictedOwnerChannel: false }],
    [{ ...registered, enabled: 'false' }],
    [registered, { noVerifier: true }],
    [registered, { config: { dedicatedPollerEnabled: true, systemPollerAgentId: '' } }],
  ]) {
    const runtime = await start(input, options)
    assert.equal((await runtime.post()).status, 503)
    await runtime.close()
  }
  process.env.WORKFLOW_SERVICE_PRINCIPAL_ID = service.servicePrincipalId
  process.env.WORKFLOW_SERVICE_CLIENT_ID = service.serviceClientId
  process.env.WORKFLOW_OWNER_FOLLOWUP_ENABLED = 'true'
  assert.equal((await (await start(undefined)).post()).status, 503)
  const mismatch = await start({ ...registered, serviceClientId: 'foreign' })
  assert.equal((await mismatch.post()).status, 503)
  await mismatch.close()
  process.env.WORKFLOW_OWNER_FOLLOWUP_ENABLED = 'false'
  assert.equal((await (await start(registered)).post()).status, 503)
  assert.deepEqual(calls, { resolve: [], deliver: 0, broker: 0 })

  process.env.WORKFLOW_OWNER_FOLLOWUP_ENABLED = 'true'
  for (const override of [
    { agentId: 'agt_someone_else' }, { enabled: false },
    { capabilities: ['workflow.read'] }, { ownerPrincipalId: randomUUID() },
  ]) {
    const runtime = await start({ ownerChannels: [{ ...binding(), ...override }], consumers: [host()] })
    assert.equal((await runtime.post()).status, 403)
    await runtime.close()
  }
  assert.equal((await (await start({ ownerChannels: [binding()], consumers: [host()] })).post()).status, 200)
  assert.equal(calls.deliver, 0)
})

test('disabling the follow-up channel preserves a host-installed service identity on other pushes', async t => {
  const { start, calls } = await fixture(t)
  process.env.WORKFLOW_OWNER_FOLLOWUP_ENABLED = 'false'
  const runtime = await start({ ...service, restrictedOwnerChannel: true, ownerChannels: [binding()] })
  const other = token({ sub: randomUUID() })
  assert.equal((await runtime.post()).status, 503)
  for (const path of [OWNER_ASSISTANCE_WAKE_PATH, '/workflow-execution/kicks']) {
    assert.equal((await runtime.post({ path, jwt: other })).status, 403)
    assert.equal((await runtime.post({ path })).status, 400)
  }
  assert.deepEqual(calls, { resolve: [], deliver: 0, broker: 0 })
})

test('no ACK without started, bound and ready consumer, including missing action dependencies', async t => {
  const { start } = await fixture(t)
  const config = { ...service, restrictedOwnerChannel: true, ownerChannels: [binding()] }
  for (const options of [
    { deferStart: true }, { owner: { ready: () => false } }, { owner: { ready: null } },
    { owner: { nextSuggestion: null } }, { owner: { retestGate: null } },
    { owner: { agentId: 'agt_other' } }, { owner: { ownerPrincipalId: randomUUID() } },
    { owner: { io: { ...host().io, resolve: null } } },
    { owner: { io: { ...host().io, reconcile: null } } },
  ]) {
    const consumer = { ...host(), ...options.owner }
    const runtime = await start({ ...config, consumers: [consumer] }, options)
    assert.equal((await runtime.post()).status, 503)
    assert.equal((await runtime.acceptance.scanRecovery()).acceptedUnwritten.length, 0)
    await runtime.close()
  }
})

test('the production start hook owns recovery before any new HTTP delivery', async t => {
  const { start, calls } = await fixture(t)
  const runner = host()
  const config = { ...service, restrictedOwnerChannel: true, ownerChannels: [binding()], consumers: [runner] }
  const interrupted = await start(config, { deferStart: true })
  // Persistence completed just before a crash prevented dispatch.
  const stored = await interrupted.acceptance.store.accept({
    packet, requestId, requestDigest: ownerFollowupRequestDigest(packet),
    target: { ownerPrincipalId: packet.ownerPrincipalId, agentId: runner.agentId, principalType: 'agent' },
    service: { principalId: service.servicePrincipalId, principalType: 'service', clientId: service.serviceClientId },
  })
  assert.equal(stored.accepted, true)
  await interrupted.close()
  const restarted = await start(config, { deferStart: true })
  assert.deepEqual(runner.calls, [])
  restarted.mounted.start()
  await restarted.acceptance.drain()
  assert.deepEqual(runner.calls, ['detail', 'decide'])
  assert.equal((await restarted.post()).status, 200)
  await restarted.acceptance.drain()
  assert.deepEqual(runner.calls, ['detail', 'decide'])
  assert.equal(calls.deliver, 0)
  await restarted.close()
  assert.equal((await restarted.acceptance.accept({})).status, 503)
})

test('installer-owned channel requires opt-in, resolves the exact principal and reads only as the Owner', async t => {
  const { start, calls } = await fixture(t)
  const target = { ...binding(), bindingId: 'bound-owner' }
  const runner = host()
  const channel = {
    binding: target, ready: runner.ready, nextSuggestion: runner.nextSuggestion,
    verifier: { verifierId: 'checker', source: 'independent-check', authorizedRole: 'verifier' },
    obtainReceipt: () => undefined, trustedOriginalExecution: () => undefined,
    reconcile: () => undefined,
  }
  const installation = { service, channels: [channel] }
  const seen = []
  const broker = { execute(call, actor) { seen.push({ call, actor }); return runner.io.readDetail() } }
  const disabled = await start(undefined, { installation, broker })
  assert.equal((await disabled.post()).status, 503)
  await disabled.close()
  process.env.WORKFLOW_OWNER_FOLLOWUP_ENABLED = 'true'
  const enabled = await start(undefined, { installation, broker })
  assert.equal((await enabled.post()).status, 200)
  await enabled.acceptance.drain()
  assert.deepEqual(seen, [{
    call: { capabilityId: 'workflow_assistance_read', operation: 'detail', args: { assistanceCaseId: packet.assistanceCaseId } },
    actor: { agentId: target.agentId },
  }])
  assert.equal(calls.deliver, 0)
  target.enabled = false
  assert.equal((await enabled.post()).status, 403)
  assert.equal(seen.length, 1)
})
