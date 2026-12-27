// Budget refusal by itself is never a business observation. Real WAL,
// scheduler, continuation and observation consumers with inert peers.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, delivered, advance, runEnded, staleInput, engine, intent, detail, T0 } from '../fixture.js'

async function scenario(t, managed, source) {
  const fx = fixture({ age: 100, maxAttemptsPerVisit: 3 })
  t.after(fx.cleanup)
  let a = await delivered(fx.writer)
  a = await advance(fx.writer, a)
  a = await advance(fx.writer, a)
  if (source === 'persisted') await fx.writer.recordStaleSuperseded(staleInput(a))
  else if (source !== 'active') await runEnded(fx.writer, a)
  const state = { now: 100, read: source, requests: [], actorReads: [] }
  fx.reader.clock = () => T0 + state.now
  fx.reader.resolveManagedAttempt = async () => managed
  const open = () => engine(fx, {
    clock: () => T0 + state.now, config: { retryDelayMs: 30, staleNoProgressThresholdMs: 1000,
      readbackRetryDelayMs: 35, readbackMaxDelayMs: 140 },
    fetchDuePage: async () => ({ ok: true, items: [intent()] }),
    getTurnReconciliation: () => ({ state: source === 'active' ? 'pending' : 'settled' }),
    readOwnerAssistanceResumeEvidence: async () => ({ ok: false }),
    readInstanceDetail: async () => {
      state.actorReads.push(state.now)
      if (state.read === 'missing') return { ok: false, code: 'unavailable' }
      return detail(state.read === 'changed' ? 8 : 7)
    },
    escalateAttemptLimit: async ({ lastAttemptId }) => {
      state.requests.push([state.now, lastAttemptId])
      return { ok: false, code: 'service_unavailable' }
    },
  })
  return { state, open, id: a.attemptId, read: async () => (await fx.reader.snapshotFresh())[0] }
}

for (const managed of [true, false]) {
  for (const fault of ['missing', 'changed']) {
    test('cap cannot bypass mandatory read on ' + fault + ', managed=' + managed, async t => {
      const { state, open, id, read } = await scenario(t, managed, fault)
      const h = open()
      for (const at of [100, 101, 121, 169, 170]) {
        state.now = at
        await h.engine.pollOnce()
        assert.deepEqual(state.requests, [])
        assert.deepEqual(h.calls.delivers, [])
        assert.equal((await read()).readback.status, 'pending')
      }
      await h.engine.stop()
      const r = await read()
      assert.equal(r.generation, 3)
      assert.equal(r.judgment, 'run_ended_no_submission')
      assert.equal(r.attemptId, id)
      assert.equal(r.readback.category, 'version')
      assert.equal(r.escalation, undefined)
      // Reopening may revalidate first. Only a subsequent positive check
      // can spend the escalation. The later attempt stays at generation 3.
      state.now = r.readback.nextCheckAtMs - T0
      state.read = 'stable'
      const restarted = open()
      await restarted.engine.pollOnce()
      assert.equal((await read()).readback.status, 'revalidated')
      assert.deepEqual(state.requests, [])
      state.now++
      await restarted.engine.pollOnce()
      assert.deepEqual(state.requests, [[state.now, id]])
      assert.equal((await read()).generation, 3)
      assert.deepEqual(restarted.calls.delivers, [])
    })
  }
  for (const source of ['stable', 'persisted', 'active']) {
    test('verified cap is used once per pass on ' + source + ', managed=' + managed, async t => {
      const { state, open, id, read } = await scenario(t, managed, source)
      const h = open()
      state.now = 2000
      await h.engine.pollOnce()
      assert.deepEqual(state.requests, [[2000, id]])
      assert.deepEqual(h.calls.delivers, [])
      state.now++
      await h.engine.pollOnce()
      assert.deepEqual(state.requests, [[2000, id], [2001, id]])
      assert.equal((await read()).generation, 3)
    })
  }
}
