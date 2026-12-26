import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateRunnerSuggestion } from '../../src/workflow/owner-assistance-followup-runner.js'
import {
  WORKFLOW_ID, OTHER_WORKFLOW_ID, OTHER_VISIT_ID, CASE_ID, OTHER_CASE_ID,
  OTHER_OWNER, NOW, DEADLINE, REQUEST_ID, BASIS,
  makePacket, makeDetail, detailWithOwner, makeAcceptanceStore, makeIo,
  scriptedNext, runRound, writeSuggestion, resolvePayload,
} from '../fixtures/owner-followup-round.js'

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
    status: 'OWNER_PENDING',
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

  for (const detail of [
    { ...deadlineDetail, status: 'GOV_REQUIRED' },
    { ...deadlineDetail, status: 'RESOLVED' },
    { ...deadlineDetail, ownerFollowup: { ...deadlineDetail.ownerFollowup, nextCheckAt: DEADLINE } },
  ]) {
    const rejected = await runRound({
      store, io: makeIo({ detail }).io, next: scriptedNext([]).next, packet: deadlinePacket,
    })
    assert.equal(rejected.ok, false)
  }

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
  // UUIDs are not one of the three explicit decision cohorts.
  const cohortOnly = makeDetail({ decisionCohort: WORKFLOW_ID })
  const cohortResult = await runRound({
    store,
    io: makeIo({ detail: cohortOnly }).io,
    next: scriptedNext([{ kind: 'stop' }]).next,
  })
  assert.equal(cohortResult.code, 'detail_cohort_missing')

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

test('CTR-OF-006: Svc owner-only projection proves authority only on the active visit', async (t) => {
  const { store } = await makeAcceptanceStore(t)
  const original = makeDetail({
    requestCommandId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    decisionCohort: 'MANAGED',
  })
  delete original.currentAccess
  delete original.decisionRevision
  const read = (detail) => runRound({ store, io: makeIo({ detail }).io, next: scriptedNext([]).next })
  assert.equal((await read(original)).ok, true)
  for (const overrides of [
    { currentNodeVisitId: OTHER_VISIT_ID },
    { currentNodeVisitId: undefined },
    { currentAccess: false },
    { authorized: false },
    { decisionCohort: 'unverifiable' },
    { currentAccess: 'owner', decisionCohort: 'unverifiable' },
    { requestCommandId: 'unverifiable' },
    { ownerFollowup: undefined },
    { ownerFollowup: { ...original.ownerFollowup, ownerPrincipalId: OTHER_OWNER } },
  ]) {
    assert.equal((await read({ ...original, ...overrides })).ok, false)
  }
  assert.equal((await read(makeDetail({ currentNodeVisitId: OTHER_VISIT_ID }))).ok, false)
})
