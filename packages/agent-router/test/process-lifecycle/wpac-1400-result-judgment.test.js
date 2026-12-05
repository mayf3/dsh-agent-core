/**
 * WPAC-1400 result-judgment regression suite (#1400 / ZERO-OPS work-package A).
 *
 * Two defect families, both reproduced on the pre-fix base and required green
 * after the fix (RED_GREEN in one permanent file):
 *
 *   D1 terminal-outcome projection — a turn/end whose reason kind is NOT a
 *      business-verifiable completion (`aborted` / `interrupted` / missing)
 *      must never settle a success envelope (`completed` / `late_completed`),
 *      neither from the exact terminal+idle path nor from the child-exit
 *      precedence path, nor from a single post-start idle observation.
 *
 *   D2 write provenance — `onWriteAttempted` is a post-write observer; a
 *      throw after the stdin write call was entered is NOT zero-byte
 *      evidence and must keep `outcome_unknown` (C-004/C-017), while the
 *      true pre-write sync throw stays proven `not_admitted`.
 *
 * Real modules only: the suite drives the production AgentProcess pipeline
 * through helpers/fake-child.js (fake OS child, real parser/correlation/
 * reconciliation store) — no logic mocks.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { makeFx, rejectsWith } from './helpers.js'

/** Hard wrapper so a pre-fix regression cannot hang the suite. */
const hardTimeout = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`hard-timeout: ${label}`)), ms)
    timer.unref?.()
  }),
])

const emitAbortedTurn = (fx, { turn = 1, reason = { kind: 'aborted', reason: { message: 'operator abort' } }, withIdle = true } = {}) => {
  fx.emitEvent('main', { type: 'turn/end', data: { turn, reason } })
  if (withIdle) fx.emitStatus('main', 'idle')
}

// ---------------------------------------------------------------------------
// D1a — fresh execution: non-committal terminal reason must not resolve success
// ---------------------------------------------------------------------------

for (const [label, reason] of [
  ['aborted', { kind: 'aborted', reason: { message: 'operator abort' } }],
  ['interrupted', { kind: 'interrupted' }],
  ['missing-reason', undefined],
]) {
  test(`WPAC-1400-D1a[${label}]: exact turn/end + idle never fabricates completed`, async () => {
    const fx = makeFx({ deadlines: { turnTimeoutMs: 5000, promptReceiptTimeoutMs: 5000 } })
    await fx.readyNow()
    const turn = fx.proc.turn('main', `d1a-${label}`, {}, 5000)
    await fx.tick()
    fx.respondTo('session/prompt', { messageId: 'm-1' })
    await fx.tick()
    fx.emitEvent('main', { type: 'turn/start', data: { turn: 1 } })
    fx.emitEvent('main', { type: 'user/message', data: { id: 'm-1' } })
    emitAbortedTurn(fx, { reason })
    const observed = await hardTimeout(rejectsWith(turn, (error) => {
      assert.equal(error.status, 'outcome_unknown', `${label}: non-committal terminal keeps unknown`)
      assert.notEqual(error.status, 'completed')
    }), 3000, `d1a-${label}`)
    const snapshot = fx.store.getTurnReconciliation(observed.reconciliationHandle).snapshot
    assert.equal(snapshot.lateOutcome, 'terminated_without_outcome', `${label}: late machine keeps no business result`)
    assert.notEqual(snapshot.lateOutcome, 'late_completed')
    assert.equal(fx.fence(), false, 'fence released after late settlement')
  })
}

// ---------------------------------------------------------------------------
// D1b — already-unknown execution: aborted terminal must not late_complete
// ---------------------------------------------------------------------------

test('WPAC-1400-D1b: unknown-then-aborted settles terminated_without_outcome, never late_completed', async () => {
  const fx = makeFx({ deadlines: { turnTimeoutMs: 120, promptReceiptTimeoutMs: 250 } })
  await fx.readyNow()
  const turn = fx.proc.turn('main', 'd1b', {}, 5000)
  await fx.tick()
  fx.respondTo('session/prompt', { messageId: 'm-1' })
  await fx.tick()
  fx.emitEvent('main', { type: 'turn/start', data: { turn: 1 } })
  fx.emitEvent('main', { type: 'user/message', data: { id: 'm-1' } })
  const observed = await rejectsWith(turn, (error) => {
    assert.equal(error.status, 'outcome_unknown', 'deadline passes with no terminal -> unknown first')
  })
  emitAbortedTurn(fx, { turn: 1 })
  await fx.tick()
  await fx.tick()
  const snapshot = fx.store.getTurnReconciliation(observed.reconciliationHandle).snapshot
  assert.equal(snapshot.initialOutcome, 'outcome_unknown')
  assert.equal(snapshot.lateOutcome, 'terminated_without_outcome', 'aborted after unknown is NOT late_completed')
  assert.equal(fx.fence(), false)
})

