import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { installAssignmentProfile, installAssignmentSelector, registeredProfile } from '../src/workflow/assignment-profile.js'
import { assignmentRelay } from '../src/workflow/assignment-relay.js'
import { DEFAULT_MANIFESTS } from '../../broker/src/index.js'
import { assertValidManifest, invoke } from '../../broker/src/mapping.js'
import { createHttpHandlers, createHttpTransport } from '../../broker/src/transport.js'
import { createWorkflowRunDelivery } from '../src/workflow/run-delivery.js'
import { resolveTrustedNativeToolPolicy } from '../../agent-provisioning/src/trusted-native-tool-policy.js'
import { attemptIdFor } from '../../workflow-execution/src/attempt-identity.js'
import { withAssignmentProfile, deliverPlanned, recordedProfile } from '../../workflow-execution/src/assignment-profile.js'
import { transferAssignment, acquireAssignment, selectAssignment, attachAssignment,
  assignmentCli, observeAssignment, assertAssignmentPrompt } from '../../agent-router/src/assignment-profile.js'
import { BROKER_RPC_METHOD, SWITCH_RPC_METHOD, createParentRpcHandler } from '../../agent-router/src/parent-rpc-relay.js'

const agentId = `agt_${randomUUID()}`
const selectors = Object.entries({ workflow_instance_detail: 'read', workflow_submission_history: 'list',
  workflow_assistance_read: 'detail', workflow_assistance_request: 'open', workflow_execute: 'transition' })
  .map(([toolName, operation]) => ({ toolName, argumentEquals: { operation } }))

function fixture() {
  const intent = { dispatchIntentId: randomUUID(), ownerPrincipalId: randomUUID(),
    workflowInstanceId: randomUUID(), nodeVisitId: randomUUID() }
  const policy = { version: 1, mode: 'native-allowlist', agentId, allowedCalls: selectors }
  const pin = { domainId: randomUUID(), definitionId: randomUUID(), versionId: randomUUID(),
    ownerPrincipalId: intent.ownerPrincipalId, nodeId: randomUUID(), installationId: 'install_a',
    profileId: 'profile_a', targetRef: randomUUID(), verificationId: 'verifier_a',
    definitionDigest: 'a'.repeat(64), bundleDigest: 'b'.repeat(64), targetDigest: 'c'.repeat(64),
    profileVersion: 2, grantEpoch: 3, targetVersion: 1, startsAt: Date.now() - 100, expiresAt: Date.now() + 60000,
    agentId, cli: '/opt/test/bin/main.js', policy, transitions: [randomUUID()] }
  const observations = []
  let valid = true
  const authority = {
    timeValid: () => valid, verifyRuntime: () => true, verify: (_, c) => c.nodeVisitId === intent.nodeVisitId,
    enroll: (_, c, first) => first, unrelated: () => false, authorize: () => valid,
    event: (_, c, e) => { observations.push(e); return true },
  }
  const profile = installAssignmentProfile(pin, authority)
  const messageOrigin = { kind: 'workflow_execution', workflowInstanceId: intent.workflowInstanceId,
    nodeVisitId: intent.nodeVisitId, attemptId: attemptIdFor(intent.nodeVisitId) }
  const request = { messageOrigin, agentId, requestId: messageOrigin.attemptId, message: 'task' }
  const arg = { intent, generation: 1, agentId, stateVersion: 2 }
  return { pin, arg, profile, authority, request, observations, revoke: () => { valid = false } }
}

