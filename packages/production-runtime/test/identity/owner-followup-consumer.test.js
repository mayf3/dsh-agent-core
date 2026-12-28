import { installOrdinaryOwnerFollowup } from '../../src/workflow/owner-round/installation.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOwnerFollowupConsumer } from '../../src/workflow/owner-followup-consumer.js'
import {
  PACKET, REQUEST_ID, OTHER_VISIT_ID, inputFor, makeAcceptanceStore, makeDetail,
  makeIo, scriptedNext, writeSuggestion, resolvePayload, escalatePayload, never,
} from '../fixtures/owner-followup-round.js'

const service = {
  servicePrincipalId: inputFor().service.principalId, servicePrincipalType: 'service',
  serviceClientId: inputFor().service.clientId, restrictedOwnerChannel: true,
}
function liveDetail() {
  return makeDetail({ ownerFollowup: { deadlineAt: new Date(Date.now() + 60_000).toISOString() } })
}

function fixture(t, acceptance, { onDetail, onWrite, suggestions, ioTimeoutMs, overrides } = {}) {
  const { io, calls } = makeIo({ detail: liveDetail(), onDetail, onWrite })
  const script = scriptedNext(suggestions ?? [{ kind: 'stop' }])
  let retests = 0
  const host = {
    ownerPrincipalId: PACKET.ownerPrincipalId, agentId: 'agt_domain-owner',
    bindingId: 'bind-runner', ready: () => true, io, nextSuggestion: script.next,
    retestGate: { verify: () => { retests += 1; return { ok: true, verified: true } } },
    ...overrides,
  }
  const worker = createOwnerFollowupConsumer({ acceptance, service, consumers: [host], ioTimeoutMs })
  t.after(() => worker.stop())
  return { host, worker, calls, script, retests: () => retests }
}

test('startup resumes a persisted packet interrupted before dispatch, then replays without a second write', async t => {
  const { acceptance, store } = await makeAcceptanceStore(t)
  const first = fixture(t, acceptance, { suggestions: [writeSuggestion('resolve', resolvePayload())] })
  assert.equal((await first.worker.start()).ok, true)
  const duplicate = await first.worker.accept(inputFor())
  assert.equal(duplicate.reused, true)
  await first.worker.drain()
  assert.deepEqual(first.calls.map(x => x.op), ['readDetail', 'readDetail', 'readDecisionRouting', 'resolve'])
  assert.equal(first.retests(), 1)
  const retained = (await store.readRecord(REQUEST_ID)).record
  assert.equal(retained.state, 'COMPLETED')
  assert.equal(retained.writeIntent.key, first.calls.at(-1).context.idempotencyKey)
  await first.worker.stop()
  const restarted = fixture(t, acceptance)
  assert.equal((await restarted.worker.start()).ok, true)
  assert.equal((await restarted.worker.accept(inputFor())).reused, true)
  await restarted.worker.drain()
  assert.deepEqual(restarted.calls, [])
  assert.deepEqual((await store.readRecord(REQUEST_ID)).record, retained)
})

test('current visit, host binding and authority are rechecked during recovery and before writing', async t => {
  for (const scenario of ['stale', 'binding', 'revoked', 'timeout']) {
    const { acceptance, store } = await makeAcceptanceStore(t)
    let available = true
    const run = fixture(t, acceptance, {
      onDetail: () => ({ ok: true, result: {
        ...liveDetail(), ...(scenario === 'stale' ? { currentNodeVisitId: OTHER_VISIT_ID } : {}),
      } }),
      suggestions: [() => {
        available = false
        return writeSuggestion('resolve', resolvePayload())
      }],
      ioTimeoutMs: scenario === 'timeout' ? 20 : undefined,
      overrides: {
        ready: () => scenario === 'timeout' ? never() : available,
        ...(scenario === 'binding' ? { bindingId: 'another' } : {}),
      },
    })
    await run.worker.start()
    await run.worker.drain()
    const retained = (await store.readRecord(REQUEST_ID)).record
    assert.equal(retained.state, 'ACCEPTED', scenario)
    assert.equal(retained.writeIntent, null)
    assert.ok(retained.failures.length, scenario)
    assert.equal(run.calls.filter(x => x.op === 'resolve').length, 0)
    assert.equal(run.script.calls.length, scenario === 'revoked' ? 1 : 0)
  }
})