// ---------------------------------------------------------------------------
// D1c — child-exit precedence: aborted terminal must not late_complete
// ---------------------------------------------------------------------------

test('WPAC-1400-D1c: child exit after aborted terminal settles terminated_without_outcome', async () => {
  const fx = makeFx()
  await fx.readyNow()
  const turn = fx.proc.turn('main', 'd1c', {}, 5000)
  await fx.tick()
  fx.respondTo('session/prompt', { messageId: 'm-1' })
  await fx.tick()
  fx.emitEvent('main', { type: 'turn/start', data: { turn: 1 } })
  fx.emitEvent('main', { type: 'user/message', data: { id: 'm-1' } })
  emitAbortedTurn(fx, { withIdle: false })
  fx.childExit(0, null)
  const observed = await hardTimeout(rejectsWith(turn, (error) => {
    assert.equal(error.status, 'outcome_unknown', 'exit without completable outcome -> unknown visible first')
  }), 3000, 'd1c-reject')
  await fx.proc.exitPromise
  const snapshot = fx.store.getTurnReconciliation(observed.reconciliationHandle).snapshot
  assert.equal(snapshot.lateOutcome, 'terminated_without_outcome', 'exit precedence must not fabricate late_completed')
  assert.equal(snapshot.terminationEvidence, 'child_real_exit')
})

// ---------------------------------------------------------------------------
// D1d — single post-start idle observation alone never fabricates a result
// ---------------------------------------------------------------------------

test('WPAC-1400-D1d: exact_started_then_idle stays terminated_without_outcome (no business result)', async () => {
  const fx = makeFx({ deadlines: { turnTimeoutMs: 120, promptReceiptTimeoutMs: 250 } })
  await fx.readyNow()
  const turn = fx.proc.turn('main', 'd1d', {}, 5000)
  await fx.tick()
  fx.respondTo('session/prompt', { messageId: 'm-1' })
  await fx.tick()
  fx.emitEvent('main', { type: 'turn/start', data: { turn: 1 } })
  fx.emitEvent('main', { type: 'user/message', data: { id: 'm-1' } })
  await rejectsWith(turn, (error) => {
    assert.equal(error.status, 'outcome_unknown')
  })
  fx.emitStatus('main', 'idle')
  await fx.tick()
  await fx.tick()
  await fx.tick()
  const handles = [...fx.store.records.keys()]
  const snapshot = fx.store.getTurnReconciliation(handles[0]).snapshot
  assert.equal(snapshot.lateOutcome, 'terminated_without_outcome', 'single idle observation fabricates nothing')
  assert.notEqual(snapshot.outcome, 'completed', 'no direct business success projection')
})

// ---------------------------------------------------------------------------
// D1e — explicit completions and failures are untouched (mapping guards)
// ---------------------------------------------------------------------------

test('WPAC-1400-D1e: completed still completes; error still fails', async () => {
  const fx = makeFx()
  await fx.readyNow()
  const okTurn = fx.proc.turn('main', 'guard-ok')
  await fx.tick()
  fx.respondTo('session/prompt', { messageId: 'm-ok' })
  await fx.tick()
  fx.completeTurn('main', 'm-ok', 'ALL-GOOD')
  const okEnvelope = await hardTimeout(okTurn, 3000, 'guard-ok')
  assert.equal(okEnvelope.status, 'completed')
  assert.equal(okEnvelope.reply, 'ALL-GOOD')
  assert.equal(fx.store.getTurnReconciliation(okEnvelope.reconciliationHandle).snapshot.outcome, 'completed')

  const fx2 = makeFx({ deadlines: { turnTimeoutMs: 5000, promptReceiptTimeoutMs: 5000 } })
  await fx2.readyNow()
  const badTurn = fx2.proc.turn('main', 'guard-bad', {}, 5000)
  await fx2.tick()
  fx2.respondTo('session/prompt', { messageId: 'm-bad' })
  await fx2.tick()
  fx2.emitEvent('main', { type: 'turn/start', data: { turn: 1 } })
  fx2.emitEvent('main', { type: 'user/message', data: { id: 'm-bad' } })
  fx2.emitEvent('main', { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'PROVIDER_DOWN', message: 'down' } } } })
  fx2.emitStatus('main', 'idle')
  const badObserved = await hardTimeout(rejectsWith(badTurn, (error) => {
    assert.equal(error.status, 'failed')
  }), 3000, 'guard-bad')
  assert.equal(fx2.store.getTurnReconciliation(badObserved.reconciliationHandle).snapshot.outcome, 'failed')
})

