import test from 'node:test'
import assert from 'node:assert/strict'
import { createOwnerFollowupConsumer } from '../../src/workflow/owner-followup-consumer.js'
import {
  NOW, PACKET, REQUEST_ID, CUSTODY_REQUEST_ID,
  makeAcceptanceStore, makeDetail, makeIo, humanReadback, runRound, scriptedNext, writeSuggestion,
  classifyPayload, custodyPayload, resolvePayload, escalatePayload, inputFor,
} from '../fixtures/owner-followup-round.js'

const payloads = {
  classify: classifyPayload, custody: custodyPayload, resolve: resolvePayload,
  escalate_to_human: escalatePayload,
}
const proposal = operation => writeSuggestion(operation, payloads[operation]())
const before = end => makeDetail({ownerFollowup: { deadlineAt: new Date(end).toISOString() }})

function checkStopped(record, operation, code) {
  assert.equal(record.state, 'FAILED')
  assert.equal(record.step, 'WRITE_FAILED')
  assert.equal(record.resultRef.code, code)
  assert.equal(record.writeIntent.ref.ref, operation)
  assert.ok(record.writeIntent.key)
  assert.deepEqual(record.packet, PACKET)
}

// Advance the clock only after the actual durable write. A valid suggestion
// and an authorized route before this point are insufficient.
for (const operation of Object.keys(payloads)) {
  for (const limit of ['case', 'round']) {
    test('CTR-OF-006: ' + operation + ' cannot start at ' + limit + ' cutoff after persistence', async t => {
      const {store} = await makeAcceptanceStore(t)
      let now = NOW
      const end = NOW + 1000
      const detail = before(limit === 'case' ? end : end + 300_000)
      const {io, calls} = makeIo({personal: operation === 'escalate_to_human', detail})
      const persist = store.recordWriteIntent.bind(store)
      t.mock.method(store, 'recordWriteIntent', async (...args) => {
        const saved = await persist(...args)
        now = end
        return saved
      })
      const next = scriptedNext([proposal(operation)]).next
      const result = await runRound({
        store, io, next, clock: () => now, requestIdFactory: () => CUSTODY_REQUEST_ID,
        roundTimeoutMs: limit === 'case' ? 300_000 : 1000,
      })
      assert.equal(calls.filter(c => c.op === operation).length, 0)
      assert.equal(result.handoffRequired, true)
      assert.equal(result.unclosed, true)
      checkStopped((await store.readRecord(REQUEST_ID)).record, operation, limit + '_deadline_not_sent')
    })
  }
}

const svc = inputFor().service
const service = {
  servicePrincipalId: svc.principalId, servicePrincipalType: svc.principalType,
  serviceClientId: svc.clientId, restrictedOwnerChannel: true,
}

// In these cases the production consumer runs its final async authority check
// inside a still-live I/O attempt. Each simulated step is below its 30s limit.
async function consumerScenario(t, {round = false, offset = 0, revoke = false, lost = false} = {}) {
  let now = NOW
  t.mock.method(Date, 'now', () => now)
  const {acceptance, store} = await makeAcceptanceStore(t)
  const end = round ? NOW + 900_000 : NOW + 1000
  let posted = false
  const {io, calls} = makeIo({
    personal: true,
    onDetail: () => ({ok: true, result: posted ? humanReadback() : before(end)}),
    onWrite: { escalate_to_human: () => {
      posted = true
      if (lost) {
        now += 10
        throw new Error('uncertain operation')
      }
      return {ok: true, result: humanReadback()}
    } },
  })
  const changes = round ? Array.from({length:5}, () => ({kind:'read', operation:'detail'})) : []
  const script = scriptedNext([...changes, proposal('escalate_to_human')])
  // Fourteen calls at 21,427ms leave 22ms for the last host check.
  if (round) {
    for (const key of ['readDetail', 'readDecisionRouting']) {
      const read = io[key]
      io[key] = (...args) => {
        if (!posted) now += 21_427
        return read(...args)
      }
    }
  }
  const host = {
    io, ownerPrincipalId: PACKET.ownerPrincipalId, agentId: 'agt_domain-owner', bindingId: 'bind-runner',
    retestGate: () => true,
    nextSuggestion: ctx => {
      if (round) now += 21_427
      return script.next(ctx)
    },
    ready: async () => {
      if ((await store.readRecord(REQUEST_ID)).record.state === 'WRITE_INTENT' && !posted) {
        if (round) assert.equal(now, NOW + 299_978)
        now = (round ? NOW + 300_000 : end) + offset
        return !revoke
      }
      return true
    },
  }
  const worker = createOwnerFollowupConsumer({acceptance, service, consumers:[host]})
  try {
    assert.equal((await worker.start()).ok, true)
    await worker.drain()
    const {record} = await store.readRecord(REQUEST_ID)
    return {record, posts: calls.filter(c => c.op === 'escalate_to_human').length}
  } finally {
    await worker.stop()
  }
}

