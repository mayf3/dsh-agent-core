import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installAssignmentProfile, installAssignmentSelector } from '../../src/workflow/assignment-profile.js'
import { assignmentRelay } from '../../src/workflow/assignment-relay.js'
import { attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
import { DEFAULT_MANIFESTS } from '../../../broker/src/index.js'
import { assertValidManifest } from '../../../broker/src/mapping.js'
import { registerCapability } from '../../../broker/src/registry.js'
import { createBrokerGateway } from '../../../broker/src/gateway.js'
import { transferAssignment, acquireAssignment, selectAssignment, attachAssignment,
  observeAssignment, assertAssignmentPrompt } from '../../../agent-router/src/assignment-profile.js'
import { BROKER_RPC_METHOD, createParentRpcHandler } from '../../../agent-router/src/parent-rpc-relay.js'

const name = 'workflow_registered_original'
const capability = DEFAULT_MANIFESTS.find(m => m.id === name)
const hash = text => createHash('sha256').update(text).digest('hex')
const text = 'a'.repeat(32766) + '🌐' + '原件\r\n' + 'z'.repeat(60)
const selectors = Object.entries({ workflow_instance_detail: 'read', workflow_submission_history: 'list',
  workflow_assistance_read: 'detail', workflow_assistance_request: 'open', workflow_execute: 'transition',
  workflow_current_task_input: 'read', [name]: 'read' })
  .map(([toolName, operation]) => ({ toolName, argumentEquals: { operation } }))

function setup(content = text) {
  const agentId = `agt_${randomUUID()}`
  const intent = { ownerPrincipalId: randomUUID(), workflowInstanceId: randomUUID(),
    dispatchIntentId: randomUUID(), nodeVisitId: randomUUID() }
  const base = { domainId: randomUUID(), definitionId: randomUUID(), versionId: randomUUID(),
    nodeId: randomUUID(), ownerPrincipalId: intent.ownerPrincipalId, installationId: 'installation',
    profileId: 'profile', verificationId: 'verifier', definitionDigest: hash('definition'),
    bundleDigest: hash('bundle'), profileVersion: 1, grantEpoch: 1, startsAt: Date.now() - 5000,
    expiresAt: Date.now() + 60000, cli: '/opt/test/bin/main.js', agentId, transitions: [randomUUID()],
    policy: { version: 1, mode: 'native-allowlist', agentId, allowedCalls: selectors } }
  const target = { targetRef: randomUUID(), targetVersion: 2, targetDigest: hash(content) }
  const row = { target, visitCreatedAt: base.startsAt, stamp: null, dispatched: false }
  const state = { allowed: true, clock: true, runtime: true, calls: 0, grants: 0, logs: [], evidence: [],
    credentials: true, turnAllowed: true, provider: result => ({ ...result, text: content }) }
  const authority = {
    verifyInstallation: () => state.allowed,
    timeValid: () => state.clock,
    verifyRuntime: () => state.runtime,
    unrelated: () => false,
    readTarget: (_, assignment) => ({ ...row, assignment }),
    enroll: (_, c, fresh) => { if (fresh) row.stamp = c.stamp; return row.stamp === c.stamp },
    verify: (p, c) => p.targetRef === target.targetRef && c.stamp === row.stamp,
    event: (_, c, event) => { state.evidence.push(event); return true },
    authorize: (_, c, a) => a.capabilityId === name && a.operation === 'read',
    authorizeOriginal: (p, c) => state.allowed && c.agentId === agentId && p.targetDigest === hash(content),
    async readOriginal(bound, c) {
      state.calls++
      state.received = { bound, c }
      return state.provider(bound)
    },
  }
  return { base, authority, state, row, target, arg: { agentId, intent, generation: 1, stateVersion: 3 } }
}

async function connect(t, f = setup(), generation = 1) {
  const { base, authority, state, row, target, arg } = f
  const { agentId, intent } = arg
  const profile = installAssignmentSelector(base, authority)
  const stamp = await profile.select(arg)
  assert.match(stamp, /^[0-9a-f]{64}$/)
  row.dispatched = true
  if (generation > 1) {
    Object.assign(arg, { generation, prior: stamp })
    assert.equal(await profile.select(arg), stamp)
  }
  const attemptId = attemptIdFor(intent.nodeVisitId, generation)
  const messageOrigin = { kind: 'workflow_execution', workflowInstanceId: intent.workflowInstanceId,
    nodeVisitId: intent.nodeVisitId, attemptId }
  const opts = { messageOrigin, callerCorrelation: { requestId: attemptId } }
  const control = { messageOrigin }
  profile.bind(control, { agentId, requestId: attemptId }, { ...arg, stamp })
  transferAssignment(control, opts, agentId)
  const { processConfig } = selectAssignment(acquireAssignment(opts, {}), agentId, {})
  const execution = { handle: 'turn', sessionId: 'main', workflowProvenance: messageOrigin }
  const proc = { agentId, state: 'READY', processGeneration: 2, executions: new Map([['turn', execution]]),
    nativeToolPolicy: processConfig.nativeToolPolicy, initializeEvidence: processConfig }
  attachAssignment(proc, processConfig)
  observeAssignment(proc, Object.assign(new EventEmitter(), { pid: 1 }))
  assertAssignmentPrompt(proc, opts, execution)
  const dir = mkdtempSync(join(tmpdir(), 'read-projection-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const credentialsFile = join(dir, 'fixture')
  const changeCredential = () => writeFileSync(credentialsFile,
    JSON.stringify({ version: 1, credentials: { [agentId]: { clientId: randomUUID(), clientSecret: randomUUID() } } }),
    { mode: 0o600 })
  changeCredential()
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = new URLSearchParams(init.body)
    assert.equal(url, 'https://auth.invalid/oauth/token')
    assert.equal(body.get('resource'), 'svc-workflow')
    assert.equal(body.get('scope'), 'workflow.read')
    state.grants++
    return state.credentials ? Response.json({ access_token: randomUUID(), expires_in: 60 }) : new Response('', { status: 403 })
  })
  const gateway = createBrokerGateway({ manifests: [capability], targets: [], credentialsFile,
    authServiceOrigin: 'https://auth.invalid', log: value => state.logs.push(value),
    workflowReadGuard: async input => input.action === 'fresh-read' && input.instanceId === intent.workflowInstanceId &&
      state.turnAllowed ? null : { ok: false },
    localHandlers: { [name]: { read() { throw Error('must not fall back') } } } })
  const rpc = createParentRpcHandler({ agentId, getProc: () => proc,
    getBrokerGateway: () => gateway, log: { log() {} } })
  const args = { originalId: target.targetRef }
  const call = (a = args, turnExecutionId = 'turn') => rpc(BROKER_RPC_METHOD,
    { capabilityId: name, operation: 'read', args: a }, { turnExecutionId })
  return { ...f, proc, execution, gateway, call, args, changeCredential }
}

test('native registry exposes exactly one read operation with the original grant', () => {
  const manifest = assertValidManifest(capability)
  assert.equal(DEFAULT_MANIFESTS.filter(m => m.id === name || m.toolName === name).length, 1)
  assert.deepEqual(manifest.operations.map(op => op.name), ['read'])
  assert.deepEqual(manifest.requiredScopes, ['workflow.read'])
  let tool
  registerCapability({ manifest, handlers: {} }, { register(t) { tool = t } }, value => value)
  assert.deepEqual(tool.nativePolicyDiscriminators, ['operation'])
})

test('bound parent reads exact byte pages and rechecks authority every time, including a later generation', async t => {
  const { call, args, target, state } = await connect(t, setup(), 4)
  const first = await call()
  assert.equal(first.ok, true, JSON.stringify({ error: first.error, calls: state.calls, grants: state.grants, logs: state.logs }))
  assert.equal(first.result.nextOffset, 32766)
  assert.equal(first.result.offset, 0)
  const last = await call({ ...args, offset: first.result.nextOffset })
  assert.equal(last.result.nextOffset, null)
  assert.equal(last.result.totalBytes, Buffer.byteLength(text))
  assert.equal(first.result.text + last.result.text, text)
  assert.equal(last.result.sha256, hash(text))
  assert.equal(state.grants, 4)
  assert.equal(state.calls, 2)
  assert.equal(state.received.c.generation, 4)
  assert.deepEqual(state.received.bound, { originalId: args.originalId, version: 2, sha256: target.targetDigest })
  assert.ok(Object.isFrozen(state.received.bound))
  assert.equal(state.evidence.filter(e => e.kind === 'reply' && e.result === 'observed').length, 2)
  assert.doesNotMatch(JSON.stringify([state.logs, state.evidence]), /原件|clientSecret|access_token|aaaaaaa/)
})

test('old selectors, partial installs and changed reader methods cannot grant the new read', async () => {
  for (const method of ['authorizeOriginal', 'readOriginal']) {
    const { base, authority, target, arg } = setup()
    delete authority[method]
    assert.throws(() => installAssignmentSelector(base, authority))
    assert.throws(() => installAssignmentProfile({ ...base, ...target }, authority))
    for (const count of [5, 6]) {
      const legacy = { ...base, policy: { ...base.policy, allowedCalls: selectors.slice(0, count) } }
      assert.ok(await installAssignmentProfile({ ...legacy, ...target }, authority).select(arg))
      const relay = assignmentRelay({ ...legacy, ...target }, arg, authority, () => true, () => true)
      assert.equal((await relay('h', { capabilityId: name, operation: 'read',
        args: { originalId: target.targetRef } }, assert.fail)).ok, false)
    }
  }
  for (const method of ['authorizeOriginal', 'readOriginal', 'verify', 'authorize', 'verifyRuntime']) {
    const { base, authority, target, arg } = setup()
    const fixed = installAssignmentProfile({ ...base, ...target }, authority)
    const selected = installAssignmentSelector(base, authority)
    authority[method] = () => assert.fail('replaced method')
    assert.equal(await fixed.select(arg), undefined)
    assert.equal(await selected.select(arg), undefined)
  }
})

test('unbound callers, wrong turns, caller coordinates and bad grants cannot reach a provider', async t => {
  const { base, gateway, args, call, state } = await connect(t)
  const input = { capabilityId: name, operation: 'read', args }
  assert.equal((await gateway.execute(input, { agentId: base.agentId, sourceTurnExecutionId: 'turn' })).ok, false)
  assert.equal((await call(args, 'other')).ok, false)
  for (const a of [{}, { originalId: randomUUID() }, { originalId: '../other' }, { originalId: 'file:///x' },
    { ...args, command: 'noop' }, { ...args, path: 'any' }, { ...args, agentId: base.agentId },
    { ...args, version: 2 }, { ...args, sha256: hash(text) }, { ...args, offset: -1 },
    { ...args, offset: 1.5 }, { ...args, offset: null }, { ...args, offset: 4194304 }]) {
    assert.equal((await call(a)).ok, false)
  }
  assert.equal(state.grants, 0)
  state.turnAllowed = false
  assert.equal((await call()).ok, false)
  assert.equal(state.grants, 0)
  state.turnAllowed = true
  state.credentials = false
  assert.equal((await call()).ok, false)
  assert.equal(state.grants, 1)
  assert.equal(state.calls, 0)
})

test('wrong object, incomplete or malformed bytes and provider errors are bounded denials', async t => {
  const { call, args, state } = await connect(t)
  for (const override of [{ version: 1 }, { sha256: hash('other') }, { originalId: randomUUID() },
    { text: text.slice(0, -1) }, { text: '' }, { text: '\uD800' }, { extra: true }]) {
    state.provider = original => ({ ...original, text, ...override })
    assert.equal((await call()).ok, false)
  }
  state.provider = original => ({ ...original, text })
  for (const offset of [32767, 32768, 32769, Buffer.byteLength(text)]) {
    assert.equal((await call({ ...args, offset })).ok, false)
  }
  const before = state.calls
  state.provider = () => { throw Error('hidden-provider-message') }
  const denied = await call()
  assert.equal(denied.ok, false)
  assert.equal(state.calls, before + 1)
  assert.doesNotMatch(JSON.stringify([denied, state.logs, state.evidence]), /hidden-provider-message|原件|aaaaaaa/)
})

test('malformed UTF-16 and oversized originals fail even with a matching computed digest', async t => {
  for (const content of ['\ud800', 'ü'.repeat(2 * 1024 * 1024 + 1)]) {
    const { call, state } = await connect(t, setup(content))
    assert.equal((await call()).ok, false)
    assert.equal(state.calls, 1)
  }
})

test('a late reply never crosses a changed turn, registration, provider, runtime or entitlement', async t => {
  for (const change of [
    f => { f.execution.settled = true },
    f => { f.proc.executions.clear() },
    f => { f.proc.processGeneration++ },
    f => { f.execution.workflowProvenance = { ...f.execution.workflowProvenance, attemptId: randomUUID() } },
    f => { f.execution.sessionId = 'next' },
    f => { f.row.target.targetVersion++ },
    f => { f.row.stamp = null },
    f => { f.state.clock = false },
    f => { f.state.runtime = false },
    f => { f.state.allowed = false },
    f => { f.state.credentials = false },
    f => { f.state.turnAllowed = false },
    f => { f.authority.readOriginal = () => assert.fail() },
    f => { f.authority.authorizeOriginal = () => true },
    f => { f.changeCredential() },
  ]) {
    const f = await connect(t)
    f.state.provider = async original => {
      await Promise.resolve()
      change(f)
      return { ...original, text }
    }
    const reply = await f.call()
    assert.equal(reply.ok, false)
    assert.equal(f.state.calls, 1)
    assert.doesNotMatch(JSON.stringify(reply), /原件|aaaaaaa/)
    assert.equal(f.state.evidence.find(e => e.kind === 'reply').result, 'unknown')
  }
})

test('refuse a second invocation or a substituted reply and retire the reader with the call', async () => {
  const { base, target, arg, authority, state } = setup()
  const input = { capabilityId: name, operation: 'read', args: { originalId: target.targetRef } }
  const relay = assignmentRelay({ ...base, ...target }, arg, authority, () => true, () => true)
  const current = () => true
  let held
  const result = await relay('turn', input, async permit => {
    assert.equal(permit(undefined, current), true)
    held = () => permit.readOriginal(arg.agentId, input.args, current)
    const [page, second] = await Promise.all([held(), held()])
    assert.equal(second, undefined)
    assert.ok(page.text)
    return { ok: true, result: { ...page, text: 'substitute' } }
  })
  assert.equal(result.ok, false)
  assert.equal(await held(), undefined)
  assert.equal(state.calls, 1)
})

test('an independent denial or a missing receipt cannot release the original', async t => {
  const f = setup()
  let allowOriginal = false, allowRecord = true
  f.authority.authorizeOriginal = () => allowOriginal
  f.authority.event = (_, c, e) => e.kind !== 'reply' || allowRecord
  const { call, state } = await connect(t, f)
  assert.equal((await call()).ok, false)
  assert.equal(state.calls, 0)
  allowOriginal = true
  allowRecord = false
  assert.equal((await call()).ok, false)
  assert.equal(state.calls, 1)
})

test('withdrawal or turn settlement inside the reply recorder still suppresses bytes', async t => {
  for (const change of ['object', 'turn', 'registration', 'runtime']) {
    const f = setup()
    let entitled = true, replies = 0, run
    f.authority.authorizeOriginal = () => entitled
    f.authority.event = (_, c, e) => {
      if (e.kind === 'reply') {
        replies++
        if (change === 'object') entitled = false
        if (change === 'turn') run.execution.settled = true
        if (change === 'registration') f.row.stamp = null
        if (change === 'runtime') f.state.runtime = false
      }
      return true
    }
    run = await connect(t, f)
    const result = await run.call()
    assert.deepEqual(result, { ok: false, error: { code: 'access_denied' } }, change)
    assert.equal(replies, 1)
    assert.equal(f.state.calls, 1)
  }
})
