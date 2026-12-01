import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TurnReconciliationStore } from '../../src/reconciliation-store.js'
import { makeFx, prompts, rejectsWith } from './helpers.js'

// A real AgentProcess/parser/store with the existing fake child; no process or
// tool dispatch. This is the post-commit window absent from the pre-commit race.
test('REAP commit then exact terminal+idle retains cleanup responsibility until real exit', { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reap-terminal-cleanup-'))
  const persistenceFile = join(dir, 'recovery.json')
  const store = new TurnReconciliationStore({ runtimeEpoch: 'reap-window', persistenceFile })
  // Complete known-Agent fixture, shared with historical and installed stores.
  store.discriminatorSeq = 1
  store.issuance.set('agt_fx', {
    discriminator: 1, maxIssuedTurnSeq: 0, evictedThroughTurnSeq: 0,
    evictedSparseSeqs: new Set(), evictedThroughGeneration: 0,
    evictedGenerations: new Map(), evictedRanges: [], generations: new Map(),
  })
  const fx = makeFx({ reconciliationStore: store,
    deadlines: { turnTimeoutMs: 200, promptReceiptTimeoutMs: 600, shutdownGraceMs: 2_000 } })
  t.after(async () => {
    if (fx.proc.state !== 'EXITED') fx.childExit(0, null)
    await fx.tick()
    await rm(dir, { recursive: true, force: true })
  })
  let settlements = 0
  store.onTurnReconciled(() => { settlements += 1 })
  await fx.readyNow()
  const turn = fx.proc.turn('main', 'post-commit fixture', {}, 30)
  await fx.tick()
  fx.respondTo('session/prompt', { messageId: 'post-commit-message' })
  fx.emitEvent('main', { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'post-commit-message' }] } })
  fx.emitEvent('main', { type: 'turn/start', data: { turn: 1 } })
  fx.emitEvent('main', { type: 'user/message', data: { id: 'post-commit-message' } })
  const unknown = await rejectsWith(turn, error => assert.equal(error.status, 'outcome_unknown'))
  const handle = unknown.reconciliationHandle
  for (let n = 0; n < 150 && store.getTurnReconciliation(handle).snapshot.reapClaim?.phase !== 'shutdown_committed'; n += 1) {
    await fx.sleep(5)
  }
  assert.equal(store.getTurnReconciliation(handle).snapshot.reapClaim?.phase, 'shutdown_committed')
  assert.equal(fx.proc.state, 'DRAINING')
  assert.equal(fx.counts().gracefulShutdownWriteAttempts, 1)

  fx.emitEvent('main', { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'POST-REAP-WINNER' }] } } })
  fx.emitEvent('main', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  fx.emitStatus('main', 'idle')
  await fx.tick()
  const beforeExit = store.getTurnReconciliation(handle).snapshot
  const localBeforeExit = fx.fence()
  const settlementsBeforeExit = settlements
  const refusedCleanup = fx.proc.releaseFence(handle)
  const localAfterRefusal = fx.fence()

  fx.childExit(0, null)
  await fx.proc.exitPromise
  await fx.tick()
  const afterExit = store.getTurnReconciliation(handle).snapshot
  t.diagnostic(JSON.stringify({ localFenceBeforeExit: localBeforeExit !== false,
    localFenceAfterRefusal: localAfterRefusal !== false, settlementsBeforeExit,
    durableFenceBeforeExit: beforeExit.fenceState, durableFenceAfterExit: afterExit.fenceState,
    exitRecorded: afterExit.exitObservedAt !== null, lateOutcome: afterExit.lateOutcome }))
  assert.equal(localBeforeExit, handle)
  assert.equal(refusedCleanup, false, 'a refused durable cleanup must keep the local fence')
  assert.equal(localAfterRefusal, handle)
  assert.equal(beforeExit.fenceState, 'active')
  assert.equal(beforeExit.exitObservedAt, null)
  assert.equal(settlementsBeforeExit, 0, 'committed REAP follows real exit before final settlement')
  assert.equal(afterExit.initialOutcome, 'outcome_unknown')
  assert.equal(afterExit.lateOutcome, 'late_completed', 'parsed business outcome wins over termination-only fallback')
  assert.equal(afterExit.terminationEvidence, 'child_real_exit')
  assert.notEqual(afterExit.exitObservedAt, null)
  assert.equal(afterExit.fenceState, 'cleared')
  assert.equal(store.readFinalAssistantOutput(handle).text, 'POST-REAP-WINNER')
  assert.equal(settlements, 1)
  assert.equal(fx.fence(), false)
  assert.equal(prompts(fx).length, 1)
  assert.equal(fx.counts().killSignals, 0)
  const actions = afterExit.attemptedActions.map(action => action.action)
  assert.ok(actions.indexOf('exit_wait') < actions.indexOf('settlement'))
  assert.ok(actions.indexOf('settlement') < actions.indexOf('registry_cleanup'))
  assert.ok(actions.indexOf('registry_cleanup') < actions.indexOf('fence_cleanup'))
  const reopened = new TurnReconciliationStore({ runtimeEpoch: 'after-real-exit', persistenceFile })
  assert.equal(reopened.businessAdmissionStatus().ready, true)
  assert.equal(reopened.getTurnReconciliation(handle).snapshot.lateOutcome, 'late_completed')
  assert.equal(reopened.getTurnReconciliation(handle).snapshot.fenceState, 'cleared')
})