test('a single installed digest is required until proven exclusion, including after restart', async () => {
  const { pin, arg, profile, authority, request, revoke } = fixture()
  assert.throws(() => registeredProfile({ ...profile }))
  assert.throws(() => installAssignmentProfile({ ...pin, versionId: '*' }, authority))
  assert.throws(() => installAssignmentProfile({ ...pin, expiresAt: Date.now() + 86_400_001 }, authority))
  const incomplete = { ...pin.policy, allowedCalls: selectors.slice(1) }
  assert.throws(() => installAssignmentProfile({ ...pin, policy: incomplete }, authority))
  const prepare = { collect: async () => ({ preDeliveryWorkflowStateVersion: 2, agentId }), validate: async () => true }
  const bound = withAssignmentProfile(prepare, profile)
  const plan = await bound.collect(arg)
  const stamp = plan.assignmentProfile
  assert.match(stamp, /^[0-9a-f]{64}$/)
  assert.equal(await bound.validate(arg, plan), true)
  const next = { ...arg, existing: { assignmentProfile: stamp }, generation: 2 }
  assert.equal(await withAssignmentProfile(prepare).collect(next), undefined)
  assert.equal(await bound.collect(next), undefined)
  assert.throws(() => recordedProfile(next.existing, {}))
  assert.throws(() => recordedProfile(next.existing, { assignmentProfile: '!' }))
  const replaced = installAssignmentProfile({ ...pin, grantEpoch: 4 }, authority)
  assert.equal(await withAssignmentProfile(prepare, replaced).collect(next), undefined)
  let calls = 0
  const router = { deliver() { calls++; return {} } }
  const send = createWorkflowRunDelivery({ router, config: {} })
  const attempt = { ...arg.intent, preDeliveryWorkflowStateVersion: 2, assignmentProfile: stamp }
  assert.equal((await deliverPlanned(send, request, attempt)).ok, false)
  const installed = createWorkflowRunDelivery({ router, config: { assignmentProfile: profile } })
  assert.equal((await installed(request)).ok, false)
  assert.equal((await deliverPlanned(installed, { ...request, requestId: 'other' }, attempt)).ok, false)
  assert.equal((await deliverPlanned(installed, request, { ...attempt, generation: 2 })).ok, false)
  assert.equal(calls, 0)
  authority.unrelated = () => true
  assert.equal(await bound.collect(next), undefined)
  assert.equal((await bound.collect(arg)).assignmentProfile, undefined)
  revoke()
  assert.equal(await bound.validate(arg, plan), false)
  assert.equal((await installed(request)).ok, true)
  assert.equal(calls, 1)
})

function selectorFixture() {
  const { pin, arg, authority } = fixture()
  const { targetRef, targetVersion, targetDigest, ...base } = pin
  const rows = new Map()
  const target = { targetRef, targetVersion, targetDigest }
  function prepare(intent, original) {
    const row = { target: original, visitCreatedAt: pin.startsAt, stamp: null, dispatched: false }
    rows.set(intent.dispatchIntentId, row)
    return row
  }
  const row = prepare(arg.intent, target)
  const get = c => rows.get(c.dispatchIntentId)
  const bound = (p, c) => get(c)?.stamp === c.stamp && p.targetRef === get(c)?.target.targetRef
  let enabled = true
  const installer = {
    ...authority,
    verifyInstallation: (p, d) => enabled && p.installationId === base.installationId && /^[0-9a-f]{64}$/.test(d),
    readTarget: (_, key) => get(key) && { ...get(key), assignment: { ...key } },
    enroll(p, c, first) {
      const r = get(c)
      if (first && r && !r.dispatched && r.stamp === null && r.target.targetRef === p.targetRef) r.stamp = c.stamp
      return bound(p, c)
    },
    verify: bound,
  }
  return { arg, base, row, installer, prepare, stop() { enabled = false } }
}

