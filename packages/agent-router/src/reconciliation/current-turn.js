/**
 * A control-plane Turn reference, never a child-supplied session or handle.
 * The durable record supplies the exact Session. It cannot prove liveness:
 * turnExecutionSnapshot falls back to the record after losing the live owner.
 */
export function bindCurrentTurn(router, turnExecutionId, rpc) {
  if (typeof turnExecutionId !== 'string' || !turnExecutionId) return undefined
  try {
    const { snapshot } = router.getTurnReconciliation(turnExecutionId)
    if (!snapshot) return undefined
    const { agentId, processGeneration, sessionId } = snapshot
    if (typeof agentId !== 'string' || !agentId || typeof sessionId !== 'string' || !sessionId
      || !Number.isSafeInteger(processGeneration) || processGeneration < 1) return undefined
    const { entryId } = router.lifecycleSlotSnapshot(agentId)
    if (typeof entryId !== 'string' || !entryId) return undefined

    function isCurrent() {
      try {
        const slot = router.lifecycleSlotSnapshot(agentId)
        if (slot.state !== 'READY' || slot.entryId !== entryId || slot.generation !== processGeneration) return false
        const record = router.getTurnReconciliation(turnExecutionId)
        const current = record.snapshot
        if (record.state !== 'pending' || current?.turnExecutionId !== turnExecutionId
          || current.agentId !== agentId || current.processGeneration !== processGeneration
          || current.sessionId !== sessionId || current.cancelRequested || current.fenceState !== 'armed') return false
        const live = router.turnExecutionSnapshot(turnExecutionId)
        if (live.turnExecutionId !== turnExecutionId || live.agentId !== agentId
          || live.processGeneration !== processGeneration || live.cancelRequested || live.terminationProven
          || !['prompt_sending', 'running'].includes(live.phase)) return false
        return rpc === undefined || (rpc.processGeneration === processGeneration && rpc.sessionId === sessionId
          && rpc.isCurrent() === true)
      } catch {
        return false
      }
    }
    if (isCurrent()) return Object.freeze({ agentId, sessionId, processGeneration, turnExecutionId, isCurrent })
  } catch {
    return undefined
  }
}
