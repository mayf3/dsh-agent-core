import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRouterInvoker } from '../src/index.js'
import { JobStore, Scheduler, createFakeInvoker, createJobOp, enableJobOp } from '../../scheduler/src/index.js'
import { cloneDisabledJobOp } from '../../scheduler/src/control.js'

const logicalKey = 'agt_hr-agent:hr-workflow-auto-dispatch'
const legacyId = 'b115cb96-8a4f-49be-9baa-519223022b59'
const rejected = { code: 'HR_POLLING_DISABLED' }
const makeJob = (overrides = {}) => ({
  agentId: 'agt_hr-agent', name: 'renamed', logicalKey,
  schedule: { kind: 'every', everyMs: 60_000, anchorMs: 0 },
  payload: { kind: 'agentTurn', message: 'test fixture' },
  ...overrides,
})

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hr-polling-'))
  const path = join(dir, 'jobs.json')
  const clock = { time: 1_000 }
  const nowMs = () => clock.time
  const keys = ['WORKFLOW_TIMER_ESCALATION_ENABLED', 'WORKFLOW_HR_POLLING_JOB_IDS']
  const original = keys.map(key => process.env[key])
  for (const key of keys) delete process.env[key]
  const engines = []
  t.after(async () => {
    keys.forEach((key, i) => {
      if (original[i] === undefined) delete process.env[key]
      else process.env[key] = original[i]
    })
    for (const engine of engines) await engine.stop()
    await rm(dir, { recursive: true, force: true })
  })
  function create(options = {}, engineOptions = {}) {
    const store = new JobStore(path, { clock: nowMs, ...options })
    const invoker = createFakeInvoker()
    const engine = new Scheduler({ store, invoker, nowMs, ...engineOptions })
    engines.push(engine)
    return { engine, invoker, store }
  }
  return { create, clock }
}

test('Phase 1 allows legacy registration, Phase 2 blocks restore and ticks, config rollback keeps the definition', async t => {
  const { create, clock } = await fixture(t)
  const initial = create()
  const poll = await initial.engine.createJob(makeJob())
  assert.equal(poll.enabled, true)
  await initial.engine.stop()

  process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = 'true'
  clock.time = 121_000
  const pilot = create()
  await pilot.engine.start({ autoStart: false })
  assert.equal((await pilot.engine.getJob(poll.id)).enabled, false)
  assert.equal((await pilot.engine.getJob(poll.id)).nextRunAtMs, undefined)
  clock.time += 60_000
  assert.equal(await pilot.engine.tick(), 0)
  assert.equal(pilot.invoker.calls.length, 0)
  const snapshot = await pilot.store.loadDoc({ force: true })
  assert.equal(snapshot.jobs[0].enabled, true)
  assert.equal(snapshot.jobs[0].scheduleRevision, poll.scheduleRevision)
  assert.deepEqual(snapshot.occurrences, [])
  await pilot.engine.stop()

  process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = 'false'
  const rollback = create()
  await rollback.engine.start({ autoStart: false })
  await rollback.engine.whenIdle()
  assert.deepEqual(rollback.invoker.calls.map(call => call.jobId), [poll.id])
})

test('event mode rejects register, enable, re-key and clone without affecting unrelated HR work', async t => {
  const { create, clock } = await fixture(t)
  const seed = create()
  const old = await seed.engine.createJob(makeJob({ enabled: false }))
  const { engine, store, invoker } = create({ workflowTimerEscalationEnabled: true })
  await engine.start({ autoStart: false })
  await assert.rejects(engine.createJob(makeJob({ logicalKey: 'agt_hr-agent:hr-workflow-dispatcher-v7' })), rejected)
  await assert.rejects(createJobOp(store, makeJob({ id: legacyId, logicalKey: undefined })), rejected)
  const original = await store.load({ force: true })
  await assert.rejects(store.persist([...original, { ...original[0], id: legacyId, logicalKey: undefined }]), rejected)
  await assert.rejects(store.persist([{ ...original[0], enabled: true }]), rejected)
  assert.deepEqual(await store.load({ force: true }), original)
  await assert.rejects(engine.enableJob(old.id), rejected)
  await assert.rejects(enableJobOp(store, old.id), rejected)
  await assert.rejects(engine.updateJob(old.id, { enabled: true }), rejected)
  await assert.rejects(engine.updateJob(old.id, { logicalKey: 'other' }), rejected)
  await assert.rejects(cloneDisabledJobOp(store, {
    sourceJobId: old.id, expectedRevision: old, cloneInput: makeJob({ logicalKey: 'other' }),
  }), rejected)
  const normal = await engine.createJob(makeJob({ logicalKey: 'agt_hr-agent:other', name: logicalKey }))
  await assert.rejects(engine.updateJob(normal.id, { logicalKey }), rejected)
  const once = await engine.submitOneShot({ agentId: 'agt_hr-agent', name: 'case follow-up', message: 'one', at: new Date(55_000).toISOString() })
  clock.time = 61_000
  assert.equal(await engine.tick(), 2)
  await engine.whenIdle()
  assert.deepEqual(invoker.calls.map(call => call.jobId).sort(), [normal.id, once.id].sort())
  assert.equal((await engine.getJob(old.id)).enabled, false)
})

