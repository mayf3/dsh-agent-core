// WEC V5. One real ledger, restarted readers, native admission and WAL.
// The scripted Oracle stands in for a fixed Svc authority and Router result.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fixture, engine, intent, detail, ownerEvidence, runEnded, AGENT, VISIT, T0 } from '../fixture.js'

async function prepare(t, { sample = 7, plan = 7 } = {}) {
  const fx = fixture()
  t.after(fx.cleanup)
  const { attempt } = await fx.writer.beginAttemptIfAbsent(intent(), async (a, { recordDeliveryStarted }) => {
    recordDeliveryStarted()
    return { kind: 'run_delivered', agentId: AGENT, requestId: a.attemptId, sessionId: 'main',
      reconciliationHandle: 'original', workflowStateVersionAtDispatch: sample }
  }, () => true, async () => ({ preDeliveryWorkflowStateVersion: plan }))
  await runEnded(fx.writer, attempt)
  const state = { version: sample, activeCase: true, evidence: true, fence: 'cleared', recovery: 'settled' }
  const make = () => engine(fx, {
    clock: () => T0 + 100,
    fetchDuePage: async () => ({ ok: true, items: state.activeCase ? [] : [intent()] }),
    readInstanceDetail: async () => detail(state.version),
    readOwnerAssistanceResumeEvidence: async () => ({ ok: true, evidence: state.evidence ? ownerEvidence() : null }),
    getTurnReconciliation: () => ({ state: 'settled',
      snapshot: { state: 'settled', fenceState: state.fence, recoveryState: state.recovery } }),
  })
  const events = () => readFileSync(fx.writer.eventsFile, 'utf8').trim().split('\n').map(JSON.parse)
  const current = async () => (await fx.reader.snapshotFresh())[0]
  return { state, make, events, current, fx }
}

for (const evidence of [true,false]) {
  test('case opens before dispatch sample; resolved with permit='+evidence, async t => {
    const h = await prepare(t,{ sample: 10 })
    await h.make().engine.pollOnce()
    assert.equal(h.events().filter(e => e.kind === 'stale_superseded').length, 0)
    const first = await h.current()
    assert.equal(first.state,'NEEDS_REVIEW')
    assert.equal(first.judgment,'run_ended_no_submission')
    assert.equal(first.readback?.status,'pending')
    assert.equal(first.workflowStateVersionAtDispatch,10)
    Object.assign(h.state,{ activeCase: false, version: 12, evidence })
    const fresh = h.make()
    await fresh.engine.pollOnce()
    assert.equal(fresh.calls.delivers.length, evidence ? 1 : 0)
    const after = await h.current()
    assert.equal(after.generation,evidence ? 2 : 1)
    if (evidence) {
      assert.equal(after.retryReason,'owner_assistance_resolved')
      assert.equal(after.assistanceResume.assistanceCaseId,ownerEvidence().assistanceCaseId)
    }
    assert.equal(h.events().filter(e => e.kind === 'stale_superseded').length, 0)
  })
}

for (const [field, blocked] of [['fence','active'],['recovery','recovering'],['fence','unrecognized']]) {
  test('unready prior '+field+' does not spend the Owner permit: '+blocked, async t => {
    const h = await prepare(t)
    Object.assign(h.state,{ activeCase: false, version: 12, [field]: blocked })
    const first = h.make()
    await first.engine.pollOnce()
    assert.equal(first.calls.delivers.length,0)
    assert.equal(h.events().filter(e => e.kind === 'attempt_planned').length,1)
    assert.equal((await h.current()).generation,1)
    Object.assign(h.state,{ fence:'cleared', recovery:'settled' })
    const fresh = h.make()
    await fresh.engine.pollOnce()
    assert.equal(fresh.calls.delivers.length,1)
    assert.equal((await h.current()).generation,2)
    assert.equal((await h.current()).retryReason,'owner_assistance_resolved')
  })
}

for (const version of [7,8,6]) {
  test('a stale marker bound to version 7 is consumed at version '+version+' only if equal', async t => {
    const h = await prepare(t)
    await h.make().engine.reconcileOnce()
    const stale = await h.current()
    assert.equal(stale.observedWorkflowStateVersion,7)
    assert.equal(stale.judgment,'stale_no_progress')
    const before = h.events()
    Object.assign(h.state,{ activeCase: false, version })
    const fresh = h.make()
    await fresh.engine.pollOnce()
    assert.equal(fresh.calls.delivers.length,version === 7 ? 1 : 0)
    if (version !== 7) assert.deepEqual(h.events(),before)
    else assert.equal((await h.current()).retryReason,'stale_no_progress')
  })
}
