import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { inquiryWindow } from '../../../agent-router/src/reconciliation/inquiry.js'
import { resolveTrustedNativeToolPolicy } from '../../../agent-provisioning/src/trusted-native-tool-policy.js'
import { CHATGPT_SUBSCRIPTION_V1, canonicalOpenAICodexCredentialFileFor } from '../../../agent-provisioning/src/shared-codex.js'
import { inquiryExecutor } from '../../src/agent-session/owner-inquiry/runtime.js'
import { runRestricted } from '../../src/agent-session/owner-inquiry/generation.js'

const agentId = 'agt_synthetic'
const policy = resolveTrustedNativeToolPolicy({ version: 1, agentId, mode: 'native-allowlist', allowedCalls: [] }, agentId)
const log = { error() {} }
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'inquiry-window-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'marker')
  const gate = inquiryWindow(path, true, log)
  const ordinary = []
  const state = { calls: 0, claims: 0, checks: 0, principalId: 'fixture-principal' }
  const registry = {
    lifecycleSlots: new Map(), ensureRunning: async id => ordinary.push(id),
    ensureRunningForRoute: async id => ({ status: 'ready', id }), dispose: async () => {},
  }
  const store = { assertBusinessAdmissionReady() {}, activeFenceForAgent: () => state.fence,
    unresolvedRecoveryRecords: () => state.pending ?? [] }
  gate.install(registry, store, { getAgent: id => ({ id, disabled: state.disabled ?? false }) })
  const ctx = { get(key) {
    assert.equal(key, 'agentPrincipalReverseResolutionAccess')
    return { handlers: { agent_resolve_principal_by_agent: { resolve: async (input, scope) => {
      assert.deepEqual(input, { agentId })
      assert.deepEqual(scope, { callerAgentId: agentId })
      return { ok: true, result: { agentId, principalId: state.principalId } }
    } } } }
  } }
  const subscription = { ...CHATGPT_SUBSCRIPTION_V1, credentialFile: canonicalOpenAICodexCredentialFileFor(root) }
  const options = { gate, ctx,
    workspaceBootstrap: { resolveWorkspace: () => root, resolveDshHome: () => join(root, 'homes', agentId) },
    resolveProcessConfig: () => ({ provider: 'openai-codex', model: 'gpt-5.6-luna', subscription }) }
  const request = { agentId, principalId: state.principalId, message: 'facts', expiresAt: Date.now() + 30000,
    policyDigest: policy.policyDigest, requestId: 'owner-query-' + 'a'.repeat(32),
    claim() { state.claims++; return true }, assertAuthorized() { state.checks++; return !state.revoked } }
  const executor = inquiryExecutor(options, async (context, beforePrompt) => {
    assert.deepEqual(context.policy, policy)
    assert.match(context.sessionId, /^owner-inquiry-[a-f0-9]{32}$/)
    assert.equal(state.claims, 1)
    state.enter?.()
    await state.wait
    if (state.orphan) throw Object.assign(new Error('unknown child'), { exitUnverified: true })
    await beforePrompt()
    state.calls++
    return { sessionId: context.sessionId, completed: true }
  }, () => true)
  return { state, registry, path, executor, request, ordinary, gate, subscription }
}

test('exclusive generation leaves ordinary routing and wait order intact', async t => {
  const { state, registry, executor, request, ordinary, path, gate } = setup(t)
  const handoff = Promise.withResolvers(), exit = Promise.withResolvers()
  state.enter = handoff.resolve
  state.wait = exit.promise
  assert.equal(await executor.ready(request), true)
  const run = executor.execute(request)
  await handoff.promise
  assert.equal(existsSync(path), true)
  assert.equal(await executor.ready(request), false)
  await assert.rejects(executor.execute(request))
  assert.equal((await registry.ensureRunningForRoute(agentId)).status, 'busy_mismatch')
  const order = []
  const pending = [1, 2].map(n => registry.ensureRunning(agentId).then(() => order.push(n)))
  await registry.ensureRunning('agt_unrelated')
  await gate.wait(agentId, 5)
  assert.deepEqual(ordinary, ['agt_unrelated'])
  exit.resolve()
  assert.ok((await run).restored)
  await Promise.all(pending)
  assert.deepEqual(order, [1, 2])
  assert.equal(state.claims, 1)
  assert.equal(state.calls, 1)
  assert.equal(state.checks, 1)
  assert.equal(existsSync(path), false)
})