test('a single verified installation derives distinct fixed assignment pins, route identities and restart stamps', async () => {
  const { arg, base, row, installer, prepare, stop } = selectorFixture()
  const selector = installAssignmentSelector(base, installer)
  const ledger = withAssignmentProfile({ collect: async () => ({ agentId, preDeliveryWorkflowStateVersion: 2 }),
    validate: async () => true }, selector)
  const plan = await ledger.collect(arg)
  assert.match(plan.assignmentProfile, /^[a-f0-9]{64}$/)
  assert.equal(await ledger.validate(arg, plan), true)
  assert.equal(row.stamp, plan.assignmentProfile)
  const next = { ...arg, intent: { ...arg.intent, workflowInstanceId: randomUUID(),
    nodeVisitId: randomUUID(), dispatchIntentId: randomUUID() } }
  const second = prepare(next.intent, { targetRef: randomUUID(), targetVersion: 2, targetDigest: 'e'.repeat(64) })
  const other = await ledger.collect(next)
  assert.match(other.assignmentProfile, /^[a-f0-9]{64}$/)
  assert.notEqual(other.assignmentProfile, row.stamp)
  const a = await route(selector, arg, row.stamp)
  const b = await route(selector, next, second.stamp)
  assert.notEqual(a.routeIdentity, b.routeIdentity)
  await assert.rejects(route(selector, next, row.stamp))
  assert.equal(selector.current({ ...next, stamp: row.stamp }), false)
  row.dispatched = true
  assert.equal(await selector.select(arg), undefined)
  const recovered = installAssignmentSelector(base, installer)
  const later = { ...arg, generation: 2, prior: row.stamp }
  assert.equal(await recovered.select(later), row.stamp)
  assert.equal(await recovered.select({ ...later, prior: second.stamp }), undefined)
  for (const patch of [{ targetRef: randomUUID() }, { targetVersion: 2 }, { targetDigest: 'd'.repeat(64) }]) {
    const original = row.target
    row.target = { ...original, ...patch }
    assert.equal(await recovered.select(later), undefined)
    assert.equal(recovered.current({ ...arg, stamp: row.stamp }), false)
    assert.throws(() => selectAssignment(a.wanted, agentId, {}))
    assert.equal(recovered.current({ ...next, stamp: second.stamp }), true)
    row.target = original
  }
  stop()
  assert.equal(await recovered.select(later), undefined)
  assert.equal(await ledger.validate(next, other), false)
  assert.throws(() => selectAssignment(b.wanted, agentId, {}))
})

test('no caller-selected resource, retroactive enrollment, unstored or conflicting target can enter the profile', async () => {
  const { base, row, installer, arg } = selectorFixture()
  assert.throws(() => installAssignmentSelector(base, { ...installer, verifyInstallation: undefined }))
  assert.throws(() => installAssignmentSelector(base, { ...installer, readTarget: undefined }))
  assert.throws(() => installAssignmentSelector({ ...base, targetRef: 'forged' }, installer))
  assert.throws(() => installAssignmentSelector({ ...base, expiresAt: Date.now() - 1 }, installer))
  assert.throws(() => installAssignmentSelector(base, { ...installer, verifyInstallation: () => false }))
  const unbound = installAssignmentSelector(base, { ...installer, readTarget: () => undefined })
  assert.equal(await unbound.select({ ...arg, target: row.target }), undefined)
  assert.equal(await installAssignmentSelector(base, installer).select({ ...arg, generation: 2 }), undefined)
  for (const patch of [{ target: { ...row.target, targetRef: '*' } }, { stamp: 'd'.repeat(64) },
    { target: { ...row.target, policy: base.policy } }, { dispatched: true }, { visitCreatedAt: base.startsAt - 1 },
    { assignment: { ...arg.intent, workflowInstanceId: randomUUID() } }, { target: null }]) {
    const bad = installAssignmentSelector(base, { ...installer,
      readTarget: (p, key) => ({ ...installer.readTarget(p, key), ...patch }), enroll: assert.fail })
    assert.equal(await bad.select(arg), undefined)
  }
  const lost = installAssignmentSelector(base, { ...installer, enroll: () => true })
  assert.equal(await lost.select(arg), undefined)
  assert.equal(row.stamp, null)
  const conflict = installAssignmentSelector(base, { ...installer, enroll(_, c) {
    row.stamp = c.stamp
    row.target = { ...row.target, targetVersion: 9 }
    return true
  } })
  assert.equal(await conflict.select(arg), undefined)
})

