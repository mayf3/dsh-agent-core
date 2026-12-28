import test from 'node:test'
import assert from 'node:assert/strict'
import { VISIT, intent } from '../observation-cas/fixture.js'
import { interrupted } from './fixture.mjs'

function page(s) {
  const nextEligibleAt = '2026-09-09T00:00:0' + s + '.019922Z'
  return Array.from({ length: 100 }, (_, i) => ({
    ...intent(), nodeVisitId: '11111111-2222-3333-4444-000000000000',
    dispatchIntentId: '00000000-1111-2222-3333-' + String(i).padStart(12, '0'), nextEligibleAt,
  }))
}

test('a repeated intent at a new eligibility timestamp does not starve a later review', async t => {
  const f = await interrupted(t)
  const pages = [page(1), page(2), [intent()]]
  const requests = []
  const pass = f.open({ fetchDuePage: async q => {
    requests.push(q)
    return { ok: true, items: pages[requests.length - 1] }
  } })
  for (let i = 0; i < 4; ++i) await pass.engine.reconcileOnce()
  assert.deepEqual(f.errors, [])
  assert.deepEqual(requests, [
    { limit: 100 },
    ...pages.slice(0, 2).map(p => ({
      limit: 100, afterNextEligibleAt: p.at(-1).nextEligibleAt,
      afterDispatchIntentId: p.at(-1).dispatchIntentId,
    })),
  ])
  assert.equal(f.notices.length, 1)
  assert.equal(f.notices[0].nodeVisitId, VISIT)
})

test('a missing intent waits for new evidence after the final empty page', async t => {
  const f = await interrupted(t)
  const replies = [page(1), [], [intent()]]
  let count = 0
  const pass = f.open({ fetchDuePage: async () => ({ ok: true, items: replies[count++] }) })
  for (let i = 0; i < 4; ++i) await pass.engine.reconcileOnce()
  assert.equal(count, 2)
  assert.equal(f.notices.length, 0)
  f.tick(100)
  await pass.engine.reconcileOnce()
  assert.equal(count, 3)
  assert.equal(f.notices.length, 1)
  assert.deepEqual(f.errors, [])
})
