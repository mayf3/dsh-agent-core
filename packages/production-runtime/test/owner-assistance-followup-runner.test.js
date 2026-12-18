import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  ownerFollowupRequestDigest,
  ownerFollowupRequestId,
  validateOwnerFollowupPacket,
} from '../src/workflow/owner-assistance-followup-contract.js'
import {
  createOwnerFollowupAcceptance,
} from '../src/workflow/owner-assistance-followup-acceptance.js'
import {
  MAX_ROUND_DURATION_MS,
  MAX_ROUND_SUGGESTIONS,
  runOwnerFollowupRound,
  validateRunnerSuggestion,
} from '../src/workflow/owner-assistance-followup-runner.js'

const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_WORKFLOW_ID = '77777777-7777-4777-8777-777777777777'
const VISIT_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_VISIT_ID = '88888888-8888-4888-8888-888888888888'
const CASE_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_CASE_ID = '66666666-6666-4666-8666-666666666666'
const OWNER_PRINCIPAL = '44444444-4444-4444-8444-444444444444'
const OTHER_OWNER = '99999999-9999-4999-8999-999999999999'
const SVC_PRINCIPAL = '55555555-5555-4555-8555-555555555555'
const POLLER = 'agt_workflow-poller'
const OWNER_AGENT = 'agt_domain-owner'
const CUSTODY_REQUEST_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const NOW = Date.parse('2026-12-17T00:00:00.000Z')
const DEADLINE = new Date(NOW + 15 * 60_000).toISOString()

const PACKET = Object.freeze({
  phase: 'OWNER_FOLLOWUP',
  workflowInstanceId: WORKFLOW_ID,
  nodeVisitId: VISIT_ID,
  assistanceCaseId: CASE_ID,
  ownerPrincipalId: OWNER_PRINCIPAL,
  round: 1,
  reason: 'RECHECK',
})

const REQUEST_ID = ownerFollowupRequestId(PACKET)
const BASIS = Object.freeze({
  workflowStateVersion: 5,
  decisionRevision: 2,
  requestCommandId: 'request-command-1',
  decisionCohort: 'm5-cohort-managed',
})

function makePacket(overrides = {}) {
  return { ...PACKET, ...overrides }
}

function makeDetail(overrides = {}) {
  const base = {
    assistanceCaseId: CASE_ID,
    workflowInstanceId: WORKFLOW_ID,
    nodeVisitId: VISIT_ID,
    currentAccess: 'owner',
    workflowStateVersion: 5,
    requestCommandId: 'request-command-1',
    decisionCohort: 'm5-cohort-managed',
    decisionRevision: 2,
    status: 'OWNER_PENDING',
    ownerFollowup: {
      ownerPrincipalId: OWNER_PRINCIPAL,
      round: 1,
      reason: 'RECHECK',
      state: 'PENDING',
      deadlineAt: DEADLINE,
      nextCheckAt: null,
    },
  }
  const merged = { ...base, ...overrides }
  if (overrides.ownerFollowup !== undefined) {
    merged.ownerFollowup = { ...base.ownerFollowup, ...overrides.ownerFollowup }
  }
  return merged
}

function detailWithOwner(overrides) {
  return makeDetail({ ownerFollowup: overrides })
}

function inputFor(packet = PACKET) {
  const validated = validateOwnerFollowupPacket(packet)
  assert.equal(validated.ok, true, `test packet invalid: ${validated.detail}`)
  const canonical = validated.packet
  return {
    packet: canonical,
    requestId: ownerFollowupRequestId(canonical),
    requestDigest: ownerFollowupRequestDigest(canonical),
    service: { principalId: SVC_PRINCIPAL, principalType: 'service', clientId: 'svc-workflow' },
  }
}

async function makeAcceptanceStore(t, { packet = PACKET } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'owner-followup-runner-'))
  chmodSync(dir, 0o700)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const principalAccess = {
    handlers: {
      agent_resolve_principal: {
        resolve: async () => ({ ok: true, result: { principalId: OWNER_PRINCIPAL, agentId: OWNER_AGENT } }),
      },
    },
  }
  const acceptance = createOwnerFollowupAcceptance({
    dir,
    principalAccess,
    pollerAgentId: POLLER,
    ownerChannels: [{
      ownerPrincipalId: OWNER_PRINCIPAL,
      agentId: OWNER_AGENT,
      enabled: true,
      capabilities: ['workflow.read', 'workflow.execute'],
      bindingId: 'bind-runner',
    }],
    clock: () => NOW,
  })
  const accepted = await acceptance.accept(inputFor(packet))
  assert.equal(accepted.ok, true, JSON.stringify(accepted))
  return { dir, acceptance, store: acceptance.store }
}

