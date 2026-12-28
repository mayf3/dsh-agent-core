/**
 * @agent-core/agent-router/src/reconciliation/state-machine.js — the
 * settle-once and recovery state machine of AGENT_PROCESS_LIFECYCLE_HARDENING_V3
 * (C-017 direct/late settlement and C-019/C-024/C-025 recovery state).
 *
 * These methods compose onto TurnReconciliationStore.prototype (store.js);
 * they operate on the store's own record fields through `this` and stay the
 * SINGLE settlement authority — the AgentProcess local matcher is bounded
 * working state only, never a second truth source.
 */

import { RECONCILIATION_CAPS } from './capacity.js'

/** The mutually exclusive late outcomes (C-017). */
export const LATE_OUTCOMES = Object.freeze(['late_completed', 'late_failed', 'terminated_without_outcome'])
/** Direct (in-deadline) terminal outcomes (C-010 closed envelope). */
export const DIRECT_OUTCOMES = Object.freeze(['completed', 'failed', 'not_admitted'])
/** The trusted termination evidence types (C-015). */
export const TERMINATION_EVIDENCE_TYPES = Object.freeze([
  'exact_terminal_then_idle',
  'exact_started_then_idle',
  'exact_queued_removal',
  'child_real_exit',
  'cancellation_ack',
  'restart_quiescence_proven',
])

/** Exact historical writer defect, recognized without repairing durable facts. */
export function isLegacyUnprovenFenceClear(record) {
  if (record.fenceState !== 'cleared' || record.initialOutcome !== 'outcome_unknown') return false
  const queryState = record.queryState ?? record.state
  const recoveryState = record.queryState === undefined ? record.recoveryState : record.state
  return queryState === 'pending' && recoveryState === 'blocked'
    && record.exitObservedAt === null && record.terminationEvidence === null
    && record.settlementResult === null
}