test('recheck the protected registration after enrollment and before committing the original plan', async () => {
  for (const change of ['sent', 'revoke', 'missing', 'rebind']) {
    const { arg, installer, base, row, stop } = selectorFixture()
    const enroll = installer.enroll
    installer.enroll = async (...input) => {
      if (!enroll(...input)) return false
      await Promise.resolve()
      if (change === 'sent') row.dispatched = true
      if (change === 'revoke') stop()
      if (change === 'missing') row.stamp = null
      if (change === 'rebind') row.target = { ...row.target, targetRef: randomUUID() }
      return true
    }
    const selector = installAssignmentSelector(base, installer)
    assert.equal(await selector.select(arg), undefined, change)
  }
  const { arg, installer, base, row } = selectorFixture()
  const selector = installAssignmentSelector(base, installer)
  const stamp = await selector.select(arg)
  assert.equal(await selector.select(arg), stamp)
  row.dispatched = true
  assert.equal(selector.current({ ...arg, stamp }), false)
  installer.readTarget = () => assert.fail('untrusted replacement')
  assert.equal(await selector.select({ ...arg, generation: 2, prior: stamp }), undefined)
  installer.unrelated = () => true
  assert.equal(await selector.select(arg), undefined)
  assert.equal(selector.excludes(arg.intent, agentId), false)
})

const readId = 'workflow_current_task_input'
const optIn = { toolName: readId, argumentEquals: { operation: 'read' } }

function currentInput() {
  const f = fixture()
  const { pin, arg: { intent, stateVersion } } = f
  pin.policy = { ...pin.policy, allowedCalls: [...selectors, optIn] }
  const args = { workflowInstanceId: intent.workflowInstanceId, expectedNodeVisitId: intent.nodeVisitId,
    expectedWorkflowStateVersion: stateVersion, expectedContextRevisionId: randomUUID() }
  const binding = { workflow_instance_id: intent.workflowInstanceId, node_visit_id: intent.nodeVisitId,
    definition_version_id: pin.versionId, workflow_state_version: stateVersion, context_revision_id: args.expectedContextRevisionId }
  const detail = { kind: 'CURRENT_DETAIL', id: intent.nodeVisitId, sha256: 'a'.repeat(64),
    offset: 0, content_status: 'TRUNCATED', text: 'private sample', next_offset: 14 }
  const result = { view: 'input', binding, detail_body: detail, submissions: [], input_status: 'INCOMPLETE' }
  const body = { ...args, view: 'body', bodyKind: detail.kind, bodyId: detail.id, expectedBodySha256: detail.sha256 }
  return { ...f, args, body, result, detail, binding }
}

async function route(profile, arg, stamp) {
  const { workflowInstanceId, nodeVisitId } = arg.intent
  const attemptId = attemptIdFor(nodeVisitId, arg.generation)
  const messageOrigin = { kind: 'workflow_execution', workflowInstanceId, nodeVisitId, attemptId }
  const opts = { messageOrigin, callerCorrelation: { requestId: attemptId } }
  const control = { messageOrigin }
  profile.bind(control, { agentId, requestId: attemptId }, { ...arg, stamp })
  transferAssignment(control, opts, agentId)
  const wanted = acquireAssignment(opts, {})
  return { ...selectAssignment(wanted, agentId, {}), opts, wanted }
}