function makeIo({ detail, onDetail, onRouting, onInbox, onWrite } = {}) {
  const calls = []
  const io = {
    readDetail: async (args) => {
      calls.push({ op: 'readDetail', args })
      if (onDetail !== undefined) return onDetail(calls.filter((call) => call.op === 'readDetail').length, args)
      return { ok: true, result: detail ?? makeDetail() }
    },
    readDecisionRouting: async (args) => {
      calls.push({ op: 'readDecisionRouting', args })
      if (onRouting !== undefined) return onRouting(args)
      return { ok: true, result: { assistanceCaseId: CASE_ID, decisionRevision: 2 } }
    },
    readOwnerInbox: async (args) => {
      calls.push({ op: 'readOwnerInbox', args })
      if (onInbox !== undefined) return onInbox(args)
      return { ok: true, result: { items: [{ assistanceCaseId: CASE_ID }] } }
    },
  }
  for (const [method, op] of [
    ['classify', 'classify'],
    ['custody', 'custody'],
    ['resolve', 'resolve'],
    ['escalateToHuman', 'escalate_to_human'],
    ['reconcile', 'reconcile'],
  ]) {
    io[method] = async (args, context) => {
      calls.push({ op, args, context })
      if (onWrite && typeof onWrite[op] === 'function') return onWrite[op](args, context, calls)
      return { ok: true, result: { assistanceCaseId: CASE_ID, receipt: `${op}-ok` } }
    }
  }
  return { io, calls }
}

function scriptedNext(items) {
  const queue = [...items]
  const calls = []
  const next = async (context) => {
    calls.push(context)
    if (queue.length === 0) return { kind: 'stop' }
    const item = queue.shift()
    return typeof item === 'function' ? item(context) : item
  }
  return { next, calls }
}

function runRound({ store, io, next, packet = PACKET, ...options }) {
  return runOwnerFollowupRound({
    packet,
    store,
    io,
    nextSuggestion: next,
    clock: () => NOW,
    ...options,
  })
}

function writeSuggestion(operation, payload, basis = BASIS) {
  return {
    kind: 'write',
    operation,
    ...(operation === 'reconcile' ? {} : { payload }),
    basis,
  }
}

function classifyPayload(overrides = {}) {
  return {
    expectedWorkflowStateVersion: 5,
    expectedDecisionRevision: 2,
    classification: 'TECHNICAL',
    evidenceRefs: [{ kind: 'log', ref: 'ev-1' }],
    disposition: { action: 'AUTO_RESOLVE' },
    ...overrides,
  }
}

function custodyPayload(overrides = {}) {
  return { decisionRevision: 2, custodyState: 'ACCEPTED', ...overrides }
}

function resolvePayload(overrides = {}) {
  return { expectedWorkflowStateVersion: 5, resolution: { message: 'blocker fixed' }, ...overrides }
}

function escalatePayload(overrides = {}) {
  return { expectedWorkflowStateVersion: 5, escalation: { message: 'owner handling insufficient' }, ...overrides }
}

function never() {
  return new Promise(() => {})
}

