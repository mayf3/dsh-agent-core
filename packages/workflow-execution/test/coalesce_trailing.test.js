// Real engine, real temporary ledger. The first fetch observes an empty
// snapshot BEFORE the second work item becomes visible and the kick arrives.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { ExecutionLedger } from '../src/ledger.js'
import { createWorkflowExecutionEngine } from '../src/engine.js'

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const stamp = '2025-01-01T00:00:00Z'
const due = {
  workflowInstanceId: id(1), nodeVisitId: id(2), dispatchIntentId: id(3), ownerPrincipalId: id(4),
  createdAt: stamp, updatedAt: stamp, nextEligibleAt: stamp,
}
function barrier() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}

function parked(t, { fail, reenter, startup } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'core-poll-'))
  const ledger = new ExecutionLedger({ dir })
  const entered = barrier()
  const unblock = barrier()
  const trace = { fetches: 0, active: 0, max: 0, sends: [], errors: [], warnings: [], checks: 0 }
  const engine = createWorkflowExecutionEngine({
    ledger,
    log: { warn: msg => trace.warnings.push(msg), error: msg => trace.errors.push(msg) },
    async reconcileFailureObservation() {
      if (++trace.checks === 1) {
        if (reenter) trace.nested = engine.pollOnce()
        if (startup) await startup.promise
      }
    },
    async fetchDuePage() {
      trace.max = Math.max(trace.max, ++trace.active)
      try {
        if (++trace.fetches === 1) {
          entered.release()
          await unblock.promise
          if (fail === 'throw') throw new Error('injected exception')
          if (fail === 'reject') return { ok: false, code: 'fixture_unavailable' }
          return { ok: true, items: [] }
        }
        return { ok: true, items: [due] }
      } finally { --trace.active }
    },
    async resolvePrincipalToAgent() { return { ok: true, agentId: 'agt_fixture' } },
    async deliverRun({ requestId }) {
      trace.sends.push(requestId)
      return { ok: true, sessionId: 's-test', reconciliationHandle: 'h-' + requestId }
    },
    getTurnReconciliation: () => ({ state: 'pending' }),
    async readInstanceDetail() {
      return { ok: true, body: { visibility: 'full', detail: {
        instance: { workflow_instance_id: id(1), workflow_state_version: 1, is_terminal: false },
        current_node_visit_id: id(2),
        current_visit: { workflow_instance_id: id(1), node_visit_id: id(2), assignee_principal_id: id(4) },
      } } }
    },
  })
  t.after(async () => {
    unblock.release()
    startup?.release()
    await engine.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  return { engine, trace, ledger, entered: entered.promise, unblock: unblock.release }
}

// Wait for I/O without adding a timer tick, a poll or a second kick source.
async function observe(predicate) {
  const limit = Date.now() + 1500
  while (!predicate() && Date.now() < limit) await turn()
}

for (const fail of ['none', 'reject', 'throw']) {
  test('T3 busy kick schedules one later sweep after ' + fail, async t => {
    const { engine, trace, entered, unblock, ledger } = parked(t, { fail })
    engine.start({ periodic: false, catchup: false })
    assert.deepEqual(engine.kick(), { ok: true, kicked: true })
    await entered
    for (let n = 0; n < 30; ++n) assert.equal(engine.kick().coalesced, true)
    unblock()
    await observe(() => trace.sends.length > 0)
    await engine.stop()
    assert.equal(trace.checks, 2)
    // Two discovery sweeps, plus the mandatory locked dispatch recheck.
    assert.equal(trace.fetches, 3)
    assert.equal(trace.max, 1)
    assert.equal(trace.errors.length, Number(fail === 'throw'))
    assert.equal(trace.warnings.length, Number(fail === 'reject'))
    const attempts = await ledger.snapshotFresh()
    assert.equal(attempts.length, 1)
    assert.deepEqual(trace.sends, [attempts[0].attemptId])
    assert.equal(attempts[0].phase, 'run_delivered')
  })
}

test('T3 direct poll, another direct poll and a kick share a single owner', async t => {
  const { engine, trace, entered, unblock } = parked(t)
  const first = engine.pollOnce()
  await entered
  const next = engine.pollOnce()
  assert.equal(engine.kick().coalesced, true)
  unblock()
  const [a, b] = await Promise.all([first, next])
  assert.equal(a, b)
  await observe(() => trace.sends.length > 0)
  await engine.stop()
  assert.equal(trace.checks, 2)
  assert.equal(trace.fetches, 3)
  assert.equal(trace.max, 1)
})

test('T3 synchronous re-entry observes the original drain before collaborators run', async t => {
  const { engine, trace, entered, unblock } = parked(t, { reenter: true })
  const first = engine.pollOnce()
  await entered
  unblock()
  const [a, b] = await Promise.all([first, trace.nested])
  assert.equal(trace.checks, 1)
  assert.equal(trace.fetches, 1)
  assert.equal(a, b)
})

test('T3 stopping cancels debt, rejects further work and permits an explicit later start', async t => {
  const { engine, trace, entered, unblock } = parked(t)
  engine.kick()
  await entered
  engine.kick()
  let drained = false
  const stopping = engine.stop().then(() => { drained = true })
  await turn()
  assert.equal(drained, false)
  unblock()
  await stopping
  assert.equal(trace.fetches, 1)
  assert.equal(engine.kick().ok, false)
  assert.equal((await engine.pollOnce()).ok, false)
  assert.equal(trace.checks, 1)
  engine.start({ periodic: false, catchup: false })
  assert.equal(engine.kick().kicked, true)
  await observe(() => trace.sends.length > 0)
  await engine.stop()
  assert.equal(trace.sends.length, 1)
})

test('T3 event-only startup reconciliation precedes kicks and is drain-owned', async t => {
  const startup = barrier()
  const { engine, trace, entered, unblock } = parked(t, { startup })
  engine.start({ periodic: false })
  engine.kick()
  await turn()
  assert.equal(trace.checks, 1)
  assert.equal(trace.fetches, 0)
  startup.release()
  await entered
  unblock()
  await engine.stop()
  assert.equal(trace.fetches, 1)
})

test('T3 a stopped armed sweep has no collaborator side effects', async t => {
  const { engine, trace } = parked(t)
  engine.kick()
  await engine.stop()
  assert.deepEqual([trace.checks, trace.fetches], [0, 0])
})

for (const busyKick of [false, true]) {
  test('T3 busy interval ticks do not stack, busy kick owes one sweep: ' + busyKick, async t => {
    const { engine, trace, entered, unblock } = parked(t)
    t.mock.timers.enable({ apis: ['setInterval'] })
    engine.start({ intervalMs: 10, catchup: false })
    t.mock.timers.tick(10)
    await entered
    for (let n = 0; n < 5; ++n) t.mock.timers.tick(10)
    if (busyKick) assert.equal(engine.kick().coalesced, true)
    unblock()
    if (busyKick) await observe(() => trace.sends.length > 0)
    else await turn()
    await engine.stop()
    assert.equal(trace.max, 1)
    assert.equal(trace.checks, busyKick ? 2 : 1)
    assert.equal(trace.sends.length, Number(busyKick))
  })
}

test('T3 stop between catch-up and the armed poll drains startup and cancels the poll', async t => {
  const startup = barrier()
  const { engine, trace } = parked(t, { startup })
  engine.start({ periodic: false })
  await turn()
  assert.equal(trace.checks, 1)
  engine.start({ periodic: false })
  engine.kick()
  let drained = false
  const drain = engine.stop().then(() => { drained = true })
  try {
    await turn()
    assert.equal(drained, false)
    assert.equal(trace.checks, 1)
    assert.equal(trace.fetches, 0)
  } finally {
    startup.release()
  }
  await drain
  assert.deepEqual([trace.checks, trace.fetches], [1, 0])
})
