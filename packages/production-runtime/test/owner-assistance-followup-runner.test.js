import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_ROUND_DURATION_MS, MAX_ROUND_SUGGESTIONS, validateRunnerSuggestion } from '../src/workflow/owner-assistance-followup-runner.js'
import {
  CASE_ID, OTHER_CASE_ID, OTHER_VISIT_ID,
  CUSTODY_REQUEST_ID, PACKET, REQUEST_ID, BASIS,
  makePacket, makeDetail, inputFor, makeAcceptanceStore, makeIo,
  scriptedNext, runRound, writeSuggestion, classifyPayload, custodyPayload,
  resolvePayload, escalatePayload, humanReadback, never,
} from './fixtures/owner-followup-round.js'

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
      personal: operation === 'escalate_to_human',
      onDetail: () => ({
        ok: true, result: operation === 'escalate_to_human' && observedInWrite ? humanReadback() : makeDetail(),
      }),
      onWrite: {
        [operation]: async () => {
          observedInWrite = await store.readRecord(REQUEST_ID)
          if (operation === 'escalate_to_human') return { ok: true, result: humanReadback() }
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
    [(count) => ({ ok: true, result: count === 1 ? base : makeDetail({ currentNodeVisitId: OTHER_VISIT_ID }) }), 'detail_current_visit_mismatch'],
    [(count) => ({ ok: true, result: count === 1 ? base : makeDetail({ currentAccess: 'none' }) }), 'detail_access_missing'],
    [(count) => ({ ok: true, result: count === 1 ? base : makeDetail({ requestCommandId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }) }), 'suggestion_basis_changed'],
    [(count) => ({ ok: true, result: count === 1 ? base : makeDetail({ decisionCohort: 'LEGACY' }) }), 'suggestion_basis_changed'],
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
  const { acceptance } = await makeAcceptanceStore(t, { register: false })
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
