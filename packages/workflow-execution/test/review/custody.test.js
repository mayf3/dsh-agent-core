import test from 'node:test'
import assert from 'node:assert/strict'
import { VISIT, snapshot, advance, delivered, engine, fixture, intent, runEnded } from '../observation-cas/fixture.js'
import { interrupted } from './fixture.mjs'

test('a failed settlement read at the limit retains its verdict through one durable notification', async t => {
  const f = await interrupted(t)
  const { engine, ledger } = f.open()
  const before = await snapshot(ledger)
  await engine.reconcileOnce()
  assert.deepEqual(f.errors, [])
  assert.equal(f.notices.length, 1)
  assert.equal(f.notices[0].lastAttemptId, f.attempt.attemptId)
  assert.equal(f.notices[0].reason, 'ATTEMPTS_EXHAUSTED')
  f.tick(1000)
  const second = f.open()
  await second.engine.pollOnce()
  const after = await snapshot(second.ledger)
  const a = second.ledger.get(VISIT)
  assert.ok(after.bytes.startsWith(before.bytes))
  assert.equal(a.escalation.reason, 'ATTEMPTS_EXHAUSTED')
  assert.equal(a.judgment, 'settle_check_unavailable')
  assert.equal(a.readback.businessOutcome, 'UNKNOWN')
  assert.equal(a.readback.status, 'pending')
  assert.equal(a.generation, 3)
  assert.equal(f.notices.length, 1)
  assert.deepEqual([f.errors, f.deliveries], [[], []])
})

test('a consumed one-shot authorization cannot fund a third run below the cap', async t => {
  const fx = fixture({ maxAttemptsPerVisit: 3 })
  t.after(fx.cleanup)
  const old = await runEnded(fx.writer, await delivered(fx.writer))
  const resumed = await advance(fx.writer, old, { ownerResume: true, terminal: true })
  assert.equal(resumed.generation, 2)
  const prior = await snapshot(fx.reader)
  const notices = []
  const pass = engine(fx, {
    fetchDuePage: async () => ({ ok: true, items: [intent()] }),
    escalateAttemptLimit: async p => { notices.push(p); return { ok: true } },
  })
  const summary = await pass.engine.reconcileOnce()
  assert.deepEqual(summary.review.needsFreshCase, [VISIT])
  await pass.engine.pollOnce()
  assert.deepEqual([notices, pass.calls.delivers, pass.calls.errors], [[], [], []])
  assert.deepEqual(await snapshot(fx.reader), prior)
})
