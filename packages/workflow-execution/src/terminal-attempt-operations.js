import { DEFAULT_MAX_ATTEMPTS_PER_VISIT } from './ledger.js'
import { attemptIdFor, sameAttemptIdentity, staleObservation } from './attempt-identity.js'
import { attemptPolicyFor, pinnedPolicy } from './recovery/admission-evidence.js'
import { createConfirmationQueue } from './recovery/restart/rotation.js'
import { newReviewCase, reviewAdmission, reviewDuty } from './recovery/review.js'
import { mayEscalatePriorStale } from './recovery/continuation.js'

/** Candidate selection only; commits still revalidate under the ledger lock. */
export function staleCandidates(attempts, thresholdMs, nowMs) {
  if (!Number.isInteger(thresholdMs) || thresholdMs < 1) {
    throw new TypeError('workflow-execution: listStaleCandidatesFresh requires a positive integer thresholdMs')
  }
  return attempts.filter(attempt => attempt.delivered !== undefined
    && attempt.retryReason !== 'owner_assistance_resolved'
    && nowMs - attempt.delivered.atMs >= thresholdMs
    && ((attempt.state === 'ACTIVE' && attempt.phase === 'run_delivered')
      || reviewDuty(attempt) === 'verifyRetry'))
}

export function runEndedCandidates(attempts, retryDelayMs, nowMs) {
  if (!Number.isInteger(retryDelayMs) || retryDelayMs < 1) {
    throw new TypeError('workflow-execution: listRunEndedCandidatesFresh requires a positive integer retryDelayMs')
  }
  return attempts.filter(attempt => reviewDuty(attempt) === 'verifyRetry'
    && Number.isInteger(attempt.reconciledAtMs)
    && nowMs - attempt.reconciledAtMs >= retryDelayMs)
}

export function createTerminalAttemptOperations({ ledger, escalateAttemptLimit }) {
  // Local replay is only a hint to inspect a previously committed settlement.
  // Never query Svc or decide the limit here. A managed visit can have a
  // lower cap than the local one. The normal locked classification is final.
  const debt = {
    inspect(intent) {
      const row = ledger.get?.(intent.nodeVisitId)
      if (!mayEscalatePriorStale(row) || row.phase !== 'stale_superseded'
        || row.nodeVisitId !== intent.nodeVisitId || !sameAttemptIdentity(row, intent)
        || row.delivered?.requestId !== row.attemptId) return
      const generation = row.generation ?? 1
      const local = ledger.maxAttemptsPerVisit ?? DEFAULT_MAX_ATTEMPTS_PER_VISIT
      const floor = Math.min(local, attemptPolicyFor(true, local).limit)
      if (generation >= floor && row.attemptId === attemptIdFor(row.nodeVisitId, generation)) {
        return row.attemptId
      }
    },
  }

  async function isAtAttemptLimit(attempt) {
    const policy = ledger.attemptPolicy ? await pinnedPolicy(ledger, attempt, attempt.delivered?.agentId)
      : { limit: ledger.maxAttemptsPerVisit ?? DEFAULT_MAX_ATTEMPTS_PER_VISIT }
    return policy === undefined ? undefined : (attempt.generation ?? 1) >= policy.limit
  }

  async function maybeEscalateAtLimit(attempt) {
    if (!await isAtAttemptLimit(attempt) || attempt.escalation !== undefined) return
    return escalateAttemptLimit({ attempt, reason: 'ATTEMPTS_EXHAUSTED' })
  }

  async function settleStale(attempt) {
    const recorded = await ledger.recordStaleSuperseded({
      nodeVisitId: attempt.nodeVisitId,
      expectedAttemptId: attempt.attemptId, expectedGeneration: attempt.generation ?? 1,
      expected: { state: attempt.state, phase: attempt.phase, deliveredAtMs: attempt.delivered.atMs },
      observedWorkflowStateVersion: attempt.workflowStateVersionAtDispatch,
    })
    return recorded
  }

  async function reconcileTerminalCandidate(attempt, stale, staleReentry) {
    if (stale.kind !== 'stale_confirmed') return
    const atLimit = await isAtAttemptLimit(attempt)
    if (atLimit === undefined) return
    if (atLimit) {
      if (attempt.escalation !== undefined) return
      return escalateAttemptLimit({ attempt, reason: 'ATTEMPTS_EXHAUSTED' })
    }
    const recorded = await settleStale(attempt)
    if (recorded.committed) staleReentry.push(attempt.nodeVisitId)
    return recorded
  }

  return { debt, isAtAttemptLimit, maybeEscalateAtLimit, settleStale, reconcileTerminalCandidate }
}

// A definite refusal conveys neither a business result nor an Owner wake.
// Pace requests from BOTH the stale and the admission path, per original
// attempt, inside this engine. The durable cap / attempt remain unchanged.
// A restart forgets this optimization. Time can never grant permission.
const refused = new Set([
  'forbidden', 'scheduler_read_role_required', 'poller_unconfigured',
  'credential_unavailable', 'invalid_scope', 'insufficient_scope', 'unauthorized',
])

