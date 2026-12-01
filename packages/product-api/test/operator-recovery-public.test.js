import assert from 'node:assert/strict'
import test from 'node:test'
import { apply as applyProductApi } from '../src/index.js'
import { publicRecoveryFixture, RECOVERY_AGENT } from '../../agent-router/test/helpers/public-recovery-service.js'

const TOKEN = 'isolated-public-recovery-token'
const PRINCIPAL = 'cto-public-fixture'

async function fixture(t) {
  const fx = await publicRecoveryFixture(t)
  const api = applyProductApi(fx.ctx, {
    enabled: true, host: '127.0.0.1', port: 0, history: { enabled: false },
    managementToken: TOKEN, managementPrincipal: PRINCIPAL,
  })
  for (let n = 0; n < 100 && !api.address()?.port; n += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.ok(api.address()?.port, 'isolated loopback server started')
  const url = `http://127.0.0.1:${api.address().port}/agent-process/exact-generation-recovery`
  return { ...fx,
    request: async (body = { agentId: RECOVERY_AGENT, generation: fx.first.processGeneration }, authenticated = true) => {
      const response = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(authenticated ? { authorization: `Bearer ${TOKEN}` } : {}) },
        body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
      })
      return { status: response.status, body: await response.json() }
    },
  }
}

test('actual authenticated HTTP recovery keeps exact two-field body and configured principal boundary', async t => {
  const fx = await fixture(t)
  fx.unknown()
  const bytes = await fx.bytes()
  const missing = await fx.request(undefined, false)
  assert.equal(missing.status, 401)
  assert.equal(missing.body.error.code, 'MANAGEMENT_UNAUTHORIZED')
  for (const body of [
    { agentId: RECOVERY_AGENT, generation: 1, principal: 'admin-forged-in-body' },
    { agentId: RECOVERY_AGENT, generation: 1, all: true },
    { agentId: 'all', generation: 1 },
    { agentId: RECOVERY_AGENT, generation: 0 },
  ]) {
    const rejected = await fx.request(body)
    assert.equal(rejected.status, 400)
    assert.equal(rejected.body.error.code, 'VALIDATION_ERROR')
  }
  assert.deepEqual(await fx.bytes(), bytes)
  assert.equal(fx.processes.length, 1)
  fx.noBusinessDispatch()
})

test('actual HTTP recovery refuses live REAP without clearing its lifecycle slot', async t => {
  const fx = await fixture(t)
  fx.unknown()
  fx.first.fixtureRegistry.casReap(fx.first, 'controlled-http-test')
  const bytes = await fx.bytes()
  const response = await fx.request()
  t.diagnostic(JSON.stringify({ status: response.status, code: response.body.error?.code ?? null,
    slot: fx.router.lifecycleSlotSnapshot(RECOVERY_AGENT).state, fakeChildren: fx.processes.length }))
  assert.equal(response.status, 409)
  assert.equal(response.body.error.code, 'EXACT_GENERATION_FENCE_MISMATCH')
  assert.equal(fx.router.lifecycleSlotSnapshot(RECOVERY_AGENT).state, 'REAP')
  assert.deepEqual(await fx.bytes(), bytes)
  fx.noBusinessDispatch()
})

test('actual HTTP recovery reports insufficient termination proof as a deterministic refusal', async t => {
  const fx = await fixture(t)
  fx.unknown()
  await fx.exitFirst()
  const bytes = await fx.bytes()
  const response = await fx.request()
  assert.equal(response.status, 409)
  assert.equal(response.body.error.code, 'EXACT_GENERATION_FENCE_MISMATCH')
  assert.match(response.body.error.message, /termination evidence unavailable/)
  assert.deepEqual(await fx.bytes(), bytes)
  assert.equal(fx.processes.length, 1)
  fx.noBusinessDispatch()
})

test('actual HTTP recovery accepts exact proven cleanup, retains audit principal and returns plain data', async t => {
  const fx = await fixture(t)
  const handle = await fx.terminated()
  const response = await fx.request()
  assert.equal(response.status, 200)
  assert.deepEqual(Object.keys(response.body).sort(), ['agentId', 'audit', 'cleared', 'generation'])
  assert.equal(response.body.agentId, RECOVERY_AGENT)
  assert.equal(response.body.generation, fx.first.processGeneration)
  assert.equal(response.body.cleared, true)
  assert.equal(response.body.audit.principal, PRINCIPAL)
  assert.equal(response.body.audit.outcome, 'cleared')
  assert.equal(response.body.audit.previousState, 'EMPTY')
  assert.equal('process' in response.body, false)
  assert.equal(fx.store.getTurnReconciliation(handle).snapshot.fenceState, 'cleared')
  assert.equal(fx.processes.length, 2)
  fx.noBusinessDispatch()
})

test('actual HTTP recovery preserves the other-generation fence and startup refusal', async t => {
  const fx = await fixture(t)
  const old = await fx.terminated()
  const other = fx.unknown(fx.first.processGeneration + 1)
  const response = await fx.request()
  assert.equal(response.status, 409)
  assert.equal(response.body.error.code, 'EXACT_GENERATION_FENCE_MISMATCH')
  assert.equal(fx.store.getTurnReconciliation(old).snapshot.fenceState, 'cleared')
  assert.equal(fx.store.getTurnReconciliation(other).snapshot.fenceState, 'active')
  assert.equal(fx.processes.length, 1)
  fx.noBusinessDispatch()
})
