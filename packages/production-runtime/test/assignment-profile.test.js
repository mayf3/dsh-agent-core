import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { installAssignmentProfile, registeredProfile } from '../src/workflow/assignment-profile.js'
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
  const { assignmentRelay } = await import('../src/workflow/assignment-relay.js')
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