test('only explicit read can supplement the original five operations, including at the assignment relay', async () => {
  const { pin, profile, authority, arg, args, observations } = currentInput()
  const call = { capabilityId: readId, operation: 'read', args }
  for (const allowedCalls of [selectors.slice(1).concat(optIn), [...selectors, optIn, optIn],
    ...[undefined, { operation: '*' }, { operation: 'list' }, { operation: 'read', view: 'input' }]
      .map(argumentEquals => [...selectors, { toolName: readId, argumentEquals }])]) {
    assert.throws(() => installAssignmentProfile({ ...pin, policy: { ...pin.policy, allowedCalls } }, authority))
  }
  const old = await route(profile, arg, await profile.select(arg))
  assert.equal(old.processConfig.nativeToolPolicy.allowedCalls.length, 5)
  const next = installAssignmentProfile(pin, authority)
  const installed = await route(next, arg, await next.select(arg))
  assert.throws(() => selectAssignment(installed.wanted, agentId, old.processConfig))
  const invoke = assignmentRelay({ ...pin, policy: old.processConfig.nativeToolPolicy },
    { ...arg.intent, stateVersion: 2 }, authority, () => true, () => true)
  assert.equal((await invoke('h', call, assert.fail)).ok, false)
  assert.deepEqual(observations, [])
})

test('current input uses the original RPC, manifest and GET permit; current reply and full binding required', async () => {
  const f = currentInput()
  const { pin, arg, args, result, authority } = f
  const profile = installAssignmentProfile(pin, authority)
  const { processConfig, opts } = await route(profile, arg, await profile.select(arg))
  const execution = { handle: 'turn', workflowProvenance: opts.messageOrigin, sessionId: 'main' }
  const proc = { agentId, state: 'READY', processGeneration: 1, executions: new Map([['turn', execution]]),
    nativeToolPolicy: processConfig.nativeToolPolicy, initializeEvidence: processConfig }
  attachAssignment(proc, processConfig)
  observeAssignment(proc, Object.assign(new EventEmitter(), { pid: 1 }))
  assertAssignmentPrompt(proc, opts, execution)
  let gets = 0, response = result, settle = false
  const transport = createHttpTransport({
    targets: [{ targetId: 'svc-workflow', allowedOrigin: 'https://svc.invalid', audience: 'test' }],
    authServiceOrigin: 'https://auth.invalid',
    credentialProvider: { getCredential: async () => ({ clientId: 'test', clientSecret: 'synthetic' }) },
    async fetchImpl(url, init) {
      const u = new URL(url)
      if (u.hostname === 'auth.invalid') {
        assert.equal(new URLSearchParams(init.body).get('scope'), 'workflow.read')
        return Response.json({ access_token: 'synthetic', token_type: 'Bearer', expires_in: 300 })
      }
      gets++
      if (settle) execution.settled = true
      assert.equal(init.method, 'GET')
      assert.equal(u.pathname, '/internal/v1/workflow-instances/' + args.workflowInstanceId + '/current-task-input')
      assert.equal(u.searchParams.get('expectedNodeVisitId'), args.expectedNodeVisitId)
      assert.equal(u.searchParams.get('expectedContextRevisionId'), args.expectedContextRevisionId)
      assert.equal(u.searchParams.get('expectedWorkflowStateVersion'), String(arg.stateVersion))
      return Response.json(response)
    },
  })
  const manifest = assertValidManifest(DEFAULT_MANIFESTS.find(m => m.id === readId))
  const rpc = createParentRpcHandler({ agentId, log: { log() {} }, getProc: () => proc,
    getBrokerGateway: () => ({ execute(call, context) {
      const handlers = createHttpHandlers(manifest, transport, { maySend: context.sourceRpc.maySend })
      return invoke(manifest, handlers, { operation: call.operation, args: call.args }, {})
    } }) })
  const call = (args, turnExecutionId = 'turn') => rpc(BROKER_RPC_METHOD,
    { capabilityId: readId, operation: 'read', args }, { turnExecutionId })
  assert.equal((await call(args, 'foreign')).ok, false)
  assert.equal(gets, 0)
  assert.deepEqual(await call(args), { ok: true, result })
  response = { view: 'body', binding: f.binding, body: f.detail }
  assert.deepEqual(await call(f.body), { ok: true, result: response })
  assert.equal(gets, 2)
  assert.equal(JSON.stringify(f.observations).includes(f.detail.text), false)
  authority.authorize = (p, c, a) => a.coordinates.expectedContextRevisionId === args.expectedContextRevisionId
  assert.equal((await call({ ...args, expectedContextRevisionId: randomUUID() })).ok, false)
  assert.equal(gets, 2)
  settle = true
  assert.equal((await call(f.body)).ok, false)
  assert.equal(gets, 3)
  assert.equal(f.observations.at(-1).result, 'unknown')
})