test('one processor owns the installation until shutdown drains in-flight work', async t => {
  const { acceptance } = await makeAcceptanceStore(t, { register: false })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const first = fixture(t, acceptance, { onDetail: async () => {
    entered.resolve()
    await release.promise
    return { ok: true, result: liveDetail() }
  } })
  const other = fixture(t, acceptance)
  await first.worker.start()
  assert.equal((await first.worker.accept(inputFor())).accepted, true)
  await entered.promise
  const stopping = first.worker.stop()
  assert.equal((await first.worker.accept(inputFor())).status, 503)
  assert.equal((await other.worker.start()).ok, false)
  assert.equal((await other.worker.accept(inputFor())).status, 503)
  release.resolve()
  await stopping
  assert.equal(first.script.calls.length, 1)
  assert.deepEqual(other.calls, [])
  const lock = await acceptance.acquireProcessor()
  assert.equal(lock.ok, true)
  await lock.release()
})

test('uncertain writes can only reconcile by the original identity and digest, never by replay', async t => {
  const { acceptance, store } = await makeAcceptanceStore(t)
  const key = 'owned-key'
  const operation = 'workflow_assistance_action.resolve'
  const ref = { kind: 'write', ref: 'resolve', digest: 'a'.repeat(64) }
  assert.equal((await store.recordWriteIntent(REQUEST_ID, { operation, key, ref })).ok, true)
  const second = inputFor({ ...PACKET, round: 2 })
  assert.equal((await acceptance.accept(second)).ok, true)
  const original = fixture(t, acceptance, {
    onWrite: { reconcile: async query => ({
      ok: true, result: { ...query, key: 'another', verified: true, committed: true, receiptRef: 'other' },
    }) },
  })
  await original.worker.start()
  await original.worker.drain()
  assert.deepEqual(original.calls.map(x => x.op), ['reconcile'])
  assert.equal(original.script.calls.length, 0)
  assert.equal((await store.readRecord(REQUEST_ID)).record.state, 'UNKNOWN')
  assert.equal((await store.readRecord(second.requestId)).record.failures[0].code, 'unresolved_prior_write')
  await original.worker.stop()
  const retry = fixture(t, acceptance, { onWrite: {
    reconcile: async query => ({
      ok: true, result: { ...query, verified: true, committed: true, receiptRef: 'receipt-01' },
    }),
  } })
  await retry.worker.start()
  await retry.worker.drain()
  assert.deepEqual(retry.calls.map(x => x.op), ['reconcile', 'readDetail'])
  const [lookup] = retry.calls
  assert.equal(lookup.args.key, key)
  assert.equal(lookup.args.operation, operation)
  assert.equal(lookup.args.payloadDigest, ref.digest)
  assert.equal(lookup.args.requestId, REQUEST_ID)
  assert.equal(lookup.args.requestDigest, inputFor().requestDigest)
  assert.equal(lookup.args.args, undefined)
  assert.deepEqual(lookup.context, { idempotencyKey: key, readOnly: true })
  const row = (await store.readRecord(REQUEST_ID)).record
  assert.equal(row.state, 'COMPLETED')
  assert.equal(row.step, 'WRITE_RECONCILED')
  assert.equal(JSON.stringify(row).includes('receipt-01'), false)
  assert.equal(retry.script.calls.length, 0)
})

test('a retained round that could not enter the runner resumes once when the host becomes ready', async t => {
  const { acceptance } = await makeAcceptanceStore(t)
  let ready = false
  const run = fixture(t, acceptance, { overrides: { ready: () => ready } })
  await run.worker.start()
  await run.worker.drain()
  assert.deepEqual(run.calls, [])
  assert.equal((await run.worker.accept(inputFor())).status, 503)
  ready = true
  const acks = await Promise.all([run.worker.accept(inputFor()), run.worker.accept(inputFor())])
  assert.ok(acks.every(ack => ack.reused))
  await run.worker.drain()
  assert.deepEqual(run.calls.map(x => x.op), ['readDetail'])
  assert.equal(run.script.calls.length, 1)
})

