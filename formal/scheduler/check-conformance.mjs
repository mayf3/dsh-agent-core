import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = Object.fromEntries(Array.from({ length: (process.argv.length - 2) / 2 }, (_, i) =>
  [process.argv[2 + i * 2], process.argv[3 + i * 2]]))
for (const key of ['--root', '--vectors', '--slices', '--out']) assert.ok(args[key], `Missing ${key}`)
const root = resolve(args['--root'])
const helperPath = join(root, 'packages/scheduler/src/admission-order.js')
const helperSource = readFileSync(helperPath, 'utf8')
const { orderJobsByLastAdmission: actualOrder } = await import(pathToFileURL(helperPath).href)
const vectors = readFileSync(args['--vectors'], 'utf8').trim().split('\n').map(JSON.parse)
const slices = JSON.parse(readFileSync(args['--slices'], 'utf8'))

function exerciseVectors(order) {
  let comparisons = 0
  for (const vector of vectors) {
    for (const labels of [ ['z-last', 'a-first', 'toString', '__proto__'], ['q3', 'q2', 'q1', 'q0'] ]) {
      const jobs = Object.freeze(Array.from({ length: vector.n }, (_, i) => Object.freeze({ id: labels[i] })))
      const occurrences = Object.freeze(vector.history.map((j, index) => Object.freeze({
        jobId: j < vector.n ? labels[j] : 'removed-definition',
        // Deliberate clock ties/backwards jumps must not affect admission age.
        admittedAt: index % 2 === 0 ? 10_000 : -500,
      })))
      const result = order(jobs, occurrences)
      const ordinals = result.map(job => jobs.indexOf(job))
      assert.deepEqual(ordinals, vector.order)
      assert.equal(ordinals[0] ?? null, vector.oldest)
      assert.deepEqual(jobs.map((_, i) => ordinals.indexOf(i)), vector.ranks)
      // Companion index-scan consistency with Lean keys; the actual helper
      // exposes order only. Its internal loop is source-bound separately.
      const keys = jobs.map(job => {
        let last = 0
        occurrences.forEach((occ, i) => { if (occ.jobId === job.id) last = i + 1 })
        return last
      })
      assert.deepEqual(keys, vector.keys)
      comparisons += 1
    }
  }
  return comparisons
}

const comparisons = exerciseVectors(actualOrder)
const helperMutations = [
  ['recent-first', 'a.last - b.last', 'b.last - a.last'],
  ['reverse-definition-tie', 'a.order - b.order', 'b.order - a.order'],
  ['never-run-last', '?? -1', '?? Infinity'],
  ['first-occurrence-wins', 'lastAdmission.set(occurrence.jobId, index)',
    'if (!lastAdmission.has(occurrence.jobId)) lastAdmission.set(occurrence.jobId, index)'],
  ['wall-clock-age', 'lastAdmission.set(occurrence.jobId, index)',
    'lastAdmission.set(occurrence.jobId, occurrence.admittedAt)'],
]
const mutationResults = []
for (const [name, from, to] of helperMutations) {
  assert.equal(helperSource.split(from).length, 2, `Unique mutation anchor ${name}`)
  const source = helperSource.replace(from, to)
  const { orderJobsByLastAdmission } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}#${name}`)
  let detected = false
  try { exerciseVectors(orderJobsByLastAdmission) } catch (error) {
    if (error.code !== 'ERR_ASSERTION') throw error
    detected = true
  }
  assert.ok(detected, `Executable negative control survived: ${name}`)
  mutationResults.push({ mutation: name, detected })
}