test('CTR-OF-006: post-acceptance detail re-verification stops on missing, drift, mismatch or terminal state', async (t) => {
  const { store } = await makeAcceptanceStore(t)
  const base = makeDetail()
  const withoutVisit = { ...base }
  delete withoutVisit.nodeVisitId
  const withoutOwnerFollowup = { ...base }
  delete withoutOwnerFollowup.ownerFollowup
  const withoutAccess = { ...base, currentAccess: undefined, access: undefined, visibility: undefined }

  const invalidDetails = [
    [withoutAccess, 'detail_access_missing'],
    [{ ...base, currentGrant: false }, 'detail_grant_missing'],
    [{ ...base, authorized: false }, 'detail_grant_missing'],
    [{ ...base, assistanceCaseId: OTHER_CASE_ID }, 'detail_case_mismatch'],
    [{ ...base, workflowInstanceId: OTHER_WORKFLOW_ID }, 'detail_instance_mismatch'],
    [withoutVisit, 'detail_visit_missing'],
    [{ ...base, nodeVisitId: OTHER_VISIT_ID }, 'detail_visit_mismatch'],
    [{ ...base, status: 'HUMAN_REQUIRED' }, 'detail_status_not_owner_pending'],
    [{ ...base, status: 'GOV_REQUIRED' }, 'detail_status_not_owner_pending'],
    [{ ...base, workflowStateVersion: 0 }, 'detail_version_missing'],
    [{ ...base, requestCommandId: '' }, 'detail_request_command_missing'],
    [{ ...base, decisionCohort: '' }, 'detail_cohort_missing'],
    [withoutOwnerFollowup, 'detail_owner_followup_missing'],
    [detailWithOwner({ ownerPrincipalId: OTHER_OWNER }), 'owner_followup_principal_mismatch'],
    [detailWithOwner({ round: 0 }), 'owner_followup_round_zero'],
    [detailWithOwner({ round: 2 }), 'owner_followup_round_mismatch'],
    [detailWithOwner({ reason: 'OWNER_CHANGED' }), 'owner_followup_reason_mismatch'],
    [detailWithOwner({ state: 'GOV_REQUIRED' }), 'owner_followup_state_not_executable'],
    [detailWithOwner({ deadlineAt: new Date(NOW - 1_000).toISOString() }), 'owner_followup_deadline_passed'],
    [detailWithOwner({ nextCheckAt: 'not-time' }), 'owner_followup_next_check_invalid'],
  ]

  for (const [detail, expectedCode] of invalidDetails) {
    const { io, calls } = makeIo({ detail })
    const { next, calls: providerCalls } = scriptedNext([writeSuggestion('resolve', resolvePayload())])
    const result = await runRound({ store, io, next })
    assert.equal(result.ok, false, JSON.stringify(detail))
    assert.equal(result.code, expectedCode, JSON.stringify(detail))
    assert.equal(result.suggestionsUsed, 0)
    assert.equal(providerCalls.length, 0)
    assert.deepEqual(calls.map((call) => call.op), ['readDetail'])
  }
  const stored = await store.readRecord(REQUEST_ID)
  assert.equal(stored.record.state, 'ACCEPTED')
  assert.equal(stored.record.writeIntent, null)

  // WAITING before the deadline is executable for an ordinary round.
  const waiting = makeDetail({ ownerFollowup: { state: 'WAITING' } })
  const waitingIo = makeIo({ detail: waiting })
  const waitingScript = scriptedNext([{ kind: 'stop' }])
  const waitingResult = await runRound({ store, io: waitingIo.io, next: waitingScript.next })
  assert.equal(waitingResult.ok, true)
  assert.equal(waitingResult.reason, 'suggestion_stop')
})

test('CTR-OF-006: DEADLINE is accepted only with matching GOV_REQUIRED; round 0..3 readback never executes round 0', async (t) => {
  const deadlinePacket = makePacket({ round: 3, reason: 'DEADLINE' })
  const { store } = await makeAcceptanceStore(t, { packet: deadlinePacket })
  const deadlineDetail = makeDetail({
    status: 'GOV_REQUIRED',
    ownerFollowup: { round: 3, reason: 'DEADLINE', state: 'GOV_REQUIRED' },
  })
  const { io } = makeIo({ detail: deadlineDetail })
  const script = scriptedNext([{ kind: 'stop' }])
  const accepted = await runRound({ store, io, next: script.next, packet: deadlinePacket })
  assert.equal(accepted.ok, true)

  const mismatch = makeDetail({
    status: 'OWNER_PENDING',
    ownerFollowup: { round: 3, reason: 'DEADLINE', state: 'PENDING' },
  })
  const mismatchIo = makeIo({ detail: mismatch })
  const mismatchResult = await runRound({
    store,
    io: mismatchIo.io,
    next: scriptedNext([{ kind: 'stop' }]).next,
    packet: deadlinePacket,
  })
  assert.equal(mismatchResult.ok, false)
  assert.equal(mismatchResult.code, 'owner_followup_not_gov_required')

  // Execution round stays 1..3; readback round 0 is projection only.
  for (const round of [0, 4, 1.5, '1']) {
    const invalid = await runRound({
      store,
      io: makeIo().io,
      next: scriptedNext([{ kind: 'stop' }]).next,
      packet: makePacket({ round }),
    })
    assert.equal(invalid.code, 'invalid_arguments')
  }
  const roundZeroDetail = makeDetail({ ownerFollowup: { round: 0 } })
  const { store: roundStore } = await makeAcceptanceStore(t)
  const roundZero = await runRound({
    store: roundStore,
    io: makeIo({ detail: roundZeroDetail }).io,
    next: scriptedNext([{ kind: 'stop' }]).next,
  })
  assert.equal(roundZero.code, 'owner_followup_round_zero')
})