test('a refused personal question retains its unresolved Owner check across restart without resubmission', async t => {
  const { acceptance, store } = await makeAcceptanceStore(t)
  const detail = liveDetail()
  const { io, calls } = makeIo({
    detail, personal: true,
    onInbox: () => ({ ok: true, result: { items: [detail] } }),
    onWrite: { escalate_to_human: () => ({ok:false, error:{code:'decision_routing_guard_failed', status:422}}) },
  })
  const proposals = [writeSuggestion('escalate_to_human', escalatePayload())]
  const launch = () => fixture(t, acceptance, {suggestions: [...proposals], overrides: {io}})
  const first = launch()
  assert.equal((await first.worker.start()).ok, true)
  await first.worker.drain()
  await first.worker.stop()
  const record = (await store.readRecord(REQUEST_ID)).record
  assert.equal(record.state, 'FAILED')
  assert.equal(record.resultRef.code, 'decision_routing_guard_failed')
  assert.equal(record.failures.at(-1).step, 'OWNER_RETURN')
  assert.equal(record.failures.at(-1).code, 'owner_followup_handoff_unclosed')
  const second = launch()
  assert.equal((await second.worker.start()).ok, true)
  await second.worker.drain()
  assert.equal(calls.filter(x => x.op === 'escalate_to_human').length, 1)
  assert.equal(second.script.calls.length, 0)
})

test('escalation ACK without authoritative readback survives restart and only checks the original intent', async t => {
  const { acceptance, store } = await makeAcceptanceStore(t)
  const { io, calls } = makeIo({
    detail: liveDetail(), personal: true,
    onWrite: { escalate_to_human: () => ({ok:true, result:{accepted:true}}) },
  })
  const first = fixture(t, acceptance, {
    suggestions: [writeSuggestion('escalate_to_human', escalatePayload())], overrides: {io},
  })
  await first.worker.start()
  await first.worker.drain()
  await first.worker.stop()
  const { record } = await store.readRecord(REQUEST_ID)
  assert.equal(record.state, 'UNKNOWN')
  const after = fixture(t, acceptance)
  await after.worker.start()
  await after.worker.drain()
  assert.equal(calls.filter(x => x.op === 'escalate_to_human').length, 1)
  assert.deepEqual(after.calls.map(x => x.op), ['reconcile'])
  assert.equal(after.calls[0].args.payloadDigest, record.writeIntent.ref.digest)
  assert.equal(after.calls[0].args.key, record.writeIntent.key)
  assert.equal(after.calls[0].context.readOnly, true)
  assert.equal((await store.readRecord(REQUEST_ID)).record.state, 'UNKNOWN')
})

for (const fault of ['transient', 'persistent', 'corrupt', 'revoked', 'replay', 'not-opted-in']) {
  test('pre-run readiness sweep — ' + fault, async t => {
    const { acceptance, store } = await makeAcceptanceStore(t, { register: false })
    store.clock = Date.now
    let readyChecks = 0
    const { worker, calls, host } = fixture(t, acceptance, {
      overrides: { ready: () => ++readyChecks !== 2, resumeOnReady: fault !== 'not-opted-in' },
      suggestions: [writeSuggestion('resolve', resolvePayload())],
    })
    assert.ok((await worker.start()).ok)
    assert.ok((await worker.accept(inputFor())).accepted)
    await worker.drain()
    assert.equal(calls.length, 0)
    const originalRead = store.readRecord.bind(store)
    let errors = 0
    store.readRecord = async id => {
      if (fault === 'persistent' || (fault === 'transient' && errors === 0)) {
        errors++
        return { ok: false, code: 'storage_error' }
      }
      if (fault === 'corrupt') {
        errors++
        return { ok: false, code: 'storage_unverifiable', corrupt: true }
      }
      return originalRead(id)
    }
    if (fault === 'revoked') host.resumeOnReady = false
    worker.checkWaitingHost()
    if (fault === 'replay') await Promise.all([worker.accept(inputFor()), worker.accept(inputFor())])
    await worker.drain()
    worker.checkWaitingHost()
    await worker.drain()
    const writes = Number(fault === 'transient' || fault === 'replay')
    assert.equal(calls.filter(x => x.op === 'resolve').length, writes)
    assert.equal(errors, ({ transient: 1, persistent: 2, corrupt: 1 })[fault] ?? 0)
    assert.equal((await originalRead(REQUEST_ID)).record.state, writes ? 'COMPLETED' : 'ACCEPTED')
  })
}

