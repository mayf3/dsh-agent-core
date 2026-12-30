import { registeredProfile } from './assignment-profile.js'
import {
  createExecutionUnrunnableFeedback, isDeterministicUnrunnableError,
} from '../../../scheduler-router/src/execution-unrunnable.js'

import { createHash } from 'node:crypto'

/** Deterministic fresh-session coordinate for a (agentId, requestId) pair —
 *  must match the minting rule used at admission time (MAIN_SESSION_RESET_V1). */
function deriveDeterministicFreshSessionId(agentId, requestId) {
  const digest = createHash('sha256').update(`${agentId}\u0000${requestId}`).digest('hex')
  return `fresh-${digest.slice(0, 32)}`
}

/** Deliver each managed attempt on the existing Router seam. */
export function createWorkflowRunDelivery({ router, workflowExecutionContextAccess, config, log, sessionMode = 'main' }) {
  const feedback = createExecutionUnrunnableFeedback({ ...config, log })
  const profile = registeredProfile(config?.assignmentProfile)
  return async ({ requestId, agentId, message, messageOrigin }, binding) => {
    try {
      const control = { messageOrigin }
      if (binding !== undefined) {
        if (!profile) return { ok: false, code: 'ASSIGNMENT_BINDING_UNAVAILABLE' }
        profile.bind(control, { agentId, requestId }, binding)
      } else if (profile && !profile.excludes(messageOrigin, agentId)) {
        return { ok: false, code: 'ASSIGNMENT_BINDING_UNAVAILABLE' }
      }
      const receipt = await router.deliver({ requestId, agentId, sessionMode, message }, control)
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
        // MAIN_SESSION_RESET_V1: in 'fresh' mode the possibly-running Run is
        // NOT on canonical `main`; fall back to the receipt's own session
        // coordinate, else the deterministic fresh-session derivation (the
        // same rule the admission path used), so reconciliation never
        // points at a session the attempt never used.
        const fallbackSessionId = typeof error?.sessionId === 'string' && error.sessionId !== ''
          ? error.sessionId
          : (sessionMode === 'main' ? 'main' : deriveDeterministicFreshSessionId(agentId, requestId))
        return { ok: true, sessionId: fallbackSessionId, reconciliationHandle: error.reconciliationHandle }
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
