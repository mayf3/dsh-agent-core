import {
  createExecutionUnrunnableFeedback, isDeterministicUnrunnableError,
} from '../../../scheduler-router/src/execution-unrunnable.js'

/** Deliver each managed attempt on the existing Router seam. */
export function createWorkflowRunDelivery({ router, workflowExecutionContextAccess, config, log }) {
  const feedback = createExecutionUnrunnableFeedback({ ...config, log })
  return async ({ requestId, agentId, message, messageOrigin }) => {
    try {
      const receipt = await router.deliver({ requestId, agentId, sessionMode: 'main', message }, { messageOrigin })
      if (
        messageOrigin?.kind === 'workflow_execution'
        && typeof receipt?.turnExecutionId === 'string' && receipt.turnExecutionId !== ''
        && typeof workflowExecutionContextAccess?.noteWorkflowTurn === 'function'
      ) {
        workflowExecutionContextAccess.noteWorkflowTurn({
          turnExecutionId: receipt.turnExecutionId,
          provenance: messageOrigin,
          agentId,
          sessionId: receipt.sessionId,
        })
      }
      return {
        ok: true,
        sessionId: receipt.sessionId,
        // CTR-SCT-006: pass the receipt's native messageId through to the
        // ledger's existing run_delivered field (the receipt carries it;
        // dropping it here was the production seam gap). The outcome_unknown
        // branch below still records NO messageId — an unproven receipt is
        // never fabricated.
        ...(receipt.messageId === undefined ? {} : { messageId: receipt.messageId }),
        ...(receipt.reconciliationHandle === undefined ? {} : { reconciliationHandle: receipt.reconciliationHandle }),
      }
    } catch (error) {
      // Router outcome_unknown means prompt admission is unproven, not
      // proven absent. Its durable reconciliation handle is the only safe
      // way to observe the possibly-running Run; preserve that linkage and
      // let CTR-WAE-006 settle it. WAE always addresses canonical `main`,
      // so the session coordinate remains known even when the receipt was
      // lost. No replay is attempted.
      if ((error?.envelope === 'outcome_unknown' || error?.status === 'outcome_unknown')
        && typeof error?.reconciliationHandle === 'string' && error.reconciliationHandle !== '') {
        return { ok: true, sessionId: 'main', reconciliationHandle: error.reconciliationHandle }
      }
      if (messageOrigin?.kind === 'workflow_execution' && isDeterministicUnrunnableError(error)) {
        // Report only runtime-owned coordinates. The result cannot change
        // the original delivery verdict or authorize a second admission.
        const report = await feedback({ agentId, workflow: messageOrigin }, error)
        if (report) return { ok: false, code: error.code }
      }
      return { ok: false, code: error?.code ?? 'delivery_failed', detail: String(error?.message ?? error).slice(0, 200) }
    }
  }
}