test('restricted reads fail closed on coordinate drift, unconfirmed send, late revocation and mixed views', async () => {
  const { args, body, binding, detail, result, arg, pin, authority, observations, revoke } = currentInput()
  let allowed = true
  const relay = assignmentRelay(pin, { ...arg.intent, stateVersion: 2 }, authority, () => allowed,
    row => { observations.push(row); return true })
  const read = (a, send) => relay('turn', { capabilityId: readId, operation: 'read', args: a }, send)
  for (const a of [{ workflowInstanceId: args.workflowInstanceId }, { ...body, bodyId: randomUUID() },
    { ...body, offset: -1 }, { ...body, expectedBodySha256: 'wrong' }, { ...body, submissionIds: randomUUID() },
    { ...args, bodyKind: 'CURRENT_DETAIL' }, { ...args, submissionIds: 'x' }, { ...args, ownerPrincipalId: randomUUID() }]) {
    assert.equal((await read(a, assert.fail)).ok, false)
  }
  const reply = r => permit => { assert.equal(permit(undefined, () => true), true); return { ok: true, result: r } }
  for (const a of [args, body]) {
    for (const patch of [{ workflowInstanceId: randomUUID() }, { expectedNodeVisitId: randomUUID() },
      { expectedWorkflowStateVersion: 3 }, { expectedContextRevisionId: undefined }]) {
      assert.equal((await read({ ...a, ...patch }, assert.fail)).ok, false)
    }
    const valid = a === body ? { view: 'body', binding, body: detail } : result
    for (const k of Object.keys(binding)) {
      const bad = { ...valid, binding: { ...binding, [k]: randomUUID() } }
      assert.equal((await read(a, reply(bad))).ok, false)
      assert.equal(observations.at(-1).result, 'unknown')
    }
    assert.equal((await read(a, async () => ({ ok: true, result: valid }))).ok, false)
  }
  for (const patch of [{ id: randomUUID() }, { sha256: 'b'.repeat(64) }, { kind: 'SUBMISSION_PAYLOAD' }, { offset: 1 }]) {
    assert.equal((await read(body, reply({ view: 'body', binding, body: { ...detail, ...patch } }))).ok, false)
  }
  const id = randomUUID()
  const s = { workflow_instance_id: args.workflowInstanceId, submission_id: id,
    body: { ...detail, kind: 'SUBMISSION_PAYLOAD', id } }
  assert.equal((await read({ ...args, submissionIds: id }, reply({ ...result, submissions: [s] }))).ok, true)
  assert.equal((await read(body, reply(result))).ok, false)
  assert.equal((await read({ ...body, bodyId: id, bodyKind: s.body.kind },
    reply({ view: 'body', binding, body: s.body }))).ok, true)
  s.workflow_instance_id = randomUUID()
  assert.equal((await read(args, reply({ ...result, submissions: [s] }))).ok, false)
  const stale = { ok: false, error: { code: 'current_task_input_stale', status: 409 } }
  assert.deepEqual(await read(args, () => stale), stale)
  assert.equal((await read(args, permit => { allowed = false; assert.equal(permit(), false); return { ok: true, result } })).ok, false)
  allowed = true
  assert.equal((await read(args, permit => { const r = reply(result)(permit); revoke(); return r })).ok, false)
})

