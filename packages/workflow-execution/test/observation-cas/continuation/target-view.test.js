import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fixture, engine, intent, AGENT, VISIT, detail } from '../fixture.js'

const other = 'agt_local_chosen'
for (const first of [AGENT, undefined]) {
  for (const last of ['exact', 'moved', 'missing', 'version']) {
    test('local budget target check ' + (first ?? 'unavailable') + ' to new actor, ' + last, async t => {
      const fx = fixture()
      t.after(fx.cleanup)
      const reads = [], delivery = []
      let selected = false
      const h = engine(fx, {
        fetchDuePage: async () => ({ ok: true, items: [intent()] }),
        resolvePrincipalToAgent: async () => {
          if (selected) return { ok: true, agentId: other }
          selected = true
          return first ? { ok: true, agentId: first } : { ok: false, code: 'unavailable' }
        },
        readInstanceDetail: async ({ agentId }) => {
          reads.push(agentId)
          if (agentId === other) {
            if (last === 'missing') return { ok: false, code: 'unavailable' }
            if (last === 'version') return detail(8)
            if (last === 'moved') {
              const d = detail()
              d.body.detail.current_node_visit_id = intent().dispatchIntentId
              return d
            }
          }
          return detail()
        },
        deliverRun: async req => {
          delivery.push({ agent: req.agentId, reads: [...reads] })
          return { ok: true, reconciliationHandle: 'test', sessionId: 'main' }
        },
      })
      const p = await h.engine.pollOnce()
      assert.deepEqual(reads.slice(0, 3), [first, first, other])
      if (last === 'exact') {
        assert.equal(p.admissions[0].action, 'admitted')
        assert.deepEqual(delivery, [{ agent: other, reads: [first, first, other] }])
      } else {
        assert.equal(p.admissions[0].action, 'blocked')
        assert.deepEqual(delivery, [])
        const [r] = await fx.reader.snapshotFresh()
        assert.equal(r.phase, 'resolution_blocked')
        assert.equal(r.preDeliveryWorkflowStateVersion, 7)
        assert.ok(!readFileSync(fx.reader.eventsFile, 'utf8').includes('delivery_started'))
      }
    })
  }
}

test('explicit recovery cannot use a different actor after verification', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const { attempt: original } = await fx.writer.beginAttemptIfAbsent(intent(),
    async () => ({ kind: 'resolution_blocked', code: 'agent_mapping_missing' }),
    undefined, () => ({ preDeliveryWorkflowStateVersion: 7 }))
  const ids = [AGENT, other]
  const h = engine(fx, {
    fetchDuePage: async () => ({ ok: true, items: [intent()] }),
    resolvePrincipalToAgent: async () => ({ ok: true, agentId: ids.shift() }),
  })
  const answer = await h.engine.recoverAttempt({ nodeVisitId: VISIT, authorityRef: 'LOCAL_TEST_APPROVAL' })
  assert.deepEqual(h.calls.delivers, [])
  assert.deepEqual(ids, [])
  assert.equal(answer.outcome, 'STILL_BLOCKED:recovery_authority_or_target_changed')
  const [r] = await fx.reader.snapshotFresh()
  assert.equal(r.attemptId, original.attemptId)
  assert.equal(r.phase, 'resolution_blocked')
  assert.equal(r.deliveryStartedAtMs, undefined)
})
