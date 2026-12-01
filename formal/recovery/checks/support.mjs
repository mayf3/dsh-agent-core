import assert from 'node:assert/strict'

export function check(value, label) {
  if (!value) throw new Error(`CONFORMANCE:${label}`)
}
export function equal(actual, expected, label) {
  try { assert.deepStrictEqual(actual, expected) }
  catch { throw new Error(`CONFORMANCE:${label}: ${JSON.stringify({ actual, expected })}`) }
}
export function record(overrides = {}) {
  return {
    handle: 'formal-h1', agentId: 'agt_formal', processGeneration: 1,
    runtimeEpoch: 'formal-epoch', state: 'pending', initialOutcome: 'outcome_unknown',
    terminationEvidence: null, exitObservedAt: null, reapClaim: null,
    recoveryState: 'pending_unknown', fenceState: 'active', attemptedActions: [],
    missingEvidence: [], lateOutcome: null, finalAssistantOutput: null,
    reservedMandatoryBytes: 0, ...overrides,
  }
}

// Unchanged production methods; deterministic in-memory transaction/query seam.
// This adapter does not claim fsync, capacity, crash recovery or authentication.
export function owner(Store, input) {
  const store = Object.create(Store.prototype)
  Object.assign(store, {
    records: new Map(input.map(value => [value.handle, structuredClone(value)])),
    runtimeEpoch: 'formal-epoch', listeners: new Set(), mutations: [], audits: [],
    requireRecord(handle) {
      const value = this.records.get(handle)
      if (!value) throw new Error('unknown synthetic handle')
      return value
    },
    mutateRecord(value, mutate) {
      const candidate = structuredClone(value)
      mutate(candidate)
      if (this.rejectMutation) throw new Error('synthetic persistence failure')
      for (const key of Object.keys(value)) delete value[key]
      Object.assign(value, candidate)
      this.mutations.push(value.handle)
    },
    appendAudit(value, entry) { this.audits.push({ handle: value.handle, ...entry }) },
    settledSnapshot(value) { return structuredClone(value) },
    getTurnReconciliation(handle) {
      const value = this.requireRecord(handle)
      return { state: value.state, snapshot: structuredClone(value) }
    },
    unresolvedRecoveryRecords() {
      return [...this.records.values()].filter(value => value.state !== 'settled')
    },
    activeFenceForAgent(agentId) {
      return [...this.records.values()].find(value =>
        value.agentId === agentId && value.fenceState !== 'cleared') ?? null
    },
    updateFinalOutput(handle, output) {
      const value = this.requireRecord(handle)
      if (value.state !== 'settled') value.finalAssistantOutput = structuredClone(output)
    },
  })
  return store
}

export function projection(store, proc, handle) {
  const value = store.requireRecord(handle)
  return {
    settled: value.state === 'settled',
    outcome: value.state === 'settled' ? value.lateOutcome : null,
    finalOutput: value.state === 'settled' ? Number(value.finalAssistantOutput?.text ?? 0) : null,
    exitObserved: Number.isSafeInteger(value.exitObservedAt) && value.exitObservedAt >= 0,
    fence: value.fenceState !== 'cleared',
    localFence: proc.activeUnknownFences.has(handle),
    matcher: proc.executions.has(handle),
    wins: value.attemptedActions.filter(action => action.action === 'settlement').length,
  }
}