test('CTR-OF-006: special paths stop immediately before any suggestion or write', async (t) => {
  const { store } = await makeAcceptanceStore(t)
  const base = makeDetail()
  const specials = [
    [{ ...base, stop: true }, 'stop'],
    [{ ...base, status: 'STOP' }, 'stop'],
    [detailWithOwner({ state: 'STOP' }), 'stop'],
    [{ ...base, managedEffectDescriptor: { descriptorId: 'd-1' } }, 'managed_effect_descriptor'],
    [{ ...base, ownerObligation: { obligationId: 'o-1' } }, 'owner_obligation'],
    [{ ...base, governanceBinding: { bindingId: 'g-1' } }, 'governance_binding'],
    [{ ...base, ppr: { ref: 'ppr-1' } }, 'ppr'],
    [{ ...base, gcr: { ref: 'gcr-1' } }, 'gcr'],
    [{ ...base, pendingWrite: { ref: 'w-1' } }, 'pending_write'],
  ]
  for (const [detail, reason] of specials) {
    const { io, calls } = makeIo({ detail })
    const { next, calls: providerCalls } = scriptedNext([writeSuggestion('resolve', resolvePayload())])
    const result = await runRound({ store, io, next })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'special_path_required')
    assert.equal(result.specialPath, reason)
    assert.equal(providerCalls.length, 0)
    assert.deepEqual(calls.map((call) => call.op), ['readDetail'])
  }
  assert.equal((await store.readRecord(REQUEST_ID)).record.state, 'ACCEPTED')
})

test('CTR-OF-006: M5 decisionCohort is never conflated with managed Owner workflow identity', async (t) => {
  const { store } = await makeAcceptanceStore(t)
  // An unrelated cohort value is valid; it is not matched against workflow ids.
  const cohortOnly = makeDetail({ decisionCohort: WORKFLOW_ID })
  const cohortResult = await runRound({
    store,
    io: makeIo({ detail: cohortOnly }).io,
    next: scriptedNext([{ kind: 'stop' }]).next,
  })
  assert.equal(cohortResult.ok, true)

  // Even if the cohort equals the case id, a wrong workflow instance still stops.
  const spoofed = makeDetail({ decisionCohort: CASE_ID, workflowInstanceId: CASE_ID })
  const spoofedResult = await runRound({
    store,
    io: makeIo({ detail: spoofed }).io,
    next: scriptedNext([{ kind: 'stop' }]).next,
  })
  assert.equal(spoofedResult.code, 'detail_instance_mismatch')
})

test('CTR-OF-006: allowed reads are detail, current routing and same-case inbox item; timeline and free-form ops stop', async (t) => {
  const { store } = await makeAcceptanceStore(t)
  const { io, calls } = makeIo({
    onRouting: () => ({ ok: true, result: { assistanceCaseId: CASE_ID, decisionRevision: 2 } }),
    onInbox: () => ({
      ok: true,
      result: { items: [{ assistanceCaseId: OTHER_CASE_ID }, { assistanceCaseId: CASE_ID }] },
    }),
  })
  const script = scriptedNext([
    { kind: 'read', operation: 'detail' },
    { kind: 'read', operation: 'decision_routing' },
    { kind: 'read', operation: 'owner_inbox' },
    { kind: 'stop' },
  ])
  const result = await runRound({ store, io, next: script.next })
  assert.equal(result.ok, true)
  assert.deepEqual(calls.map((call) => call.op), [
    'readDetail', 'readDetail', 'readDecisionRouting', 'readOwnerInbox',
  ])
  assert.deepEqual(result.events.filter((event) => event.kind === 'read').map((event) => event.outcome),
    ['verified', 'verified', 'verified', 'verified'])

  const missingInbox = makeIo({
    onInbox: () => ({ ok: true, result: { items: [{ assistanceCaseId: OTHER_CASE_ID }] } }),
  })
  const missing = await runRound({
    store,
    io: missingInbox.io,
    next: scriptedNext([{ kind: 'read', operation: 'owner_inbox' }]).next,
  })
  assert.equal(missing.code, 'inbox_case_missing')

  const wrongRouting = makeIo({
    onRouting: () => ({ ok: true, result: { assistanceCaseId: OTHER_CASE_ID, decisionRevision: 2 } }),
  })
  const crossCase = await runRound({
    store,
    io: wrongRouting.io,
    next: scriptedNext([{ kind: 'read', operation: 'decision_routing' }]).next,
  })
  assert.equal(crossCase.code, 'cross_case_result')

  for (const forbidden of [
    { kind: 'read', operation: 'timeline' },
    { kind: 'write', operation: 'workflow_execute', payload: {}, basis: BASIS },
    { kind: 'write', operation: 'transfer', payload: {}, basis: BASIS },
    { kind: 'write', operation: 'resolve_current_governance_review', payload: {}, basis: BASIS },
    { kind: 'write', operation: 'bind_governance', payload: {}, basis: BASIS },
    { kind: 'write', operation: 'create_and_bind_governance_child', payload: {}, basis: BASIS },
    { kind: 'tool', operation: 'anything' },
  ]) {
    const validation = validateRunnerSuggestion(forbidden)
    assert.equal(validation.ok, false, JSON.stringify(forbidden))
    assert.equal(validation.code, 'forbidden_operation', JSON.stringify(forbidden))
  }
  const forbiddenIo = makeIo({})
  const forbiddenScript = scriptedNext([{ kind: 'read', operation: 'timeline' }])
  const forbiddenResult = await runRound({ store, io: forbiddenIo.io, next: forbiddenScript.next })
  assert.equal(forbiddenResult.code, 'forbidden_operation')
  assert.deepEqual(forbiddenIo.calls.map((call) => call.op), ['readDetail'])

  assert.equal(validateRunnerSuggestion({ kind: 'read', operation: 'detail', extra: true }).code, 'invalid_suggestion')
  assert.equal(validateRunnerSuggestion([{ kind: 'stop' }]).code, 'invalid_suggestion')
})