// Execute the exact extracted production methods with in-memory successful
// dependency seams. This verifies ordering/wiring/append, not the store's IO,
// engine lease, due policy, business completion, or external Router behavior.
function compileMethod(source, name, dependencies) {
  return new Function(...Object.keys(dependencies), `return ({${source}}).${name}`)(...Object.values(dependencies))
}
function compileReservation(dependencies) {
  const source = slices.reservation.replace(/^export /, '')
  return new Function(...Object.keys(dependencies), `return (${source})`)(...Object.values(dependencies))
}
function createHarness(concurrency = 2) {
  const jobs = Array.from({ length: 7 }, (_, i) => ({
    id: `job-${i}`, agentId: 'isolated-agent', enabled: true, scheduleRevision: 1,
    payload: { message: `job-${i}` }, schedule: {},
  }))
  const disk = { value: { jobs, occurrences: [], fences: {} } }
  const calls = []
  let now = 1_000
  const naturalCandidate = ({ nowMs }) => ({ due: true, nominal: nowMs })
  const dependencies = {
    orderJobsByLastAdmission: actualOrder,
    hasNonTerminalOccurrence: () => false,
    naturalCandidate,
    retryCandidate: () => null,
    latestPastSlot: () => null,
    recordStaleSupersession: async () => {},
  }
  const reserve = compileReservation({
    ...dependencies,
    AGENT_TURN_SAFETY_TIMEOUT_MS: 3_600_000,
    buildOccurrenceRecord: ({ job, kind, nominalScheduledAt, catchUpOfNominalAt, admittedAt }) => ({
      jobId: job.id, kind, nominalScheduledAt, catchUpOfNominalAt, admittedAt,
      occurrenceId: `${job.id}:${kind}:${nominalScheduledAt ?? catchUpOfNominalAt}`,
      payloadHash: 'controlled-fixture-payload',
    }),
    logicalCoordinates: record => record.occurrenceId,
    findOccurrenceByCoords: (records, id) => records.find(record => record.occurrenceId === id),
    findOccurrenceById: (records, id) => records.find(record => record.occurrenceId === id),
    structuredCollisionError: () => new Error('unexpected isolated collision'),
  })
  const ctx = {
    doc: structuredClone(disk.value), concurrency, _inflight: new Set(), _stopped: false,
    nowMs: () => now,
    store: { mutateDoc: async callback => {
      const latest = structuredClone(disk.value)
      const result = callback(latest)
      disk.value = latest
      return { doc: structuredClone(latest), value: result.value }
    } },
    load: async function () { this.doc = structuredClone(disk.value) },
    _assertEngineLeaseHeld: async () => true,
    _reconcileTrustedOutcomes: async () => {},
    _recordPolicySkip: async () => {}, _recordSlot: async () => {},
    _evidence: async () => {}, _historyWrite: async () => {},
    _admissionIsolation: { recordRefusal: async () => {}, handleFailure: error => { throw error } },
    _slotCursor: { mark() {} }, invoker: { assertRunnable() {} },
    log: { error(error) { throw new Error(error) } },
    _runOccurrence: async function (job, record) {
      calls.push(job.id)
      this._inflight.add(record.occurrenceId)
    },
  }
  ctx._reserve = reserve.bind(ctx)
  return {
    ctx, disk, calls,
    advance: () => { now += 5_000; ctx._inflight.clear() },
    tick: compileMethod(slices.tick, '_tickOnce', dependencies).bind(ctx),
    startup: compileMethod(slices.startup, '_startupCatchup', dependencies).bind(ctx),
  }
}

const wiring = []
for (const mode of ['tick', 'startup']) {
  const harness = createHarness()
  for (let i = 0; i < 4; i += 1) {
    assert.equal(await harness[mode](), 2)
    harness.advance()
  }
  assert.deepEqual(harness.calls.slice(0, 7), Array.from({ length: 7 }, (_, i) => `job-${i}`))
  assert.deepEqual(harness.disk.value.occurrences.map(o => o.jobId), harness.calls)
  wiring.push({ mode, successfulAdmissions: harness.calls.length, firstSevenUnique: true, chronologicalAppend: true })
}
const reserveHarness = createHarness()
const job = reserveHarness.ctx.doc.jobs[0]
const candidate = { kind: 'natural', job, nominalScheduledAt: 1_000 }
assert.equal((await reserveHarness.ctx._reserve(candidate)).deduped, false)
assert.equal((await reserveHarness.ctx._reserve(candidate)).deduped, true)
assert.equal(reserveHarness.disk.value.occurrences.length, 1)
reserveHarness.advance()
reserveHarness.disk.value.jobs[0].enabled = false
assert.equal(await reserveHarness.ctx._reserve({ ...candidate, nominalScheduledAt: 6_000 }), null)
assert.equal(reserveHarness.disk.value.occurrences.length, 1)

// Finite executable prefix of the forall-n Lean newcomer construction.
const growingJobs = [{ id: 'returning-target' }]
const growingHistory = [{ jobId: 'returning-target' }]
const churn = []
for (let n = 0; n < 128; n += 1) {
  const newcomer = { id: `new-${n + 1}` }
  growingJobs.push(newcomer)
  const before = actualOrder(growingJobs, growingHistory)
  assert.equal(before[0], newcomer)
  assert.equal(before.indexOf(growingJobs[0]), 1)
  growingHistory.push({ jobId: newcomer.id })
  const after = actualOrder(growingJobs, growingHistory)
  assert.equal(after.indexOf(growingJobs[0]), 0)
  churn.push({ step: n, population: growingJobs.length, selected: newcomer.id, targetRankBefore: 1, targetRankAfter: 0 })
}
assert.equal(growingHistory.filter(record => record.jobId === 'returning-target').length, 1)
writeFileSync(join(args['--out'], 'newcomer-prefix.json'), JSON.stringify(churn, null, 2) + '\n')
const result = {
  status: 'PASS', vectorsFromLean: vectors.length, comparisons, helperMutations: mutationResults,
  actualSourceMethodChecks: wiring, reservationDedupAndRefusalPreserveLength: true,
  newcomerPrefixSteps: churn.length,
  limitations: 'Bounded executable observations; extracted methods use successful in-memory dependency seams. Not JS semantic refinement, real store durability, exclusive lease verification or wall-clock liveness.',
}
writeFileSync(join(args['--out'], 'conformance.json'), JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result))
