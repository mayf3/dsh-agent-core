import { check, equal, owner, record } from './support.mjs'

export function guardMatrix(modules, oracle) {
  let checks = 0
  for (const row of oracle.guardRows) {
    const value = record({
      state: row.settled ? 'settled' : 'pending',
      terminationEvidence: row.termination === 'absent' ? null : row.termination,
      reapClaim: row.phase === 'none' ? null : { phase: row.phase },
      exitObservedAt: row.exitObserved ? 0 : null,
      recoveryState: row.blocked ? 'blocked' : row.settled ? 'settled' : 'pending_unknown',
      fenceState: row.fence ? 'active' : 'cleared',
      attemptedActions: row.cleanup === 'none' ? [] : [
        { action: 'registry_cleanup', result: row.cleanup === 'succeeded' ? 'blocked' : 'succeeded' },
        { action: 'unrelated_diagnostic', result: 'succeeded' },
        { action: 'registry_cleanup', result: row.cleanup },
      ],
    })
    const store = owner(modules.Store, [value])
    equal(modules.proof(value), row.proof, 'guard-proof-matrix')
    equal(store.markFenceCleared(value.handle), row.changed, 'store-clear-matrix')
    equal(store.requireRecord(value.handle).fenceState !== 'cleared', row.afterFence, 'store-after-fence')
    equal(store.mutations.length, row.changed ? 1 : 0, 'store-reject-before-mutation')
    if (!row.exitObserved) {
      for (const invalid of [undefined, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        equal(modules.proof({ ...value, exitObservedAt: invalid }), row.proof, 'invalid-exit-timestamp')
        checks++
      }
    }
    checks += 4
  }
  equal(modules.proof(null), false, 'absent-record-proof')
  equal(modules.proof(record({ state: 'settled', terminationEvidence: 'unrecognized' })),
    false, 'unrecognized-termination')
  return { rows: oracle.guardRows.length, checks: checks + 2 }
}

function dependencies(store, options = {}) {
  const state = { ensure: 0, events: [] }
  return {
    state,
    deps: {
      reconciliationStore: store,
      registrySnapshot: () => options.registry ?? [],
      lifecycleSlotSnapshot: () => options.slot ?? { state: 'EMPTY' },
      ensureRunning: async agentId => {
        state.ensure++
        if (store.activeFenceForAgent(agentId)) {
          throw Object.assign(new Error('another effective fence remains'), { code: 'EFFECTIVE_FENCE_ACTIVE' })
        }
        return { pid: 1 }
      },
      audit: async event => state.events.push(event.result),
    },
  }
}
async function caught(action) {
  try { await action(); return null } catch (error) { return error.code ?? error.message }
}
export async function operatorCases(modules) {
  const request = { agentId: 'agt_formal', generation: 1 }
  const noProof = [
    record(),
    record({ state: 'settled', terminationEvidence: null }),
    record({ state: 'settled', terminationEvidence: 'child_real_exit', reapClaim: { phase: 'settled' } }),
  ]
  for (const value of noProof) {
    const store = owner(modules.Store, [value])
    const before = structuredClone(store.requireRecord(value.handle))
    const d = dependencies(store)
    equal(await caught(() => modules.recover(request, d.deps)), 'TERMINATION_PROOF_UNAVAILABLE', 'operator-no-proof-code')
    equal(store.requireRecord(value.handle), before, 'operator-no-proof-unchanged')
    equal(store.mutations.length, 0, 'operator-no-proof-before-mutation')
    equal(d.state.ensure, 0, 'operator-no-proof-no-ensure')
  }
  const proven = record({ state: 'settled', terminationEvidence: 'exact_terminal_then_idle',
    lateOutcome: 'late_completed', finalAssistantOutput: { text: '7' }, recoveryState: 'blocked' })
  for (const ownership of [
    { registry: [{ agentId: 'agt_formal', generation: 1, alive: true }] },
    { slot: { state: 'READY', generation: 1 } },
    { slot: { state: 'STARTUP', generation: 1 } },
    { slot: { state: 'REAP', generation: 1 } },
  ]) {
    const store = owner(modules.Store, [proven]); const d = dependencies(store, ownership)
    equal(await caught(() => modules.recover(request, d.deps)), 'LIVE_GENERATION_OWNERSHIP', 'operator-live-owner')
    equal(store.mutations.length, 0, 'operator-live-no-mutation')
    equal(d.state.ensure, 0, 'operator-live-no-ensure')
  }
  {
    const store = owner(modules.Store, [proven]); const d = dependencies(store)
    equal(await caught(() => modules.recover({ ...request, generation: 2 }, d.deps)),
      'RECOVERY_RECORD_NOT_FOUND', 'operator-exact-generation')
    equal(store.mutations.length, 0, 'operator-other-generation-unchanged')
  }
  {
    const store = owner(modules.Store, [proven]); const d = dependencies(store)
    store.getTurnReconciliation = () => ({ snapshot: { ...proven, handle: 'other-handle' } })
    equal(await caught(() => modules.recover(request, d.deps)), 'TERMINATION_PROOF_UNAVAILABLE', 'operator-exact-snapshot')
    equal(store.mutations.length, 0, 'operator-mismatch-before-mutation')
  }
  for (const value of [proven, { ...proven, terminationEvidence: 'child_real_exit',
    reapClaim: { phase: 'settled' }, exitObservedAt: 0 }]) {
    const store = owner(modules.Store, [value]); const d = dependencies(store)
    equal(await caught(() => modules.recover(request, d.deps)), null, 'operator-valid-proof')
    equal(store.requireRecord(value.handle).fenceState, 'cleared', 'operator-cleared-exact')
    equal(store.requireRecord(value.handle).initialOutcome, 'outcome_unknown', 'operator-keeps-initial-unknown')
    equal(store.requireRecord(value.handle).lateOutcome, value.lateOutcome, 'operator-does-not-rewrite-result')
    equal(d.state.ensure, 1, 'operator-ensure-after-cleanup')
    equal(d.state.events, ['fence_cleared', 'spawned'], 'operator-result-order')
  }
  {
    const other = record({ handle: 'formal-h2', processGeneration: 2, recoveryState: 'blocked' })
    const store = owner(modules.Store, [proven, other]); const d = dependencies(store)
    equal(await caught(() => modules.recover(request, d.deps)), 'EFFECTIVE_FENCE_ACTIVE', 'operator-multi-fence-gate')
    equal(store.requireRecord(other.handle), other, 'operator-other-fence-frame')
    equal(store.requireRecord(proven.handle).fenceState, 'cleared', 'operator-target-cleaned')
    check(!d.state.events.includes('spawned'), 'operator-no-spawn-success-claim')
    const before = structuredClone([...store.records])
    const mutations = store.mutations.length
    equal(await caught(() => modules.recover(request, d.deps)), 'RECOVERY_RECORD_NOT_FOUND', 'operator-cleared-retry')
    equal([...store.records], before, 'operator-retry-does-not-invent-proof')
    equal(store.mutations.length, mutations, 'operator-retry-no-mutation')
  }
  return { cases: 13 }
}