test('CTR-OF-006: bounded loop enforces six suggestions, finite I/O timeout and five-minute round timeout rejecting late suggestions', async (t) => {
  const { store } = await makeAcceptanceStore(t)
  assert.equal(MAX_ROUND_SUGGESTIONS, 6)
  assert.equal(MAX_ROUND_DURATION_MS, 5 * 60_000)

  let providerCalls = 0
  const limitIo = makeIo({})
  const limitResult = await runRound({
    store,
    io: limitIo.io,
    next: async () => {
      providerCalls += 1
      return { kind: 'read', operation: 'detail' }
    },
  })
  assert.equal(limitResult.code, 'suggestion_limit_reached')
  assert.equal(providerCalls, 6)
  assert.equal(limitIo.calls.filter((call) => call.op === 'readDetail').length, 7)

  const neverIo = makeIo({ onDetail: () => never() })
  const ioTimeout = await runRound({
    store,
    io: neverIo.io,
    next: scriptedNext([{ kind: 'stop' }]).next,
    ioTimeoutMs: 20,
    roundTimeoutMs: 5_000,
  })
  assert.equal(ioTimeout.code, 'io_timeout')
  assert.equal(ioTimeout.suggestionsUsed, 0)

  // A suggestion that arrives after the round deadline is ignored and rejected.
  let lateResolved = false
  let lateWrites = 0
  const latePromise = new Promise((resolve) => {
    setTimeout(() => {
      lateResolved = true
      resolve(writeSuggestion('resolve', resolvePayload()))
    }, 200)
  })
  const lateIo = makeIo({
    onWrite: {
      resolve: async () => {
        lateWrites += 1
        return { ok: true, result: { assistanceCaseId: CASE_ID } }
      },
    },
  })
  const started = Date.now()
  const roundTimeout = await runRound({
    store,
    io: lateIo.io,
    next: () => latePromise,
    roundTimeoutMs: 30,
    ioTimeoutMs: 5_000,
  })
  const elapsed = Date.now() - started
  assert.equal(roundTimeout.code, 'round_timeout')
  assert.equal(roundTimeout.suggestionsUsed, 0)
  assert.ok(elapsed < 150, `round timeout took ${elapsed}ms`)
  await new Promise((resolve) => setTimeout(resolve, 260))
  assert.equal(lateResolved, true)
  assert.equal(lateWrites, 0)
  assert.equal(lateIo.calls.filter((call) => call.op === 'resolve').length, 0)
  assert.equal((await store.readRecord(REQUEST_ID)).record.state, 'ACCEPTED')

  // A slow suggestion provider hits the finite I/O timeout and its late reply is ignored.
  let slowSuggestionResolved = false
  let slowWrites = 0
  const slowPromise = new Promise((resolve) => {
    setTimeout(() => {
      slowSuggestionResolved = true
      resolve(writeSuggestion('resolve', resolvePayload()))
    }, 120)
  })
  const slowIo = makeIo({
    onWrite: {
      resolve: async () => {
        slowWrites += 1
        return { ok: true, result: { assistanceCaseId: CASE_ID } }
      },
    },
  })
  const slowResult = await runRound({
    store,
    io: slowIo.io,
    next: () => slowPromise,
    ioTimeoutMs: 20,
    roundTimeoutMs: 5_000,
  })
  assert.equal(slowResult.code, 'io_timeout')
  await new Promise((resolve) => setTimeout(resolve, 160))
  assert.equal(slowSuggestionResolved, true)
  assert.equal(slowWrites, 0)
})

