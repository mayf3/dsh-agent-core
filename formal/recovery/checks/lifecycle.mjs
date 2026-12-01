import { EventEmitter } from 'node:events'
import { check, equal, owner, record, projection } from './support.mjs'

function fixture(modules, registrySuccess) {
  const handle = 'formal-h1'
  const other = record({ handle: 'formal-h2', processGeneration: 2, recoveryState: 'blocked' })
  const store = owner(modules.Store, [record(), other])
  const proc = Object.create(modules.Process.prototype)
  const execution = {
    handle, sessionId: 'formal-session', settled: false, unknownMarked: true,
    receiptMessageId: 'formal-message', receiptMessageSeen: false, receiptSeen: false,
    currentTurnNumber: undefined, turnStartObservationSeq: null,
    terminalEvent: null, terminalReason: null, terminalObservationSeq: null,
    idleObservationSeq: null, lastFedSeq: 0, watermarkSeq: 0, replaying: false,
    laterTurnStartSeen: false, streamGapSeen: false, turnDeadlineMono: -1,
    text: '',
    receiptCorrelated() { return this.receiptMessageSeen },
    appendAssistantText(text) { this.text += text },
    hasOutput() { return this.text !== '' },
    outputSnapshot() { return { text: this.text, truncated: false, originalBytes: this.text.length } },
    releaseQueueOwnership() {},
  }
  Object.assign(proc, {
    store, agentId: 'agt_formal', processGeneration: 1, state: 'READY',
    executions: new Map([[handle, execution]]),
    activeUnknownFences: new Map([[handle, { handle }], [other.handle, { handle: other.handle }]]),
    activeUnknownFence: { handle }, status: { 'formal-session': 'running' },
    eventSeq: 0, observationSeq: 0, eventLog: new Map(), inputFrozen: false,
    counters: {}, log: {}, deadlines: { shutdownGraceMs: 100 },
    verifyOwnership: () => true, rejectAllPending() {}, auditBounded() {},
    transition(state) { this.state = state },
    registryIntegration: { casReap: () => ({ state: 'REAP' }), casEmpty: () => registrySuccess },
    // No OS process, timer, signal, tool or prompt is created by this seam.
    shutdown() { this.state = 'DRAINING'; return this.exitPromise },
  })
  const child = Object.assign(new EventEmitter(), {
    pid: 424242, stdin: new EventEmitter(), stdout: new EventEmitter(), stderr: new EventEmitter(),
  })
  proc.attachChild(child) // actual production .once('exit', ...) wiring
  let seq = 0
  function feed(event) {
    seq++
    proc.observationSeq = seq
    proc.feedExecution(execution, event, seq, seq)
  }
  feed({ type: 'user/message', data: { id: 'formal-message' } })
  feed({ type: 'turn/start', data: { turn: 1 } })
  return { proc, execution, store, child, feed, other }
}

export async function lifecycleCases(modules, oracle) {
  for (const row of oracle.lifecycleRows) {
    const fx = fixture(modules, row.registry)
    const { proc, execution, store, child, feed, other } = fx
    let recovery
    if (row.committed) {
      recovery = proc.performUnknownRecovery(execution.handle)
      for (let i = 0; i < 4 && proc.recoveryReapCommittedHandle !== execution.handle; i++) {
        await new Promise(setImmediate)
      }
      equal(proc.recoveryReapCommittedHandle, execution.handle, 'actual-commit-private-flag')
      equal(store.requireRecord(execution.handle).reapClaim.phase, 'shutdown_committed', 'actual-durable-commit')
      equal(proc.releaseFence(execution.handle), false, 'release-refusal-result')
      check(proc.activeUnknownFences.has(execution.handle), 'release-false-retains-local')
    } else {
      store.claimRecovery(execution.handle, { operationId: 'formal-claim', claimantRuntimeEpoch: store.runtimeEpoch })
    }
    if (row.terminalKind !== 0) {
      feed({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '7' }] } } })
      feed({ type: 'turn/end', data: { turn: 1, reason: { kind: row.terminalKind === 2 ? 'error' : 'completed' } } })
    }
    proc.status[execution.sessionId] = 'idle'
    execution.idleObservationSeq = proc.observationSeq + 1
    proc.trySettleExecution(execution, true)
    equal(projection(store, proc, execution.handle), row.before, 'lifecycle-before-real-exit')
    equal(store.requireRecord(other.handle), other, 'lifecycle-other-generation-before')
    child.emit('exit', 0, null) // fake child, real registered callback
    equal(projection(store, proc, execution.handle), row.after, 'lifecycle-after-real-exit')
    equal(store.requireRecord(other.handle), other, 'lifecycle-other-generation-after')
    check(proc.activeUnknownFences.has(other.handle), 'other-local-fence-retained')
    if (row.registry) {
      await proc.exitPromise
      if (recovery) equal((await recovery).status, 'settled_after_exit', 'recovery-resolves-after-exit')
    } else if (row.committed) {
      equal(proc.state, 'DRAINING', 'failed-registry-does-not-exit')
      check(proc.registryCleanupBlocked, 'failed-registry-blocked')
    }
    const value = store.requireRecord(execution.handle)
    const immutable = { outcome: value.lateOutcome, output: structuredClone(value.finalAssistantOutput),
      termination: value.terminationEvidence, exit: value.exitObservedAt }
    const wins = value.attemptedActions.filter(action => action.action === 'settlement').length
    const retry = store.settleLate(execution.handle, {
      lateOutcome: 'late_failed', terminationEvidence: 'child_real_exit',
      finalAssistantOutput: { text: '999' }, exitObserved: true,
    })
    equal(retry.won, false, 'settle-once-rejects-second-winner')
    equal({ outcome: value.lateOutcome, output: value.finalAssistantOutput,
      termination: value.terminationEvidence, exit: value.exitObservedAt }, immutable, 'settle-once-preserves-result')
    equal(value.attemptedActions.filter(action => action.action === 'settlement').length, wins, 'settlement-count-unchanged')
    if (row.committed && row.registry) {
      const actions = value.attemptedActions.map(action => action.action)
      const order = ['exit_wait', 'settlement', 'registry_cleanup', 'fence_cleanup'].map(action => actions.indexOf(action))
      check(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), 'actual-cleanup-order')
    }
  }
  return { oracleScenarios: oracle.lifecycleRows.length, realChildSpawns: 0 }
}