test('busy, recovering, unknown, disabled, wrong role or policy cannot consume', async t => {
  const { registry, state, executor, request, subscription } = setup(t)
  for (const mock of [{ disabled: true }, { fence: {} }, { pending: [{ agentId }] }, { principalId: 'other' }]) {
    const prev = { ...state }
    Object.assign(state, mock)
    assert.equal(await executor.ready(request), false)
    await assert.rejects(executor.execute(request))
    for (const key of Object.keys(mock)) state[key] = prev[key]
  }
  registry.lifecycleSlots.set(agentId, { state: 'READY' })
  await assert.rejects(executor.execute(request))
  registry.lifecycleSlots.clear()
  await assert.rejects(executor.execute({ ...request, policyDigest: '0'.repeat(64) }))
  subscription.credentialFile = 'foreign'
  await assert.rejects(executor.execute(request))
  assert.equal(state.claims, 0)
})

test('pending channel resolution prevents admission', async t => {
  const { gate, executor, request } = setup(t)
  const done = Promise.withResolvers()
  const ingress = { deliver: () => done.promise }
  gate.track({}, ingress)
  const delivery = ingress.deliver()
  await assert.rejects(executor.execute(request))
  done.resolve()
  await delivery
  assert.equal(await executor.ready(request), true)
})

test('proof rechecked before inference', async t => {
  const { executor, state, request, path } = setup(t)
  state.revoked = true
  await assert.rejects(executor.execute(request))
  assert.equal(state.claims, 1)
  assert.equal(state.calls, 0)
  assert.equal(existsSync(path), false)
})

test('lost exit proof survives restart and disabling new work', async t => {
  const { state, executor, request, path } = setup(t)
  state.orphan = true
  await assert.rejects(executor.execute(request))
  assert.ok(existsSync(path))
  const recovered = inquiryWindow(path, false, log)
  const registry = { ensureRunning: () => assert.fail(), ensureRunningForRoute: () => assert.fail() }
  recovered.install(registry)
  await assert.rejects(registry.ensureRunning(agentId))
  await assert.rejects(registry.ensureRunningForRoute(agentId))
  writeFileSync(path, 'bad')
  assert.throws(() => inquiryWindow(path, true, log))
})

test('stdio discloses the packet only after exact native ACK and recheck', async () => {
  for (const behavior of ['wrong-policy', 'wrong-session', 'blocked', 'ok']) {
    const lines = []
    const context = { policy, sessionId: 'session', message: 'synthetic text', expiresAt: Date.now() + 3000 }
    const launch = () => {
      const child = new EventEmitter()
      child.stdin = new PassThrough()
      child.stdout = new PassThrough()
      child.exitCode = child.signalCode = null
      child.kill = () => queueMicrotask(() => child.emit('close', null, 'SIGKILL'))
      child.stdin.on('data', bytes => {
        lines.push(JSON.parse(bytes))
        const packet = lines.length === 1
          ? { nativeToolPolicy: { version: 1, agentId, policyDigest: behavior === 'wrong-policy' ? 'x' : policy.policyDigest } }
          : { sessionId: behavior === 'wrong-session' ? 'main' : context.sessionId,
            sessionGeneration: 'trajectory_header_v1:' + '0'.repeat(64), turnId: 1, messageId: 'a',
            replyMessageId: 'b', replyBody: 'hello', completed: true, inferences: 1, toolCalls: 0 }
        child.stdout.write(JSON.stringify(packet) + '\n')
        if (lines.length === 2) queueMicrotask(() => child.emit('close', 0, null))
      })
      return child
    }
    const result = runRestricted(context, () => { if (behavior === 'blocked') throw new Error() }, launch)
    if (behavior === 'ok') assert.equal((await result).replyBody, 'hello')
    else await assert.rejects(result)
    assert.equal(lines[0].message, undefined)
    assert.equal(lines.length, ['ok', 'wrong-session'].includes(behavior) ? 2 : 1)
  }
})
