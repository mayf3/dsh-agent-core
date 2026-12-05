import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Scheduler } from '../src/scheduler.js'
import { JobStore } from '../src/store.js'

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function fixture(t, concurrency = 1) {
  const dir = await mkdtemp(join(tmpdir(), 'scheduler-fairness-'))
  const clock = { value: 1_000 }
  const store = new JobStore(join(dir, 'jobs.json'), { clock: () => clock.value })
  const calls = []
  let gate = deferred()
  const invoke = request => {
    calls.push(request)
    request.onStart()
    return gate.promise
  }
  invoke.assertRunnable = () => true
  const make = () => new Scheduler({
    store, invoker: invoke, concurrency, nowMs: () => clock.value,
    log: { info() {}, warn() {}, error() {} },
  })
  const ctx = { store, clock, calls, scheduler: make() }
  t.after(async () => {
    gate.resolve({ status: 'ok', summary: 'cleanup' })
    await ctx.scheduler.stop()
    await rm(dir, { recursive: true, force: true })
  })
  await ctx.scheduler.start({ autoStart: false, catchup: false })
  ctx.add = name => ctx.scheduler.createJob({
    name, agentId: 'agent-a',
    schedule: { kind: 'every', everyMs: 100, anchorMs: 1_000 },
    payload: { kind: 'agentTurn', message: name },
    delivery: { mode: 'none' },
  })
  ctx.finish = async (outcome = { status: 'ok', summary: 'done' }) => {
    gate.resolve(outcome)
    await ctx.scheduler.whenIdle()
    await ctx.scheduler.load()
    gate = deferred()
  }
  ctx.batch = async at => {
    clock.value = at
    const before = calls.length
    const admitted = await ctx.scheduler.tick()
    if (admitted === concurrency) {
      assert.equal(await ctx.scheduler.tick(), 0, 'a saturated tick admits no extra occurrence')
    }
    await ctx.finish()
    return calls.slice(before)
  }
  ctx.restart = async at => {
    await ctx.scheduler.stop()
    clock.value = at
    const before = calls.length
    ctx.scheduler = make()
    await ctx.scheduler.start({ autoStart: false, catchup: true })
    await ctx.finish()
    return calls.slice(before)
  }
  return ctx
}

test('saturated sweeps give every continuously due job an admission before front jobs repeat', { timeout: 15_000 }, async t => {
  const ctx = await fixture(t, 2)
  const jobs = []
  for (let n = 0; n < 7; n += 1) jobs.push(await ctx.add(`job-${n}`))
  const firstRound = []
  for (let sweep = 0; sweep < 4; sweep += 1) {
    const batch = await ctx.batch(2_000 + sweep * 5_000)
    assert.equal(batch.length, 2)
    firstRound.push(...batch.map(call => call.jobId))
  }
  assert.equal(new Set(firstRound.slice(0, 7)).size, 7, 'the tail cannot be overtaken by an already served front job')
  assert.deepEqual(new Set(firstRound), new Set(jobs.map(job => job.id)))
  for (const job of jobs) assert.ok(ctx.scheduler.listOccurrences(job.id).length > 0)
})

test('startup catch-up reconstructs fairness from durable admissions across repeated restarts', { timeout: 15_000 }, async t => {
  const ctx = await fixture(t)
  const jobs = [await ctx.add('a'), await ctx.add('b'), await ctx.add('c')]
  const first = await ctx.batch(2_000)
  const second = await ctx.restart(7_000)
  const third = await ctx.restart(12_000)
  assert.deepEqual([...first, ...second, ...third].map(call => call.jobId), jobs.map(job => job.id))
  const records = (await ctx.store.loadDoc({ force: true })).occurrences
  assert.deepEqual(records.map(record => record.kind), ['natural', 'catchup', 'catchup'])
  assert.equal(new Set(records.map(record => record.occurrenceId)).size, 3)
})

for (const mutation of ['disable', 'revision']) {
  test(`fair selection still refuses a ${mutation} change between pre-scan and locked reserve`, { timeout: 15_000 }, async t => {
    const ctx = await fixture(t)
    const [a, b, c] = [await ctx.add('a'), await ctx.add('b'), await ctx.add('c')]
    assert.equal((await ctx.batch(2_000))[0].jobId, a.id)
    const reserve = ctx.scheduler._reserve.bind(ctx.scheduler)
    let changed = false
    let refusal
    ctx.scheduler._reserve = async (candidate, onRejection) => {
      if (!changed && candidate.job.id === b.id) {
        changed = true
        if (mutation === 'disable') await ctx.scheduler.disableJob(b.id)
        else await ctx.scheduler.updateJob(b.id, { payload: { kind: 'agentTurn', message: 'revised-b' } })
      }
      return reserve(candidate, reason => { refusal = reason; onRejection?.(reason) })
    }
    const next = await ctx.batch(7_000)
    assert.equal(changed, true)
    assert.equal(next[0].jobId, c.id, 'a stale oldest candidate cannot block the next eligible job')
    assert.equal(ctx.scheduler.listOccurrences(b.id).length, 0)
    assert.equal(refusal, mutation === 'disable' ? 'job_missing_or_disabled' : 'schedule_revision_changed')
    if (mutation === 'revision') {
      const subsequent = await ctx.batch(12_000)
      assert.equal(subsequent[0].jobId, b.id)
      assert.equal(subsequent[0].message, 'revised-b')
      assert.equal(ctx.scheduler.listOccurrences(b.id)[0].scheduleRevision, 2)
    } else {
      assert.equal((await ctx.scheduler.getJob(b.id)).enabled, false)
    }
  })
}

test('an UNKNOWN front job stays fenced while waiting jobs make progress', { timeout: 15_000 }, async t => {
  const ctx = await fixture(t)
  const [a, b, c] = [await ctx.add('a'), await ctx.add('b'), await ctx.add('c')]
  ctx.clock.value = 2_000
  assert.equal(await ctx.scheduler.tick(), 1)
  await ctx.finish({ status: 'outcome_unknown', error: 'isolated uncertain receipt' })
  assert.equal(ctx.scheduler.isFenced(a.id), true)
  assert.equal((await ctx.batch(7_000))[0].jobId, b.id)
  assert.equal((await ctx.batch(12_000))[0].jobId, c.id)
  assert.equal(ctx.scheduler.listOccurrences(a.id).length, 1)
  assert.equal(ctx.scheduler.listOccurrences(a.id)[0].state, 'outcome_unknown')
  assert.equal(ctx.scheduler.isFenced(a.id), true)
})