test('CTR-OF-006: allowed writes classify, custody, normal resolve and escalate_to_human record intent before the write', async (t) => {
  const cases = [
    ['classify', classifyPayload(), 'workflow_assistance_action.decision_routing'],
    ['custody', custodyPayload(), 'workflow_assistance_action.custody'],
    ['resolve', resolvePayload(), 'workflow_assistance_action.resolve'],
    ['escalate_to_human', escalatePayload(), 'workflow_assistance_action.escalate_to_human'],
  ]
  for (const [operation, payload, intentOperation] of cases) {
    const { store } = await makeAcceptanceStore(t)
    let observedInWrite = null
    const { io, calls } = makeIo({
      onWrite: {
        [operation]: async () => {
          observedInWrite = await store.readRecord(REQUEST_ID)
          return { ok: true, result: { assistanceCaseId: CASE_ID, receipt: `${operation}-ok` } }
        },
      },
    })
    const script = scriptedNext([writeSuggestion(operation, payload), { kind: 'stop' }])
    const result = await runRound({
      store,
      io,
      next: script.next,
      requestIdFactory: () => CUSTODY_REQUEST_ID,
    })
    assert.equal(result.ok, true, `${operation}: ${JSON.stringify(result)}`)
    assert.equal(result.reason, 'suggestion_stop')
    const writes = calls.filter((call) => call.op === operation)
    assert.equal(writes.length, 1, operation)
    assert.equal(writes[0].args.assistanceCaseId, CASE_ID)
    assert.equal(writes[0].context.idempotencyKey, operation === 'custody'
      ? CUSTODY_REQUEST_ID
      : writes[0].context.idempotencyKey)
    assert.match(writes[0].context.idempotencyKey, /^[0-9a-f]{64}$|^[0-9a-f-]{36}$/)
    if (operation === 'custody') assert.equal(writes[0].args.requestId, CUSTODY_REQUEST_ID)
    assert.equal(observedInWrite.record.state, 'WRITE_INTENT')
    assert.equal(observedInWrite.record.writeIntent.operation, intentOperation)
    assert.equal(observedInWrite.record.writeIntent.key, writes[0].context.idempotencyKey)
    const stored = await store.readRecord(REQUEST_ID)
    assert.equal(stored.record.state, 'COMPLETED')
    assert.equal(stored.record.writeIntent.operation, intentOperation)
    assert.equal(stored.record.resultRef.outcome, 'COMMITTED')
  }
})

test('CTR-OF-006: each write type runs at most once per round and forbidden payloads/cross-case ops are rejected', async (t) => {
  const { store } = await makeAcceptanceStore(t)
  const { io, calls } = makeIo({})
  const duplicate = await runRound({
    store,
    io,
    next: scriptedNext([
      writeSuggestion('resolve', resolvePayload()),
      writeSuggestion('resolve', resolvePayload()),
    ]).next,
  })
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.code, 'duplicate_write_type')
  assert.equal(calls.filter((call) => call.op === 'resolve').length, 1)
  assert.equal((await store.readRecord(REQUEST_ID)).record.state, 'COMPLETED')

  const { store: store2 } = await makeAcceptanceStore(t)
  const governanceIo = makeIo({})
  const governance = await runRound({
    store: store2,
    io: governanceIo.io,
    next: scriptedNext([
      writeSuggestion('resolve', resolvePayload({ governanceChildReview: { bindingId: 'b' } })),
    ]).next,
  })
  assert.equal(governance.code, 'forbidden_governance_path')
  assert.equal(governanceIo.calls.filter((call) => call.op === 'resolve').length, 0)

  const custodyIo = makeIo({})
  const modelKey = await runRound({
    store: store2,
    io: custodyIo.io,
    next: scriptedNext([
      writeSuggestion('custody', custodyPayload({ requestId: CUSTODY_REQUEST_ID })),
    ]).next,
  })
  assert.equal(modelKey.code, 'forbidden_argument')
  assert.equal(custodyIo.calls.filter((call) => call.op === 'custody').length, 0)

  const crossIo = makeIo({})
  const crossCase = await runRound({
    store: store2,
    io: crossIo.io,
    next: scriptedNext([
      writeSuggestion('classify', classifyPayload({ assistanceCaseId: OTHER_CASE_ID })),
    ]).next,
  })
  assert.equal(crossCase.code, 'cross_case_operation')
  assert.equal(crossIo.calls.filter((call) => call.op === 'classify').length, 0)
  assert.equal((await store2.readRecord(REQUEST_ID)).record.state, 'ACCEPTED')
})