test('on the original RPC path verify source, exact target and live permit through the last send', async () => {
  const { arg, profile, pin, request, observations, revoke } = fixture()
  const stamp = await profile.select(arg)
  let wanted, opts
  const router = { deliver(req, control) {
    opts = { callerCorrelation: { requestId: req.requestId }, messageOrigin: Object.freeze({ ...request.messageOrigin }) }
    transferAssignment(control, opts, req.agentId)
    wanted = acquireAssignment(opts, {})
    return { accepted: true, sessionId: 'main', messageId: 'm' }
  } }
  const send = createWorkflowRunDelivery({ router, config: { assignmentProfile: profile } })
  assert.equal((await send(request, { ...arg, stamp })).ok, true)
  assert.equal(selectAssignment({ ...wanted }, agentId, {}), undefined)
  assert.throws(() => selectAssignment(wanted, 'agt_' + randomUUID(), {}))
  const narrower = resolveTrustedNativeToolPolicy({ ...pin.policy, allowedCalls: selectors.slice(0, 1) }, agentId)
  assert.throws(() => selectAssignment(wanted, agentId, { nativeToolPolicy: narrower }))
  const { processConfig } = selectAssignment(wanted, agentId, {})
  const { nativeToolPolicy } = processConfig
  const handle = 'turn-a'
  const execution = { handle, workflowProvenance: request.messageOrigin, sessionId: 'main' }
  const proc = { agentId, processGeneration: 1, nativeToolPolicy, executions: new Map([[handle, execution]]), state: 'READY' }
  attachAssignment(proc, processConfig)
  assert.equal(assignmentCli(proc, assert.fail), pin.cli)
  assert.throws(() => assertAssignmentPrompt(proc, opts, execution))
  const child = Object.assign(new EventEmitter(), { pid: 1 })
  observeAssignment(proc, child)
  assert.throws(() => assertAssignmentPrompt(proc, opts, execution))
  proc.initializeEvidence = { nativeToolPolicy }
  assert.throws(() => assertAssignmentPrompt(proc, { ...opts }, execution))
  assertAssignmentPrompt(proc, opts, execution)
  assert.throws(() => assertAssignmentPrompt(proc, opts, execution))
  let sends = 0, maySend
  const rpc = createParentRpcHandler({ agentId, log: { log() {} }, getProc: () => proc,
    getBrokerGateway: () => ({ execute(input, context) {
      maySend = context.sourceRpc.maySend
      assert.equal(maySend(), false)
      assert.equal(maySend('ik-test-1'), true)
      assert.equal(maySend('ik-test-1'), true)
      assert.equal(maySend('ik-test-2'), false)
      sends++
      return { ok: true, result: { received: true } }
    } }) })
  const call = { capabilityId: 'workflow_execute', operation: 'transition', args: {
    workflowInstanceId: arg.intent.workflowInstanceId, transitionDefinitionId: pin.transitions[0], expectedWorkflowStateVersion: 2 } }
  const source = { turnExecutionId: handle }
  assert.equal((await rpc(SWITCH_RPC_METHOD, {}, source)).ok, false)
  assert.equal((await rpc(BROKER_RPC_METHOD, call)).error.code, 'authoritative_reference_unavailable')
  for (const drift of [{ workflowInstanceId: randomUUID() }, { transitionDefinitionId: randomUUID() },
    { expectedWorkflowStateVersion: 3 }]) {
    assert.equal((await rpc(BROKER_RPC_METHOD, { ...call, args: { ...call.args, ...drift } }, source)).ok, false)
  }
  assert.equal(sends, 0)
  assert.equal((await rpc(BROKER_RPC_METHOD, call, source)).ok, true)
  assert.equal((await rpc(BROKER_RPC_METHOD, call, source)).ok, false)
  assert.equal(sends, 1)
  revoke()
  assert.equal(maySend(), false)
  assert.throws(() => assignmentCli(proc, assert.fail))
  child.emit('close', 0, null)
  assert.deepEqual(observations.filter(e => e.kind !== 'denied').map(e => e.kind),
    ['spawn', 'begin', 'request', 'dispatch', 'reply', 'close'])
  assert.equal(observations.find(r => r.kind === 'dispatch').commandKey, 'ik-test-1')
  assert.equal(JSON.stringify(observations).includes('received'), false)
})