export function createRefusalWindow({ clock, delayMs, maxDelayMs }) {
  const windows = new Map()
  // A later sample may regress. Retain the veto, never a capability.
  const openings = new Set()
  return {
    holdOpening(id) { openings.add(id) },
    firstPath(id) { return !openings.has(id) },
    retain(attempts) {
      const live = new Set(attempts.filter(a => !a.escalation &&
        (a.state === 'NEEDS_REVIEW' || a.judgment === 'stale_no_progress')).map(a => a.attemptId))
      for (const set of [windows, openings]) for (const id of set.keys()) if (!live.has(id)) set.delete(id)
    },
    ready(id) { return (windows.get(id)?.untilMs ?? -Infinity) <= clock() },
    observe(id, result) {
      if (result?.ok || !refused.has(result?.code)) return windows.delete(id)
      const delay = Math.min(maxDelayMs, 2 * Math.max(delayMs, windows.get(id)?.delay ?? 0))
      windows.set(id, { delay, untilMs: clock() + delay })
    },
  }
}

/** CTR-WEC1-005: external wake first, then bind its fact to the observed attempt. */
export function createAttemptLimitEscalation({ ledger, escalateAttemptLimit, log, window, begin, clock, readbacks, recover }) {
  const pending = new Set()
  // Live issuer scheduling only. Never reconstruct a receipt from a
  // version number, a due row, or the absence of an escalation fact.
  const transfers = new Map()

  async function issue({ attempt, reason, review = false }, prior) {
    const id = attempt.attemptId
    if (typeof escalateAttemptLimit !== 'function' || pending.has(id) || (window && !window.ready(id))) return
    if (!prior && !window.firstPath(id)) return
    if (transfers.get(id) !== (prior?.cold ? undefined : prior)) return
    const payload = {
      workflowInstanceId: attempt.workflowInstanceId,
      nodeVisitId: attempt.nodeVisitId,
      attemptCount: attempt.dispatchCount ?? attempt.generation ?? 1,
      lastAttemptId: attempt.attemptId,
      dispatchIntentId: attempt.dispatchIntentId,
      reason,
    }
    try {
      pending.add(id)
      const { ready, verify } = begin(attempt, review, prior)
      const baseline = attempt.workflowStateVersionAtDispatch
      if (!await verify(prior?.receipt?.workflowStateVersion ?? (prior?.cold ? baseline + 1 : baseline)) || !ready()) return
      // Restart has no live issuer. Recover only inside this pass, before
      // any Owner read. No path from a miss to a new command or a wake.
      if (prior?.cold) {
        const evidence = await recover(payload, baseline + 1, ready)
        if (!evidence || !await verify(baseline + 1)) return
        Object.assign(prior, evidence)
      }
      let receipt = prior?.receipt
      const beforeWake = async (response, confirmation) => {
        if (receipt || !newReviewCase(attempt, response)) return false
        receipt = Object.freeze({ ...response })
        if (typeof confirmation?.resume === 'function' && typeof confirmation.confirm === 'function') {
          transfers.set(id, { origin: structuredClone(attempt), receipt, confirmation, delay: readbacks.delayMs,
            next: clock() + readbacks.delayMs })
        }
        return verify(receipt.workflowStateVersion)
      }
      const afterLookup = agentId => {
        const hold = transfers.get(id)
        if (hold) {
          if (hold.target !== undefined && hold.target !== agentId) return false
          hold.target = agentId
        }
        return receipt !== undefined && verify(receipt.workflowStateVersion)
      }
      const result = prior ? await prior.confirmation.resume(afterLookup)
        : await escalateAttemptLimit(payload, beforeWake, afterLookup)
      window?.observe(id, result)
      if (!result?.ok || !reviewAdmission(receipt, result) || !await verify(receipt.workflowStateVersion)
        || (prior && !await prior.confirmation.confirm(result.ownerAgentId))) {
        // A successor may now own this visit. Report a lost CAS even
        // when the version fence rejected an old service response first.
        const stale = await ledger.inspectFresh(rows => {
          const latest = rows.find(row => row.nodeVisitId === attempt.nodeVisitId)
          if (latest) return staleObservation(latest, {
            kind: 'escalation_requested', ...payload,
            expectedAttemptId: attempt.attemptId, expectedGeneration: attempt.generation ?? 1,
          })
        })
        if (!stale) log.warn?.(`workflow-execution: escalation unconfirmed for ${attempt.nodeVisitId} (${result?.code ?? 'unknown'})`)
        return stale
      }
      const recorded = await ledger.recordEscalationRequested({
        ...payload, canConfirm: ready, expectedReview: attempt, issuedOrigin: prior?.origin, recovering: prior?.cold,
        expectedAttemptId: attempt.attemptId, expectedGeneration: attempt.generation ?? 1,
      })
      if (recorded.committed) {
        transfers.delete(id)
        log.log?.(`workflow-execution: owner assistance opened for ${attempt.nodeVisitId} (${reason}; svc case ${result.assistanceCaseId ?? 'n/a'})`)
      }
      return recorded
    } catch (error) {
      if (prior?.cold) { log.warn?.('workflow-execution: receipt check unavailable'); return }
      log.error?.(`workflow-execution: escalation error for ${attempt.nodeVisitId}: ${error?.message ?? error}`)
    } finally {
      pending.delete(id)
      if (prior?.expired) transfers.delete(id)
    }
  }

  const resume = createConfirmationQueue({
    ledger, transfers, pending, window, clock, readbacks, recover,
    inspect: (attempt, prior) => issue({ attempt, reason: 'ATTEMPTS_EXHAUSTED' }, prior),
  })

  return { issue: request => issue(request), resume }
}
