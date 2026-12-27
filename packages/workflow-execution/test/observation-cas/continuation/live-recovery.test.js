import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ExecutionLedger } from '../../../src/ledger.js'
import {
  AGENT, INTENT, INSTANCE, T0, VISIT, detail, delivered, engine, fixture, intent, snapshot,
} from '../fixture.js'

function scenario(t) {
  const fx = fixture()
  t.after(fx.cleanup)
  return fx
}

async function lose(writer, i) {
  const id = value => value.slice(0, -4) + String(i).padStart(4, '0')
  const nodeVisitId = id(VISIT)
  const { attempt } = await writer.beginAttemptIfAbsent({
    ...intent(), nodeVisitId, dispatchIntentId: id(INTENT), workflowInstanceId: id(INSTANCE),
  }, (a, { recordDeliveryStarted }) => {
    recordDeliveryStarted()
    return { kind: 'run_delivered', agentId: AGENT, requestId: a.attemptId, sessionId: 'main' }
  })
  const result = await writer.recordReconciled({
    nodeVisitId, expectedAttemptId: attempt.attemptId, expectedGeneration: 1,
    expectedPhase: 'run_delivered', verdict: 'NEEDS_REVIEW', judgment: 'run_outcome_unknown',
    reason: 'original handle unavailable',
  })
  assert.equal(result.committed, true)
  return attempt.attemptId
}

for (const stream of ['stable', 'arrival', 'restart']) {
  test('late probe across ' + stream + ' preserves WAL and never resends', async t => {
    const fx = scenario(t)
    const seen = [], ids = []
    let now = T0 + 100
    function boot() {
      const reader = new ExecutionLedger({ dir: fx.dir, clock: () => now })
      return engine({ ...fx, reader }, {
        clock: () => now,
        config: { maxReadbackChecksPerPoll: 1, readbackRetryDelayMs: 10, readbackMaxDelayMs: 20 },
        resolveCallerCorrelation: ({ requestId }) => {
          seen.push(ids.indexOf(requestId))
          return { state: 'never_existed' }
        },
      })
    }
    if (stream !== 'arrival') for (let i = 0; i < 4; i++) ids.push(await lose(fx.writer, i))
    let runner = boot()
    for (let i = 0; i < 8; i++) {
      if (stream === 'arrival') ids.push(await lose(fx.writer, i))
      if (stream === 'restart') runner = boot()
      const before = readFileSync(fx.writer.eventsFile)
      await runner.engine.reconcileOnce()
      assert.deepEqual(readFileSync(fx.writer.eventsFile), before)
      assert.deepEqual(runner.calls.delivers, [])
      assert.deepEqual(runner.calls.errors, [])
      now += 30
    }
    // Reset is a measured limitation. There is no persistent fairness cursor.
    const expected = stream === 'restart' ? Array(8).fill(0)
      : stream === 'arrival' ? [0, 0, 1, 0, 2, 1, 3, 0] : [0, 1, 2, 3, 0, 1, 2, 3]
    t.diagnostic(JSON.stringify({ stream, seen, deliveries: 0 }))
    assert.deepEqual(seen, expected)
  })
}

const fields = [
  ['zero version', { workflowStateVersionAtDispatch: 0 }],
  ['negative version', { workflowStateVersionAtDispatch: -1 }],
  ['fractional version', { workflowStateVersionAtDispatch: 1.5 }],
  ['unsafe version', { workflowStateVersionAtDispatch: 2 ** 53 }],
  ['non-numeric version', { workflowStateVersionAtDispatch: '1' }],
  ['missing Agent', { agentId: undefined }],
  ['invalid Agent', { agentId: '  ' }],
  ['missing session', { sessionId: undefined }],
  ['untyped session', { sessionId: {} }],
  ['blank handle', { reconciliationHandle: ' ' }],
  ['untyped message', { messageId: null }],
]
for (const [label, patch] of fields) {
  test('receipt rejects ' + label + ' before durable write', async t => {
    const fx = scenario(t)
    const { attempt } = await fx.writer.beginAttemptIfAbsent(intent())
    await fx.writer.recordDeliveryStarted({ nodeVisitId: VISIT })
    const before = await snapshot(fx.reader)
    const receipt = { nodeVisitId: VISIT, agentId: AGENT, requestId: attempt.attemptId,
      sessionId: 'main', workflowStateVersionAtDispatch: 7 }
    await assert.rejects(fx.reader.recordRunDelivered({ ...receipt, ...patch }))
    const restarted = new ExecutionLedger({ dir: fx.dir })
    assert.deepEqual(await snapshot(restarted), before)
    // Recover only the same original receipt. A rejected write is not a licence to dispatch.
    await restarted.recordRunDelivered(receipt)
    assert.equal((await fx.reader.snapshotFresh())[0].workflowStateVersionAtDispatch, 7)
  })
}

test('invalid completion retains real delivery_started fence', async t => {
  const fx = scenario(t)
  let invoked = 0
  await assert.rejects(fx.writer.beginAttemptIfAbsent(intent(), (a, { recordDeliveryStarted }) => {
    recordDeliveryStarted()
    invoked++
    return { kind: 'run_delivered', agentId: AGENT, requestId: a.attemptId,
      sessionId: 'main', workflowStateVersionAtDispatch: 0 }
  }))
  const bytes = readFileSync(fx.writer.eventsFile)
  assert(!bytes.includes('"run_delivered"'))
  const reader = new ExecutionLedger({ dir: fx.dir })
  const retry = await reader.beginAttemptIfAbsent(intent(), () => { invoked++ })
  assert.equal(retry.created, false)
  assert.equal((await reader.snapshotFresh())[0].phase, 'delivery_started')
  assert.equal(invoked, 1)
  assert.deepEqual(readFileSync(reader.eventsFile), bytes)
})

test('historical visibility contradicting the active visit cannot settle it', async t => {
  const fx = scenario(t)
  await delivered(fx.writer)
  const runner = engine(fx, {
    readInstanceDetail: async () => {
      const response = detail()
      response.body.visibility = 'historical_participant'
      return response
    },
  })
  const result = await runner.engine.reconcileOnce()
  assert.deepEqual(result.settled, [])
  const [record] = await new ExecutionLedger({ dir: fx.dir }).snapshotFresh()
  assert.equal(record.readback.status, 'pending')
  assert.deepEqual(runner.calls.delivers, [])
})