export const settlementMethods = {
  // ------------------------------------------------------ record lifecycle

  requireRecord(handle) {
    const record = this.records.get(handle)
    if (record === undefined) throw new Error(`reconciliation: unknown handle ${JSON.stringify(handle)}`)
    return record
  },

  /** Pre-write authoritative visibility (C-010: record exists before prompt bytes). */
  markAdmitted(handle, { eventWatermarkSeq, promptRequestId, deadlineAtWallMs }) {
    const record = this.requireRecord(handle)
    this.mutateRecord(record, (candidate) => {
      candidate.admitted = true
      candidate.eventWatermarkSeq = eventWatermarkSeq ?? null
      candidate.promptRequestId = promptRequestId ?? null
      candidate.deadlineAtWallMs = deadlineAtWallMs ?? null
      candidate.hardDeadlineAt = deadlineAtWallMs ?? null
    })
  },

  markPromptWriteAttempted(handle) {
    const record = this.requireRecord(handle)
    this.mutateRecord(record, candidate => { candidate.promptWriteAttempted = true })
  },

  markPromptReceipt(handle, { messageId }) {
    const record = this.requireRecord(handle)
    this.mutateRecord(record, candidate => { candidate.messageId = messageId ?? null })
  },

  markCancelRequested(handle) {
    const record = this.requireRecord(handle)
    if (record.cancelRequested) return
    this.mutateRecord(record, (candidate) => {
      candidate.cancelRequested = true
      candidate.cancelRequestedAtWallMs = Date.now()
    })
  },

  /**
   * Incremental final-assistant-output capture (C-018 + BOUNDED rule 10):
   * the caller (AgentProcess matcher) owns UTF-8-safe tail truncation and
   * pushes the bounded tail here; the store is the authoritative copy.
   */
  updateFinalOutput(handle, output) {
    const record = this.requireRecord(handle)
    this.mutateRecord(record, (candidate) => {
      candidate.finalAssistantOutput = output === null || output === undefined ? null : {
        text: String(output.text ?? ''),
        truncated: output.truncated === true,
        originalBytes: output.originalBytes ?? Buffer.byteLength(String(output.text ?? ''), 'utf8'),
      }
      if (candidate.finalAssistantOutput?.text !== '') {
        candidate.reservedMandatoryBytes = Math.min(candidate.reservedMandatoryBytes ?? 0, 2048)
      }
    })
  },

  /** Trim optional evidence before an authoritative mutation can exceed byte caps. */

  appendAudit(record, entry) {
    const bounded = {
      kind: entry.kind,
      evidenceType: entry.evidenceType ?? null,
      observedAtWallMs: Date.now(),
    }
    this.mutateRecord(record, (candidate) => {
      candidate.audit.push(bounded)
      while (candidate.audit.length > RECONCILIATION_CAPS.MAX_RECONCILIATION_AUDIT_ENTRIES_PER_RECORD
          || Buffer.byteLength(JSON.stringify(candidate.audit), 'utf8') > RECONCILIATION_CAPS.MAX_RECONCILIATION_AUDIT_BYTES_PER_RECORD) {
        candidate.audit.shift()
        candidate.auditDroppedCount = (candidate.auditDroppedCount ?? 0) + 1
      }
    })
  },


  recordRecoveryAction(handle, { action, result, reasonCode }) {
    const record = this.requireRecord(handle)
    this.mutateRecord(record, (candidate) => {
      candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
        action,
        result,
        observedAtWallMs: Date.now(),
        reasonCode,
      }].slice(-32)
    })
    return true
  },

  claimRecovery(handle, { operationId, claimantRuntimeEpoch }) {
    const record = this.requireRecord(handle)
    if (record.state === 'settled') return { won: false, reason: 'already_settled', claim: record.reapClaim }
    if (record.initialOutcome !== 'outcome_unknown') return { won: false, reason: 'not_outcome_unknown', claim: null }
    if (record.reapClaim !== null && record.reapClaim !== undefined) {
      const sameRuntimeClaim = record.reapClaim.phase === 'claimed'
        && record.reapClaim.claimantRuntimeEpoch === claimantRuntimeEpoch
      return {
        won: false,
        reason: sameRuntimeClaim ? 'joined' : `claim_${record.reapClaim.phase}`,
        claim: { ...record.reapClaim },
      }
    }
    const claimedAt = Date.now()
    this.mutateRecord(record, (candidate) => {
      candidate.recoveryState = 'recovery_claimed'
      candidate.reapClaim = {
        operationId, claimantRuntimeEpoch, claimedAt, phase: 'claimed',
        runtimeEpoch: candidate.runtimeEpoch,
        agentId: candidate.agentId,
        processGeneration: candidate.processGeneration,
        turnExecutionId: candidate.handle,
        reconciliationHandle: candidate.handle,
      }
      candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
        action: 'reap_claim', result: 'succeeded', observedAtWallMs: claimedAt, reasonCode: 'hard_deadline_reached',
      }].slice(-32)
      candidate.nextSafeAction = 'await_late_evidence'
    })
    return { won: true, claim: { ...record.reapClaim } }
  },

  cancelRecoveryClaim(handle, reasonCode = 'late_evidence_won') {
    const record = this.requireRecord(handle)
    if (record.reapClaim === null || record.reapClaim === undefined
        || record.reapClaim.phase === 'canceled_by_settlement') return false
    if (record.reapClaim.phase !== 'claimed') return false
    this.mutateRecord(record, (candidate) => {
      candidate.reapClaim = { ...candidate.reapClaim, phase: 'canceled_by_settlement' }
      candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
        action: 'ownership_check', result: 'blocked', observedAtWallMs: Date.now(), reasonCode,
      }].slice(-32)
      candidate.recoveryState = candidate.state === 'settled' ? 'settled' : 'pending_unknown'
    })
    return true
  },

  commitRecoveryShutdown(handle) {
    const record = this.requireRecord(handle)
    if (record.state === 'settled' || record.reapClaim?.phase !== 'claimed') return false
    this.mutateRecord(record, (candidate) => {
      candidate.reapClaim = { ...candidate.reapClaim, phase: 'shutdown_committed' }
      candidate.recoveryState = 'shutdown_requested'
      candidate.shutdownRequestedAt = Date.now()
      candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
        action: 'graceful_shutdown', result: 'started', observedAtWallMs: candidate.shutdownRequestedAt, reasonCode: 'exact_generation_reap',
      }].slice(-32)
      candidate.nextSafeAction = 'await_real_exit'
    })
    return true
  },

  abortRecoveryShutdown(handle, reasonCode) {
    const record = this.requireRecord(handle)
    if (record.state === 'settled' || record.reapClaim?.phase !== 'shutdown_committed') return false
    this.mutateRecord(record, (candidate) => {
      candidate.reapClaim = { ...candidate.reapClaim, phase: 'blocked' }
      candidate.recoveryState = 'blocked'
      candidate.shutdownRequestedAt = null
      candidate.failureReason = reasonCode
      candidate.missingEvidence = ['live_generation_ownership']
      candidate.nextSafeAction = 'reestablish_exact_ownership'
      candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
        action: 'ownership_check', result: 'blocked', observedAtWallMs: Date.now(), reasonCode,
      }].slice(-32)
    })
    return true
  },

  markRecoveryBlocked(handle, missingEvidence, reasonCode) {
    const record = this.requireRecord(handle)
    // Startup preserves the historical facts; admission projects quarantine.
    if (isLegacyUnprovenFenceClear(record)) return false
    if (record.state === 'settled') return false
    this.mutateRecord(record, (candidate) => {
      candidate.recoveryState = 'blocked'
      candidate.missingEvidence = [...new Set(missingEvidence)]
      candidate.failureReason = reasonCode
      candidate.nextSafeAction = candidate.reapClaim?.phase === 'shutdown_committed'
        ? 'await_real_exit'
        : missingEvidence.includes('live_generation_ownership')
          ? 'reestablish_exact_ownership' : 'await_late_evidence'
      candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
        action: 'ownership_check', result: 'blocked', observedAtWallMs: Date.now(), reasonCode,
      }].slice(-32)
      if (candidate.reapClaim?.phase === 'claimed') {
        candidate.reapClaim = { ...candidate.reapClaim, phase: 'blocked' }
      }
    })
    return true
  },

  markExitObserved(handle) {
    const record = this.requireRecord(handle)
    if (record.state === 'settled' || record.exitObservedAt !== null) return false
    this.mutateRecord(record, (candidate) => {
      candidate.exitObservedAt = Date.now()
      candidate.recoveryState = 'exit_observed'
      candidate.missingEvidence = candidate.missingEvidence.filter(value => value !== 'child_real_exit')
      if (candidate.reapClaim !== null && candidate.reapClaim !== undefined) {
        candidate.reapClaim = { ...candidate.reapClaim, phase: 'exit_observed' }
      }
      candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
        action: 'exit_wait', result: 'succeeded', observedAtWallMs: candidate.exitObservedAt, reasonCode: 'child_real_exit',
      }].slice(-32)
    })
    return true
  },

  markFenceCleared(handle) {
    const record = this.requireRecord(handle)
    // EMPTY/ownership loss and a previous bad clear are never proof. Throw
    // before the idempotent return so releaseFence retains its local fence.
    if (record.state !== 'settled'
        || ![...DIRECT_OUTCOMES, ...LATE_OUTCOMES].includes(record.settlementResult)
        || !TERMINATION_EVIDENCE_TYPES.includes(record.terminationEvidence)) {
      throw Object.assign(new Error('fence cleanup requires exact settlement and termination evidence'), {
        code: 'RECONCILIATION_FENCE_CLEAR_UNPROVEN',
      })
    }
    if (record.fenceState === 'cleared') return false
    this.mutateRecord(record, (candidate) => {
      candidate.fenceState = 'cleared'
      if (candidate.state === 'settled') candidate.nextSafeAction = 'send_new_request_after_reopened'
      candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
        action: 'fence_cleanup', result: 'succeeded', observedAtWallMs: Date.now(), reasonCode: 'exact_fence_cleared',
      }].slice(-32)
    })
    return true
  },

  markRegistryCleanupBlocked(handle, reasonCode = 'exact_reap_empty_cas_failed') {
    const record = this.requireRecord(handle)
    this.mutateRecord(record, (candidate) => {
      candidate.recoveryState = 'blocked'
      candidate.failureReason = reasonCode
      candidate.nextSafeAction = 'operator_exact_generation_recovery'
      candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
        action: 'registry_cleanup', result: 'blocked', observedAtWallMs: Date.now(), reasonCode,
      }].slice(-32)
    })
    return true
  },

  /** Initial outcome for every unresolved-unknown source (C-017). Idempotent. */
  markOutcomeUnknown(handle, { source, deadlineAtWallMs }) {
    const record = this.requireRecord(handle)
    if (record.state === 'settled') {
      this.appendAudit(record, { kind: 'conflict_ignored', evidenceType: `initial_unknown_after_${record.lateOutcome}` })
      return
    }
    if (record.initialOutcome === 'outcome_unknown') return
    this.mutateRecord(record, (candidate) => {
      candidate.initialOutcome = 'outcome_unknown'
      candidate.initialSource = source ?? null
      candidate.deadlineAtWallMs ??= deadlineAtWallMs ?? null
      candidate.hardDeadlineAt ??= candidate.deadlineAtWallMs
      candidate.recoveryState = 'pending_unknown'
      candidate.missingEvidence = ['exact_terminal', 'exact_turn_idle', 'child_real_exit']
      candidate.reapClaim = null
      candidate.attemptedActions = [{
        action: 'coordinator_scheduled', result: 'started', observedAtWallMs: Date.now(), reasonCode: 'outcome_unknown',
      }]
      candidate.shutdownRequestedAt = null
      candidate.exitObservedAt = null
      candidate.settlementResult = null
      candidate.failureReason = null
      candidate.nextSafeAction = 'await_late_evidence'
      candidate.fenceState = 'active'
      candidate.adminAbandonment = null
      candidate.reservedMandatoryBytes = Math.min(candidate.reservedMandatoryBytes ?? 0, 2048)
    })
  },

  /**
   * Direct in-deadline terminal settlement (C-010 closed envelope):
   * `completed` / `failed` with exact outcome+termination evidence, or
   * `not_admitted` with proven pre-send rejection. Also settle-once; a
   * record that already entered `outcome_unknown` must use settleLate.
   * @returns {{won:boolean, outcome?:string}}
   */
  settleDirect(handle, { outcome, outcomeEvidence = null, terminationEvidence = null, errorClass = null }) {
    if (!DIRECT_OUTCOMES.includes(outcome)) {
      throw new TypeError(`settleDirect: illegal outcome ${JSON.stringify(outcome)}`)
    }
    if (terminationEvidence === 'restart_quiescence_proven') {
      throw new TypeError('settleDirect: restart quiescence evidence is startup-only')
    }
    const record = this.requireRecord(handle)
    if (record.state === 'settled') {
      const duplicate = (record.outcome ?? record.lateOutcome) === outcome
      this.appendAudit(record, {
        kind: duplicate ? 'duplicate_ignored' : 'conflict_ignored',
        evidenceType: outcome,
      })
      return { won: false, outcome: record.outcome ?? record.lateOutcome }
    }
    if (record.initialOutcome === 'outcome_unknown') {
      throw new Error(`settleDirect: handle ${handle} already entered outcome_unknown — use settleLate (late machine)`)
    }
    this.mutateRecord(record, (candidate) => {
      candidate.state = 'settled'
      candidate.reservedMandatoryBytes = 64
      candidate.outcome = outcome
      candidate.outcomeEvidence = outcomeEvidence
      candidate.terminationEvidence = terminationEvidence
      candidate.errorClass = errorClass
      candidate.settledAtWallMs = Date.now()
      candidate.recoveryState = 'settled'
      candidate.settlementResult = outcome
      candidate.nextSafeAction = 'none'
    }, { resolveGeneration: true })
    for (const listener of this.listeners) {
      try { listener({ handle, ...this.settledSnapshot(record) }) } catch { /* listener isolation */ }
    }
    return { won: true, outcome }
  },

  /**
   * The single settle-once late-state-machine transition (C-017).
   * `lateOutcome` ∈ late_completed | late_failed | terminated_without_outcome.
   * The CALLER owns evidence precedence (parsed exact outcome must beat
   * child_real_exit); this store only guarantees: first settlement wins,
   * later evidence never rewrites state or output, duplicates/conflicts
   * append bounded audit entries.
   * @returns {{won:boolean, lateOutcome?:string}}
   */
  settleLate(handle, {
    lateOutcome, outcomeEvidence = null, terminationEvidence = null,
    finalAssistantOutput = undefined, exitObserved = false, restartQuiescence = false,
  }) {
    if (!LATE_OUTCOMES.includes(lateOutcome)) {
      throw new TypeError(`settleLate: illegal lateOutcome ${JSON.stringify(lateOutcome)}`)
    }
    if (terminationEvidence !== null && !TERMINATION_EVIDENCE_TYPES.includes(terminationEvidence)) {
      throw new TypeError(`settleLate: illegal terminationEvidence ${JSON.stringify(terminationEvidence)}`)
    }
    if (terminationEvidence === 'restart_quiescence_proven' && !restartQuiescence) {
      throw new TypeError('settleLate: restart quiescence evidence requires startup verification')
    }
    if (restartQuiescence && (lateOutcome !== 'terminated_without_outcome'
        || terminationEvidence !== 'restart_quiescence_proven' || exitObserved
        || finalAssistantOutput !== undefined)) {
      throw new TypeError('settleLate: invalid restart quiescence settlement')
    }
    const record = this.requireRecord(handle)
    if (record.state === 'settled') {
      const duplicate = record.lateOutcome === lateOutcome
        && (record.terminationEvidence ?? null) === (terminationEvidence ?? null)
      this.appendAudit(record, {
        kind: duplicate ? 'duplicate_ignored' : 'conflict_ignored',
        evidenceType: terminationEvidence ?? lateOutcome,
      })
      return { won: false, lateOutcome: record.lateOutcome }
    }
    if (record.initialOutcome !== 'outcome_unknown') {
      // Direct terminal without an intermediate unknown is only legal for
      // ordinary in-deadline completion/failure — those do not pass through
      // the late machine. Late settlement requires the unknown source first.
      throw new Error(`settleLate: handle ${handle} has no outcome_unknown source (initialOutcome=${JSON.stringify(record.initialOutcome)})`)
    }
    if (restartQuiescence && (record.recoveryState !== 'blocked'
        || record.failureReason !== 'runtime_restart_ownership_unavailable'
        || record.terminationEvidence !== null || record.exitObservedAt !== null
        || record.fenceState !== 'active' || record.runtimeEpoch === this.runtimeEpoch)) {
      throw new Error('settleLate: restart quiescence preimage changed')
    }
    this.mutateRecord(record, (candidate) => {
      if (exitObserved) {
        candidate.exitObservedAt = Date.now()
        candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
          action: 'exit_wait', result: 'succeeded', observedAtWallMs: candidate.exitObservedAt,
          reasonCode: 'child_real_exit',
        }].slice(-32)
        if (candidate.reapClaim !== null && candidate.reapClaim !== undefined) {
          candidate.reapClaim = { ...candidate.reapClaim, phase: 'exit_observed' }
        }
      }
      candidate.state = 'settled'
      candidate.reservedMandatoryBytes = 64
      candidate.lateOutcome = lateOutcome
      candidate.outcomeEvidence = outcomeEvidence
      candidate.terminationEvidence = terminationEvidence
      candidate.settledAtWallMs = Date.now()
      candidate.recoveryState = 'settled'
      candidate.settlementResult = lateOutcome
      candidate.missingEvidence = []
      candidate.nextSafeAction = 'send_new_request_after_reopened'
      candidate.attemptedActions = [...(candidate.attemptedActions ?? []), {
        action: 'settlement', result: 'succeeded', observedAtWallMs: Date.now(), reasonCode: lateOutcome,
      }].slice(-32)
      if (candidate.reapClaim?.phase === 'exit_observed' || candidate.reapClaim?.phase === 'shutdown_committed') {
        candidate.reapClaim = { ...candidate.reapClaim, phase: 'settled' }
      }
      if (finalAssistantOutput !== undefined) {
        candidate.finalAssistantOutput = {
          text: String(finalAssistantOutput.text ?? ''),
          truncated: finalAssistantOutput.truncated === true,
          originalBytes: finalAssistantOutput.originalBytes ?? Buffer.byteLength(String(finalAssistantOutput.text ?? ''), 'utf8'),
        }
      }
      if (restartQuiescence) {
        // One mutateRecord preimage and one durable write cover settlement,
        // registry no-live-slot proof and fence release. A persist failure
        // restores the exact old record before any listener is notified.
        candidate.attemptedActions = [...candidate.attemptedActions, {
          action: 'registry_cleanup', result: 'succeeded', observedAtWallMs: Date.now(),
          reasonCode: 'restart_quiescence_no_live_slot_old_epoch',
        }, {
          action: 'fence_cleanup', result: 'succeeded', observedAtWallMs: Date.now(),
          reasonCode: 'exact_fence_cleared',
        }].slice(-32)
        candidate.failureReason = null
        candidate.fenceState = 'cleared'
      }
    }, { resolveGeneration: true })
    for (const listener of this.listeners) {
      try { listener({ handle, ...this.settledSnapshot(record) }) } catch { /* listener isolation */ }
    }
    return { won: true, lateOutcome }
  },

}