test('CTR-OF-006: pre-write re-verification compares grant, version, revision, requestCommandId and cohort before recording intent', async (t) => {
  const { store } = await makeAcceptanceStore(t)
  const base = makeDetail()
  const cases = [
    [(count) => ({ ok: true, result: count === 1 ? base : makeDetail({ workflowStateVersion: 6 }) }), 'detail_version_changed'],
    [(count) => ({ ok: true, result: count === 1 ? base : makeDetail({ decisionRevision: 3 }) }), 'detail_revision_changed'],
    [(count) => ({ ok: true, result: count === 1 ? base : makeDetail({ currentAccess: 'none' }) }), 'detail_access_missing'],
    [(count) => ({ ok: true, result: count === 1 ? base : makeDetail({ requestCommandId: 'request-command-2' }) }), 'suggestion_basis_changed'],
    [(count) => ({ ok: true, result: count === 1 ? base : makeDetail({ decisionCohort: 'm5-cohort-other' }) }), 'suggestion_basis_changed'],
    [(count) => ({ ok: true, result: count === 1 ? base : makeDetail({ governanceBinding: { bindingId: 'g-1' } }) }), 'special_path_required'],
  ]
  for (const [onDetail, expectedCode] of cases) {
    const { io, calls } = makeIo({ onDetail })
    const script = scriptedNext([writeSuggestion('resolve', resolvePayload())])
    const result = await runRound({ store, io, next: script.next })
    assert.equal(result.ok, false)
    assert.equal(result.code, expectedCode)
    assert.equal(calls.filter((call) => call.op === 'resolve').length, 0)
    const stored = await store.readRecord(REQUEST_ID)
    assert.equal(stored.record.state, 'ACCEPTED')
    assert.equal(stored.record.writeIntent, null)
  }
})

test('CTR-OF-006: unresolved prior write blocks both new writes and later rounds', async (t) => {
  const { acceptance, store } = await makeAcceptanceStore(t)
  const round2Packet = makePacket({ round: 2 })
  const round2Input = inputFor(round2Packet)
  const round2Accepted = await acceptance.accept(round2Input)
  assert.equal(round2Accepted.ok, true)
  const prior = await store.recordWriteIntent(round2Input.requestId, {
    operation: 'workflow_assistance_action.resolve',
    key: 'prior-key',
  })
  assert.equal(prior.ok, true)

  const { io, calls } = makeIo({})
  const result = await runRound({
    store,
    io,
    next: scriptedNext([writeSuggestion('resolve', resolvePayload())]).next,
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'unresolved_prior_write')
  assert.equal(calls.filter((call) => call.op === 'resolve').length, 0)
  assert.deepEqual(calls.map((call) => call.op), ['readDetail'])
  assert.equal((await store.readRecord(REQUEST_ID)).record.state, 'ACCEPTED')
})

test('CTR-OF-006: original-key reconciliation commits only from verified readback and keeps UNKNOWN when inconclusive', async (t) => {
  const { store } = await makeAcceptanceStore(t)
  let resolveCalls = 0
  const { io, calls } = makeIo({
    onWrite: {
      resolve: () => {
        resolveCalls += 1
        return never()
      },
      reconcile: async () => ({ ok: true, result: { assistanceCaseId: CASE_ID, reconciled: true } }),
    },
  })
  const script = scriptedNext([
    writeSuggestion('resolve', resolvePayload()),
    writeSuggestion('reconcile'),
    { kind: 'stop' },
  ])
  const result = await runRound({ store, io, next: script.next, ioTimeoutMs: 100, roundTimeoutMs: 5_000 })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.reason, 'suggestion_stop')
  assert.equal(result.pendingWrite, null)
  assert.equal(resolveCalls, 1)
  const resolveCall = calls.find((call) => call.op === 'resolve')
  const reconcileCall = calls.find((call) => call.op === 'reconcile')
  assert.ok(resolveCall && reconcileCall)
  const originalKey = resolveCall.context.idempotencyKey
  assert.equal(reconcileCall.context.idempotencyKey, originalKey)
  assert.equal(reconcileCall.args.operation, 'resolve')
  assert.equal(reconcileCall.args.key, originalKey)
  assert.deepEqual(reconcileCall.args.args, resolveCall.args)
  assert.equal(calls.filter((call) => call.op === 'resolve').length, 1)
  const stored = await store.readRecord(REQUEST_ID)
  assert.equal(stored.record.state, 'COMPLETED')
  assert.equal(stored.record.step, 'WRITE_RECONCILED')
  assert.equal(stored.record.resultRef.outcome, 'COMMITTED')

  const { store: store2 } = await makeAcceptanceStore(t)
  const inconclusiveIo = makeIo({
    onWrite: {
      resolve: () => never(),
      reconcile: async () => ({ ok: false, error: { code: 'decision_revision_conflict' } }),
    },
  })
  const inconclusive = await runRound({
    store: store2,
    io: inconclusiveIo.io,
    next: scriptedNext([
      writeSuggestion('resolve', resolvePayload()),
      writeSuggestion('reconcile'),
    ]).next,
    ioTimeoutMs: 100,
    roundTimeoutMs: 5_000,
  })
  assert.equal(inconclusive.ok, false)
  assert.equal(inconclusive.code, 'reconciliation_inconclusive')
  assert.equal(inconclusive.errorCode, 'decision_revision_conflict')
  assert.equal(inconclusive.pendingWrite.key, inconclusiveIo.calls
    .find((call) => call.op === 'resolve').context.idempotencyKey)
  const stored2 = await store2.readRecord(REQUEST_ID)
  assert.equal(stored2.record.state, 'UNKNOWN')
  assert.equal(stored2.record.step, 'WRITE_UNKNOWN')
  assert.equal(stored2.record.resultRef.outcome, 'UNKNOWN')

  const newRound = await runRound({
    store: store2,
    io: makeIo({}).io,
    next: scriptedNext([{ kind: 'stop' }]).next,
  })
  assert.equal(newRound.code, 'unresolved_prior_write')

  const { store: store3 } = await makeAcceptanceStore(t)
  const noPendingIo = makeIo({})
  const withoutPending = await runRound({
    store: store3,
    io: noPendingIo.io,
    next: scriptedNext([writeSuggestion('reconcile')]).next,
  })
  assert.equal(withoutPending.code, 'reconcile_without_pending_write')
  assert.equal(noPendingIo.calls.filter((call) => call.op === 'reconcile').length, 0)
  assert.equal(validateRunnerSuggestion({
    kind: 'write', operation: 'reconcile', payload: { extra: true }, basis: BASIS,
  }).code, 'invalid_suggestion')
})