test('domain-specific job IDs are exact and gated, including the locked admission recheck', async t => {
  const { create, clock } = await fixture(t)
  process.env.WORKFLOW_HR_POLLING_JOB_IDS = 'tenant-1, tenant-2'
  const seed = create()
  const poll = await seed.engine.createJob(makeJob({ id: 'tenant-2', logicalKey: undefined }))
  const { engine, invoker } = create({ workflowTimerEscalationEnabled: true })
  await engine.start({ autoStart: false, catchup: false })
  await assert.rejects(engine.createJob(makeJob({ id: 'tenant-1', logicalKey: undefined })), rejected)
  await engine.createJob(makeJob({ id: 'tenant-12', logicalKey: undefined }))
  clock.time = 61_000
  let reason
  const reserved = await engine._reserve({ kind: 'natural', job: poll, nominalScheduledAt: 60_000 }, value => { reason = value })
  assert.equal(reserved, null)
  assert.equal(reason, 'hr_polling_disabled')
  assert.equal(await engine.tick(), 1)
  await engine.whenIdle()
  assert.deepEqual(invoker.calls.map(call => call.jobId), ['tenant-12'])
})

test('locked HR policy uses the latest definition and preserves prior reservations on replay', async t => {
  const { create, clock } = await fixture(t)
  const writer = create()
  const job = await writer.engine.createJob(makeJob({ logicalKey: 'ordinary' }))
  const { engine, store } = create({}, {
    workflowTimerEscalationEnabled: true,
    nowMs() { return this.store.clock() },
  })
  await engine.start({ autoStart: false, catchup: false })
  clock.time = 61_000
  const candidate = { kind: 'natural', job, nominalScheduledAt: 60_000 }
  // A different writer re-keys the selected job without a schedule revision bump.
  await writer.engine.updateJob(job.id, { logicalKey })
  let reason
  assert.equal(await engine._reserve(candidate, value => { reason = value }), null)
  assert.equal(reason, 'hr_polling_disabled')
  assert.deepEqual((await store.loadDoc({ force: true })).occurrences, [])

  await writer.engine.updateJob(job.id, { logicalKey: 'ordinary' })
  const first = await engine._reserve(candidate)
  assert.equal(first.deduped, false)
  await writer.engine.updateJob(job.id, { logicalKey })
  const replay = await engine._reserve(candidate)
  assert.equal(replay.deduped, true)
  assert.equal(replay.record.occurrenceId, first.record.occurrenceId)
  assert.equal((await engine.getJob(job.id)).enabled, false)
  const durable = await store.loadDoc({ force: true })
  assert.equal(durable.jobs[0].enabled, true)
  assert.equal(durable.occurrences.length, 1)
})

test('compatibility writes cannot unmask an existing poller by re-keying its generated ID', async t => {
  const { create } = await fixture(t)
  const seed = create()
  const old = await seed.engine.createJob(makeJob())
  const { store, engine } = create({ workflowTimerEscalationEnabled: true })
  const [poll] = await store.load({ force: true })
  assert.equal(poll.id, old.id)
  for (const enabled of [true, false]) {
    await assert.rejects(store.persist([{ ...poll, logicalKey: 'agt_hr-agent:other', enabled }]), rejected)
  }
  assert.deepEqual(await store.load({ force: true }), [poll])
  await engine.disableJob(old.id)
  assert.equal((await store.load({ force: true }))[0].enabled, false)
  await engine.deleteJob(old.id)
  assert.deepEqual(await store.load({ force: true }), [])
})

test('scheduler-router blocks a direct legacy poll before dispatch and allows config rollback', async () => {
  let turns = 0
  const router = { async runTurnWithRouteChain() { turns += 1; return { reply: 'ok' } } }
  const request = { agentId: 'agt_hr-agent', sessionId: 'test', message: 'test', requestId: 'poll-rollback' }
  const on = createRouterInvoker(router, { workflowTimerEscalationEnabled: true })
  for (const identity of [{ logicalKey }, { jobId: legacyId }, { job: makeJob() }]) {
    const result = await on({ ...request, ...identity })
    assert.equal(result.status, 'error')
    assert.equal(result.started, false)
    assert.equal(result.code, 'HR_POLLING_DISABLED')
  }
  assert.equal(turns, 0)
  const off = createRouterInvoker(router, { workflowTimerEscalationEnabled: false })
  assert.equal((await off({ ...request, logicalKey })).status, 'ok')
  assert.equal(turns, 1)
})
