// Real persistent attempts. The only fixture seams are remote observations,
// an actor resolver and a test clock. No business target is started.
import { ownerCase } from '../../../test-support/owner-case.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fixture, delivered, runEnded, detail, engine, VISIT, INSTANCE, AGENT, T0 } from '../fixture.js'

async function terminal(t) {
  const fx = fixture({ maxAttemptsPerVisit: 1 })
  t.after(fx.cleanup)
  const prior = await delivered(fx.writer)
  await runEnded(fx.writer,prior)
  const svcCase = ownerCase(7)
  const state = { now: T0 + 100, source: 'ok', reply: 'forbidden', agent: AGENT, calls: [], reads: [] }
  fx.reader.clock = () => state.now
  const open = () => engine(fx,{
    clock: () => state.now, config: {
      retryDelayMs: 30, staleNoProgressThresholdMs: 1000, readbackRetryDelayMs: 35, readbackMaxDelayMs: 140,
    },
    resolvePrincipalToAgent: async () => ({ ok: true, agentId: state.agent }),
    readInstanceDetail: async ({agentId,workflowInstanceId}) => {
      state.reads.push({agentId,workflowInstanceId})
      if (state.source === 'throws') throw Error('injected detail transport error')
      if (state.source === '503') return { ok: false, code: 'service_unavailable' }
      if (state.source === 'moved') return { ok: true, body: {
        visibility: 'historical_participant', detail: { instance: { workflow_instance_id: INSTANCE } },
      } }
      return detail(state.source === 'changed' ? 8 : svcCase.version)
    },
    escalateAttemptLimit: async (payload, authorize) => {
      state.calls.push({ now: state.now, payload })
      return state.reply === 'accepted' ? svcCase.open(authorize) : { ok: false, code: state.reply }
    },
  })
  const read = async () => (await fx.reader.snapshotFresh())[0]
  const bytes = () => readFileSync(fx.reader.eventsFile,'utf8')
  return { state, open, prior, read, bytes }
}

for (const source of ['throws','503','moved','changed']) {
  test('a terminal verification obligation survives a restart: '+source, async t => {
    const { state, open, read, bytes, prior } = await terminal(t)
    const original = bytes()
    state.source = source
    await open().engine.pollOnce()
    const owed = await read()
    assert.equal(owed.readback?.status,'pending')
    assert.equal(owed.readback.category,'version')
    assert.equal(owed.judgment,'run_ended_no_submission')
    assert.equal(owed.attemptId,prior.attemptId)
    assert.equal(owed.readback.nextCheckAtMs,state.now+35)
    assert.ok(bytes().startsWith(original))
    const before = bytes(), count = state.reads.length
    state.source = 'moved'
    state.now += 34
    await open().engine.pollOnce()
    assert.equal(bytes(),before)
    assert.equal(state.reads.length,count)
    state.now++
    await open().engine.pollOnce()
    const final = await read()
    assert.equal(final.state,'SETTLED')
    assert.equal(final.readback.completedByThisRun,false)
    assert.equal(final.readback.businessOutcome,'UNKNOWN')
    assert.equal(final.readback.priorVerdict.judgment,'run_ended_no_submission')
    assert.equal(state.calls.length,0)
    assert.equal(state.reads.length,count+1)
    assert.ok(bytes().startsWith(before))
    assert.equal(bytes().includes('"kind":"stale_superseded"'),false)
    const last = bytes()
    await open().engine.pollOnce()
    assert.equal(bytes(),last)
    assert.equal(state.reads.length,count+1)
  })
}

test('a later read under another principal binding cannot close a visit', async t => {
  const { state, open, read } = await terminal(t)
  state.source = '503'
  await open().engine.pollOnce()
  state.agent = 'agt_different'
  state.source = 'moved'
  state.now += 40
  await open().engine.pollOnce()
  const r = await read()
  assert.equal(r.readback?.status,'pending')
  assert.equal(r.readback.reason,'target_identity_unavailable')
  assert.equal(state.calls.length,0)
  assert.equal(state.reads.length,1)
})

test('same-version revalidation yields a later policy check, never an immediate wake', async t => {
  const { state, open, read } = await terminal(t)
  state.source = '503'
  await open().engine.pollOnce()
  state.source = 'ok'
  state.now += 40
  const h = open()
  await h.engine.pollOnce()
  assert.equal((await read()).readback?.status,'revalidated')
  assert.equal(state.calls.length,0)
  state.reply = 'accepted'
  await h.engine.pollOnce()
  assert.equal(state.calls.length,1)
  assert.equal((await read()).escalation.attemptCount,1)
  assert.deepEqual(h.calls.delivers,[])
})

for (const reply of ['forbidden','scheduler_read_role_required','poller_unconfigured']) {
  test('no per-pass repeated handoff for a negative reply: '+reply, async t => {
    const { state, open, read, bytes, prior } = await terminal(t)
    const h = open()
    const history = bytes()
    state.reply = reply
    for (const d of [0,1,1,5,69,70,71,135,202,209,210,211,349]) {
      state.now = T0 + 100 + d
      await h.engine.pollOnce()
    }
    assert.deepEqual(state.calls.map(x=>x.now-T0-100),[0,70,210])
    assert.equal(bytes(),history)
    state.now++
    state.reply = 'accepted'
    await h.engine.pollOnce()
    await h.engine.pollOnce()
    assert.equal((await read()).escalation.attemptCount,1)
    assert.equal(state.calls.length,4)
    assert.ok(state.calls.every(c=>c.payload.lastAttemptId===prior.attemptId && c.payload.nodeVisitId===VISIT))
    assert.deepEqual(h.calls.delivers,[])
  })
}