for (const round of [false, true]) {
  const limit = round ? 'round' : 'case'
  for (const offset of [-1, 0, 1]) {
    test('CTR-OF-006: host ready at ' + limit + ' cutoff ' + offset + 'ms', async t => {
      const {record, posts} = await consumerScenario(t, {round, offset})
      if (offset < 0) {
        assert.equal(posts, 1)
        assert.equal(record.state, 'COMPLETED')
      } else {
        assert.equal(posts, 0)
        checkStopped(record, 'escalate_to_human', limit + '_deadline_not_sent')
        assert.equal(record.failures.at(-1).code, 'owner_followup_handoff_unclosed')
      }
    })
  }
  test('CTR-OF-006: ' + limit + ' cutoff never turns an uncertain send into definite failure', async t => {
    const {record, posts} = await consumerScenario(t, {round, offset:-1, lost:true})
    assert.equal(posts, 1)
    assert.equal(record.state, 'UNKNOWN')
    assert.equal(record.writeIntent.ref.ref, 'escalate_to_human')
  })
}

test('CTR-OF-006: revoked host before invocation consumes the attempt without a write', async t => {
  const {record, posts} = await consumerScenario(t, {offset:-1, revoke:true})
  assert.equal(posts, 0)
  checkStopped(record, 'escalate_to_human', 'write_access_not_sent')
})

test('late authority after the bounded call expired cannot consume an old permission', async t => {
  const {store} = await makeAcceptanceStore(t)
  const {io, calls} = makeIo({personal:true})
  let late
  const result = await runRound({
    store, io, ioTimeoutMs: 250, next: scriptedNext([proposal('escalate_to_human')]).next,
    withWriteAccess: (method, start) => {
      late = () => start(io[method])
      return new Promise(() => {})
    },
  })
  assert.equal(result.code, 'write_access_not_sent')
  checkStopped((await store.readRecord(REQUEST_ID)).record, 'escalate_to_human', result.code)
  await late()
  assert.equal(calls.filter(c => c.op === 'escalate_to_human').length, 0)
})

test('a host cannot use the same start callback twice, even before expiry', async t => {
  const {store} = await makeAcceptanceStore(t)
  const {io, calls} = makeIo({personal:true})
  const result = await runRound({
    store, io, next: scriptedNext([proposal('escalate_to_human')]).next,
    withWriteAccess: (method, start) => {
      const first = start(io[method])
      start(io[method])
      return first
    },
  })
  assert.equal(calls.filter(c => c.op === 'escalate_to_human').length, 1)
  assert.equal(result.pendingWrite.operation, 'escalate_to_human')
  assert.equal((await store.readRecord(REQUEST_ID)).record.state, 'UNKNOWN')
})

test('a later projection cannot extend the original deadline', async t => {
  const {store} = await makeAcceptanceStore(t)
  let now = NOW
  const {io, calls} = makeIo({
    personal: true,
    onDetail: n => ({ok:true, result:before(NOW + (n === 1 ? 1000 : 900_000))}),
  })
  const result = await runRound({
    store, io, clock: () => now, next: scriptedNext([proposal('escalate_to_human')]).next,
    withWriteAccess: (method, start) => {
      now += 1000
      return start(io[method])
    },
  })
  assert.equal(calls.filter(c => c.op === 'escalate_to_human').length, 0)
  assert.equal(result.code, 'case_deadline_not_sent')
  checkStopped((await store.readRecord(REQUEST_ID)).record, 'escalate_to_human', result.code)
})