for (const mode of ['valid', 'transport', 'inner-error', 'conflict', 'expired', 'revoked', 'changed']) {
  test('installed Owner resolves with current authority and exact evidence — ' + mode, async t => {
    const { acceptance, store } = await makeAcceptanceStore(t, { register: false })
    store.clock = Date.now
    const now = Date.now()
    let advance = 0
    t.mock.method(Date, 'now', () => now + advance)
    const { io } = makeIo({ detail: liveDetail() })
    const binding = {
      ownerPrincipalId: PACKET.ownerPrincipalId, agentId: 'agt_domain-owner',
      enabled: true, bindingId: 'bind-runner', capabilities: ['workflow.read', 'workflow.execute'],
    }
    const verifier = { verifierId: 'peer', source: 'independent', authorizedRole: 'checker' }
    let checks = 0, writes = 0, reads = 0
    const channel = {
      binding, verifier,
      async ready() {
        if (checks >= 2 && mode === 'expired') advance = 1500
        if (checks >= 2 && mode === 'revoked') binding.enabled = false
        return true
      },
      nextSuggestion: scriptedNext([writeSuggestion('resolve', resolvePayload()), { kind: 'stop' }]).next,
      trustedOriginalExecution() {
        return { originalOperationRef: 'execution', attemptRef: 'attempt',
          termination: ++checks === 3 && mode === 'changed' ? 'PENDING' : 'TERMINATED' }
      },
      obtainReceipt({ coordinates, originalExecution }) {
        return {
          kind: 'owner-followup-independent-retest-receipt', version: 1, receiptRef: 'checked',
          verifier, coordinates, originalExecution, blockerCleared: true,
          effectFact: { kind: 'NO_EFFECT', independent: true, evidenceRef: 'attempt' },
          businessEffectReplayed: false, checkedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 1000).toISOString(),
        }
      },
      reconcile(expected, options) {
        assert.equal(options.readOnly, true)
        assert.equal(options.idempotencyKey, expected.key)
        reads++
        return undefined
      },
    }
    const gateway = { async execute({ operation, args }) {
      if (operation === 'detail') return io.readDetail(args)
      if (operation === 'decision_routing') return io.readDecisionRouting(args)
      assert.equal(operation, 'resolve')
      writes++
      if (mode === 'transport') return { ok: false, error: { code: 'transport_failure' } }
      if (mode === 'inner-error') return { ok: true, result: { ok: false } }
      if (mode === 'conflict') return { ok: false, error: { code: 'workflow_state_version_conflict' } }
      return { ok: true, result: { assistanceCaseId: args.assistanceCaseId, status: 'RESOLVED',
        workflowInstanceId: PACKET.workflowInstanceId, nodeVisitId: PACKET.nodeVisitId,
        workflowStateVersion: 6, eventSequence: 3, createdAt: new Date(now).toISOString() } }
    } }
    const { consumers } = installOrdinaryOwnerFollowup({ service, channels: [channel] }, gateway)
    const build = () => createOwnerFollowupConsumer({ acceptance, service, consumers })
    let worker = build()
    t.after(() => worker.stop())
    assert.ok((await worker.start()).ok)
    assert.ok((await worker.accept(inputFor())).accepted)
    await worker.drain()
    const state = (await store.readRecord(REQUEST_ID)).record.state
    const unknown = ['transport', 'inner-error'].includes(mode)
    const stopped = ['revoked', 'expired', 'changed'].includes(mode)
    assert.equal(writes, stopped ? 0 : 1)
    assert.equal(state, unknown ? 'UNKNOWN' : mode === 'valid' ? 'COMPLETED' : 'FAILED')
    if (unknown) {
      await worker.stop()
      worker = build()
      assert.ok((await worker.start()).ok)
      await worker.drain()
      assert.equal(reads, 1)
      assert.ok((await worker.accept(inputFor({ ...PACKET, round: 2 }))).accepted)
      await worker.drain()
      assert.equal(writes, 1)
      assert.equal((await store.findUnresolvedCaseIntents(PACKET.assistanceCaseId)).intents.length, 1)
    }
  })
}
