import test from 'node:test'
import assert from 'node:assert/strict'
import { deliverOccurrence } from '../src/occurrence.js'

test('F5: deliverOccurrence safely returns not-requested when job.delivery is omitted', async () => {
  const ctx = {
    deliver: async () => { throw new Error('should not deliver') },
    log: { warn: () => {} },
  }
  const res1 = await deliverOccurrence.call(ctx, { id: 'job-missing-delivery' }, { state: 'succeeded', summary: 'ok' })
  assert.equal(res1, 'not-requested')
  const res2 = await deliverOccurrence.call(ctx, { id: 'job-empty-delivery', delivery: {} }, { state: 'succeeded', summary: 'ok' })
  assert.equal(res2, 'not-requested')
})
