import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { legacyHistory } from '../../src/workflow-trace-reader/legacy.js'

const input = { workflowInstanceId: randomUUID() }
function example(override = {}) {
  return legacyHistory({
    agentId: 'agt_reader', svcRequest() {}, authorize: () => true,
    query: async ({ args, root, viewer, cursor }) => {
      assert.equal(viewer.audit, false)
      return { ok: true, result: { queryRoot: { root, ...args }, viewer: { scope: 'self', agentId: viewer.agentId },
        reportId: cursor && override.drift ? 'changed' : 'source', totalRecords: 2, gaps: ['missing'],
        timeline: [{ kind: 'attempt_planned', source: 'attempts_ledger', atMs: 10, text: 'private' }],
        nextCursor: cursor ? undefined : 'end' } }
    },
    ...override,
  })
}

test('the old read surface never promotes an authorized count match to proof', async () => {
  const result = await example()(input)
  assert.equal(result.observations.length, 2)
  assert.equal(result.coverage.complete, false)
  assert.equal(result.coverage.denominatorKnown, false)
  assert.ok(!JSON.stringify(result).includes('private'))
  await assert.rejects(example({ drift: true })(input), /CUT_UNSTABLE/)
  let calls = 0
  await assert.rejects(example({ authorize: () => ++calls <= 2 })(input), /NOT_FOUND_OR_DENIED/)
  await assert.rejects(example()({ ...input, audit: true }))
})