// ---------------------------------------------------------------------------
// D2 — post-write observation failure is not zero-byte evidence
// ---------------------------------------------------------------------------

test('WPAC-1400-D2: onWriteAttempted throw after write entered keeps UNKNOWN and leaves the stream alive', async () => {
  const fx = makeFx({ deadlines: { turnTimeoutMs: 5000, promptReceiptTimeoutMs: 5000 } })
  await fx.readyNow()
  const turn = fx.proc.turn('main', 'd2', {}, 5000)
  await fx.tick()
  const handle = [...fx.proc.executions.keys()][0]
  const execution = fx.proc.executions.get(handle)
  assert.ok(execution, 'real in-flight execution from the production pipeline')
  const probe = fx.proc.request('session/prompt', {
    sessionId: 'main',
    contentBlocks: [{ type: 'text', text: 'probe' }],
  }, undefined, {
    execution,
    onWriteAttempted() { throw new Error('hook boom') },
  })
  await hardTimeout(rejectsWith(probe, (error) => {
    assert.equal(error.status, 'outcome_unknown', 'post-write hook failure is admission-unproven')
    assert.equal(error.source, 'post_write_hook_failed')
    assert.notEqual(error.proven, 'zero_byte')
    assert.notEqual(error.status, 'not_admitted')
  }), 3000, 'd2-probe')
  const snapshot = fx.store.getTurnReconciliation(handle).snapshot
  assert.notEqual(snapshot.outcome, 'not_admitted', 'no proven zero-byte settlement')
  assert.notEqual(snapshot.outcome, 'completed')
  // The stream itself was NOT proven broken: the original turn still completes.
  const originalWrite = fx.writes.find((w) => w.method === 'session/prompt' && w.params?.contentBlocks?.[0]?.text === 'd2')
  assert.ok(originalWrite, 'original prompt write captured')
  fx.emit({ id: originalWrite.id, result: { messageId: 'm-t' } })
  await fx.tick()
  fx.completeTurn('main', 'm-t', 'T-REPLY')
  const envelope = await hardTimeout(turn, 3000, 'd2-original')
  assert.equal(envelope.status, 'completed')
  assert.equal(envelope.reply, 'T-REPLY')
})

test('WPAC-1400-D2-guard: pre-write sync throw stays proven zero-byte not_admitted', async () => {
  const fx = makeFx()
  await fx.readyNow()
  fx.child.stdin.syncThrowNext = new Error('EPIPE: sync write throw')
  const turn = fx.proc.turn('main', 'd2-guard', {}, 5000)
  const observed = await rejectsWith(turn, (error) => {
    assert.equal(error.status, 'not_admitted')
    assert.equal(error.proven, 'zero_byte')
  })
  assert.equal(fx.store.getTurnReconciliation(observed.reconciliationHandle).snapshot.outcome, 'not_admitted')
})

test('WPAC-1400-D2-guard: async write-callback error keeps outcome_unknown (partial write)', async () => {
  const fx = makeFx()
  await fx.readyNow()
  fx.child.stdin.callbackErrorNext = new Error('EPIPE: async write failure')
  const turn = fx.proc.turn('main', 'd2-async', {}, 5000)
  const observed = await rejectsWith(turn, (error) => {
    assert.equal(error.status, 'outcome_unknown')
    assert.equal(error.source, 'prompt_write_failed')
  })
  assert.equal(fx.store.getTurnReconciliation(observed.reconciliationHandle).snapshot.initialOutcome, 'outcome_unknown')
})