test('CTR-OF-006: rejected/empty write receipts never count as committed and terminal records stop later runs', async (t) => {
  const { store } = await makeAcceptanceStore(t)
  const rejectedIo = makeIo({
    onWrite: {
      resolve: async () => ({ ok: false, error: { code: 'assistance_status_conflict' } }),
    },
  })
  const rejected = await runRound({
    store,
    io: rejectedIo.io,
    next: scriptedNext([writeSuggestion('resolve', resolvePayload())]).next,
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'write_rejected')
  assert.equal(rejected.errorCode, 'assistance_status_conflict')
  const stored = await store.readRecord(REQUEST_ID)
  assert.equal(stored.record.state, 'FAILED')
  assert.equal(stored.record.resultRef.outcome, 'FAILED')

  const { store: store2 } = await makeAcceptanceStore(t)
  const emptyIo = makeIo({
    onWrite: { resolve: async () => ({ ok: true, result: {} }) },
  })
  const empty = await runRound({
    store: store2,
    io: emptyIo.io,
    next: scriptedNext([writeSuggestion('resolve', resolvePayload())]).next,
  })
  assert.equal(empty.ok, true)
  assert.equal(empty.pendingWrite.operation, 'resolve')
  const storedEmpty = await store2.readRecord(REQUEST_ID)
  assert.equal(storedEmpty.record.state, 'UNKNOWN')
  assert.equal(storedEmpty.record.resultRef.code, 'unverifiable_write_receipt')

  const { store: store3 } = await makeAcceptanceStore(t)
  const committedIo = makeIo({})
  const committed = await runRound({
    store: store3,
    io: committedIo.io,
    next: scriptedNext([writeSuggestion('resolve', resolvePayload()), { kind: 'stop' }]).next,
  })
  assert.equal(committed.ok, true)
  const terminalIo = makeIo({})
  const terminal = await runRound({
    store: store3,
    io: terminalIo.io,
    next: scriptedNext([{ kind: 'stop' }]).next,
  })
  assert.equal(terminal.code, 'record_terminal')
  assert.deepEqual(terminalIo.calls, [])
})

test('CTR-OF-006: runner requires an accepted durable record and valid inputs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-followup-runner-empty-'))
  chmodSync(dir, 0o700)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const principalAccess = {
    handlers: {
      agent_resolve_principal: {
        resolve: async () => ({ ok: true, result: { principalId: OWNER_PRINCIPAL, agentId: OWNER_AGENT } }),
      },
    },
  }
  const acceptance = createOwnerFollowupAcceptance({
    dir,
    principalAccess,
    pollerAgentId: POLLER,
    ownerChannels: [{
      ownerPrincipalId: OWNER_PRINCIPAL,
      agentId: OWNER_AGENT,
      enabled: true,
      capabilities: ['workflow.read', 'workflow.execute'],
      bindingId: 'bind-runner',
    }],
    clock: () => NOW,
  })
  const { io } = makeIo({})
  const missing = await runRound({
    store: acceptance.store,
    io,
    next: scriptedNext([{ kind: 'stop' }]).next,
  })
  assert.equal(missing.code, 'record_not_accepted')

  const { store } = await makeAcceptanceStore(t)
  assert.equal((await runRound({ store, io, next: null })).code, 'invalid_arguments')
  assert.equal((await runRound({ store, io: null, next: scriptedNext([]).next })).code, 'runner_unavailable')
  assert.equal((await runRound({ store: null, io, next: scriptedNext([]).next })).code, 'runner_unavailable')
  assert.equal((await runRound({
    store,
    io,
    next: scriptedNext([]).next,
    packet: { ...PACKET, extra: true },
  })).code, 'invalid_arguments')
})
