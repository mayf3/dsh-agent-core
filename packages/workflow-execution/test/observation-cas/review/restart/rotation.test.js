import assert from 'node:assert/strict'
import test from 'node:test'
import { attemptIdFor } from '../../../../src/attempt-identity.js'
import { createConfirmationQueue } from '../../../../src/recovery/restart/rotation.js'
import { runEnded } from '../../fixture.js'
import { original } from '../exhausted-turn.mjs'

test('earlier failures and new front arrivals cannot starve a waiting sibling in a stable run', async t => {
  const { fx, attempt } = await original(t, 'ended')
  await runEnded(fx.writer, attempt)
  const [template] = await fx.reader.snapshotFresh()
  function row(i) {
    const a = structuredClone(template)
    a.nodeVisitId = i.toString(16).padStart(8, '0') + a.nodeVisitId.slice(8)
    a.attemptId = a.delivered.requestId = attemptIdFor(a.nodeVisitId, 3)
    a.previousAttemptId = attemptIdFor(a.nodeVisitId, 2)
    return a
  }
  for (const budget of [1, 3, 25]) {
    const rows = Array.from({ length: 77 }, (_, i) => row(i + 1))
    const initial = rows.map(a => a.attemptId)
    const seen = new Map()
    let now = 0, count = 0
    const resume = createConfirmationQueue({
      ledger: fx.reader, clock: () => now, pending: new Set(), transfers: new Map(),
      readbacks: { budget, delayMs: 10, maxDelayMs: 40 }, window: { ready: () => true }, recover: true,
      inspect: async (a, prior) => {
        assert.equal(prior.cold, true)
        count++
        const times = seen.get(a.attemptId) ?? []
        assert.ok(now >= (times.at(-1) ?? -Infinity) + ([0, 10, 20][times.length] ?? 40))
        seen.set(a.attemptId, [...times, now])
      },
    })
    const rounds = Math.ceil(initial.length / budget)
    for (let n = 1; n <= rounds * 3; n++) {
      count = 0
      now += 10
      await Promise.all([resume(rows), resume(rows)])
      assert.ok(count <= budget)
      if (n === rounds) assert.ok(initial.every(k => seen.has(k)))
      rows.unshift(row(1000 + n))
    }
  }
})