test('loss after the original write is unknown and retains its exact key', async () => {
  const { arg, pin, authority } = fixture()
  const input = { capabilityId: 'workflow_execute', operation: 'transition', args: {
    workflowInstanceId: arg.intent.workflowInstanceId, transitionDefinitionId: pin.transitions[0], expectedWorkflowStateVersion: 2 } }
  for (const code of ['transport_failure', 'mutation_outcome_unknown', 'malformed_response']) {
    const ops = []
    const send = assignmentRelay(pin, { ...arg.intent, stateVersion: 2 }, authority, () => true, row => {
      ops.push(row)
      return true
    })
    const reply = await send('h', input, async permit => {
      assert.equal(permit('ik-call-1'), true)
      assert.equal(ops.at(-1).commandKey, 'ik-call-1')
      assert.equal(ops.at(-1).kind, 'dispatch')
      return { ok: false, error: { code } }
    })
    assert.equal(reply.ok, false)
    assert.equal(ops.at(-1).commandKey, 'ik-call-1')
    assert.equal(ops.at(-1).result, 'unknown')
    assert.equal((await send('h', input, assert.fail)).ok, false)
  }
})

test('busy work, unconfirmed reap and lost authorization prevent admission and bytes', async () => {
  const { assignmentSlotIdle } = await import('../../agent-router/src/assignment-profile.js')
  const { createRouteGate } = await import('../../agent-router/src/process-registry-route-gate.js')
  const { promptWrite } = await import('../../agent-router/src/process/prompt-write.js')
  const { arg, pin, profile, request, revoke } = fixture()
  const control = { messageOrigin: request.messageOrigin }
  profile.bind(control, request, { ...arg, stamp: await profile.select(arg) })
  const opts = { messageOrigin: request.messageOrigin, callerCorrelation: { requestId: request.requestId } }
  transferAssignment(control, opts, agentId)
  const wanted = selectAssignment(acquireAssignment(opts, {}), agentId, {})
  const proc = { agentId, processGeneration: 10, state: 'READY', nativeToolPolicy: wanted.processConfig.nativeToolPolicy,
    turnInFlight: true, turnQueueEntries: [], executions: new Map(), activeUnknownFences: new Map() }
  assert.equal(assignmentSlotIdle({ state: 'READY', processRef: proc }), false)
  proc.turnInFlight = false
  assert.equal(assignmentSlotIdle({ state: 'READY', processRef: proc }), true)
  const old = { state: 'REAP', generation: 9, reapStartedAt: 1, processRef: {} }
  const slots = new Map([[agentId, old]])
  const gate = createRouteGate({ lifecycleSlots: slots, installStartup: assert.fail,
    assertRunnable() {}, isDisposing: () => false, maxReapWaitMs: 1 })
  assert.equal((await gate.ensureRunningForRoute(agentId, wanted)).status, 'reaping')
  assert.equal(slots.get(agentId), old)
  attachAssignment(proc, wanted.processConfig)
  observeAssignment(proc, Object.assign(new EventEmitter(), { pid: 1 }))
  proc.initializeEvidence = { nativeToolPolicy: resolveTrustedNativeToolPolicy(pin.policy, agentId) }
  proc.store = { markPromptWriteAttempted: assert.fail }
  revoke()
  await assert.rejects(promptWrite.call(proc, { handle: 'h', workflowProvenance: request.messageOrigin },
    'main', 'task', opts), { envelope: 'not_admitted', proven: 'zero_byte', reconciliationHandle: 'h' })
})
