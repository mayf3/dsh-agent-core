/**
 * Workflow execution: reconcile, sweep due intents, resolve, write ahead, deliver.
 * WAE V2 owns admission/recovery; SRE V1 requires read-only quiescence before
 * stale re-entry; WEC V1 bounds continuation. Business progress comes only from
 * svc-workflow. Lifecycle cleanup remains Router-owned; UNKNOWN is never replayed.
 * I/O wiring: production-runtime/src/workflow-execution-runtime.js.
 */

import { buildExecutionInstruction } from './instruction.js'
import { createRecoveryOperation } from './recovery/operation.js'
import { quiescent, stableDispatch, mayEscalatePriorStale } from './recovery/continuation.js'
import { originalDetail, provenanceFor } from './recovery/original-evidence.js'
import { createReviewConsumer } from './recovery/review-consumer.js'
import { createReadbackOperations } from './recovery/readback.js'
import { ordinaryObservation, fastContinuationAllowed } from './recovery/late-settlement.js'
import { createExecutionCycle } from './recovery/execution-cycle.js'
import { createPollLoop } from './recovery/poll-loop.js'
import { createTurnEndObserver } from './recovery/turn-end.js'
import { runAdmissionSweep } from './admission-control.js'
import { judgeSettleFromDetail, judgeStaleFromDetail } from './judgment.js'
import { confirmedTarget } from './recovery/admission-evidence.js'
import { createOwnerAssistanceResumeOperations, detailMatchesActivation } from './owner-assistance-resume-engine.js'
import { createRefusalWindow, createAttemptLimitEscalation, createTerminalAttemptOperations, staleCandidates, runEndedCandidates } from './terminal-attempt-operations.js'
import { deliveryFailedReentryCandidates, decideDeliveryReentry } from './delivery-reentry.js'
import { toResponsibilityRegistration } from './responsibility-kernel.js'
import { reconcileDeliveryEvidence } from './projection.js'
import { createAdmissionBudget } from './ledger-admission.js'
export const DEFAULT_POLL_INTERVAL_MS = 30_000
export const DEFAULT_MAX_ADMISSIONS_PER_POLL = 25

/** CTR-SRE-002: default stale threshold; production config keeps it above the Router turn deadline. */
export const DEFAULT_STALE_NO_PROGRESS_THRESHOLD_MS = 3_600_000

/** CTR-WEC1-004: fast retry delay for run_ended_no_submission; the ledger owns the attempt cap. */
export const DEFAULT_RETRY_DELAY_MS = 60_000

/** svc-workflow's hard page cap (1..100); a FULL page means "keep sweeping". */
export const DUE_PAGE_LIMIT = 100

/**
 * Injected seams: ledger, keyset due feed, exact Principal resolution, Router
 * delivery/reconciliation/correlation, and target-Agent instance detail reads.
 * Optional escalation is idempotent via the ledger; controlled recovery is
 * authorityRef-gated or internally authorized by the blocked consumer. No lifecycle mutation seam.
 * config: maxAdmissionsPerPoll, staleNoProgressThresholdMs, retryDelayMs.
 */
export function createWorkflowExecutionEngine({
  ledger,
  fetchDuePage,
  resolvePrincipalToAgent,
  deliverRun,
  getTurnReconciliation,
  onTurnReconciled,
  resolveCallerCorrelation,
  readInstanceDetail,
  readOwnerAssistanceResumeEvidence,
  escalateAttemptLimit: escalateAttemptLimitDep,
  buildInstruction = buildExecutionInstruction,
  registerResponsibility,
  executionObserver,
  checkModel,
  attemptCustody,
  // WPB R2-A port（B3 运行控制）：admission pause / dependency gate / recovery observation。
  prepareAdmission,
  prepareRecoveryObservation,
  reconcileFailureObservation,
  admissionControl = null,
  resolveRecoveryPrincipalToAgent = resolvePrincipalToAgent,
  log = {},
  clock = () => Date.now(),
  config = {},
}) {
  const control = admissionControl ?? {
    isPaused: () => false,
    pause: () => ({ paused: true }),
    resume: () => ({ paused: false }),
    status: () => ({ paused: false }),
  }
  for (const [name, fn] of Object.entries({ ledger, fetchDuePage, resolvePrincipalToAgent, deliverRun, getTurnReconciliation, readInstanceDetail })) {
    if (fn === undefined) throw new TypeError(`workflow-execution: engine dep ${name} is required`)
  }
  const maxAdmissions = config.maxAdmissionsPerPoll ?? DEFAULT_MAX_ADMISSIONS_PER_POLL
  const admissionBudget = createAdmissionBudget(maxAdmissions)
  const staleNoProgressThresholdMs = config.staleNoProgressThresholdMs ?? DEFAULT_STALE_NO_PROGRESS_THRESHOLD_MS
  if (!Number.isInteger(staleNoProgressThresholdMs) || staleNoProgressThresholdMs < 1) {
    throw new TypeError(`workflow-execution: config.staleNoProgressThresholdMs must be a positive integer (got ${JSON.stringify(config.staleNoProgressThresholdMs)})`)
  }
  const retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  if (!Number.isInteger(retryDelayMs) || retryDelayMs < 1) {
    throw new TypeError(`workflow-execution: config.retryDelayMs must be a positive integer (got ${JSON.stringify(config.retryDelayMs)})`)
  }

  const readbacks = createReadbackOperations({
    ledger, readInstanceDetail, resolvePrincipalToAgent, clock, config, log, recordVerdict,
    queryTurnReconciliation: attempt => ownerResumeOps.queryTurnReconciliation(attempt),
  })
  const window = createRefusalWindow({ clock, delayMs: readbacks.delayMs, maxDelayMs: readbacks.maxDelayMs })
  const ownerResumeOps = createOwnerAssistanceResumeOperations({
    fetchDuePage, resolvePrincipalToAgent, readInstanceDetail, readOwnerAssistanceResumeEvidence,
    resolveCallerCorrelation, getTurnReconciliation, deliverRun, buildInstruction, provenanceFor, duePageLimit: DUE_PAGE_LIMIT,
  })
  const cycle = createExecutionCycle({
    observe: executionObserver, custody: attemptCustody, prepare: ownerResumeOps.prepareAttemptPlan, checkModel,
    escalate: createAttemptLimitEscalation({ ledger, escalateAttemptLimit: escalateAttemptLimitDep, log, window }),
  })
  const serviceReviews = createReviewConsumer({
    ledger, cycle, control, window, fetchDuePage, resolvePrincipalToAgent, readInstanceDetail, log,
    enabled: typeof escalateAttemptLimitDep === 'function' || attemptCustody !== undefined,
    pageLimit: DUE_PAGE_LIMIT, budget: readbacks.budget,
  })
  const { escalateAttemptLimit } = cycle
  const { debt, maybeEscalateAtLimit, settleStale, reconcileTerminalCandidate } =
    createTerminalAttemptOperations({ ledger, escalateAttemptLimit })

  /**
   * CTR-WAE-012/013: resolution may block recoverably, but delivery_started
   * precedes Router invocation and post-invocation failures remain terminal.
   * CTR-SRE-004: unproven quiescence defers before mint, preserving eligibility.
   */
  async function admitDueIntent(rawIntent, recordAttemptResult = () => {}, settledThisPass = false, debtOnly) {
    // A debt hint can only veto. The locked classification still checks
    // current identity and limit; even a policy change cannot mint a plan.
    const prepare = debtOnly === undefined ? cycle.collection : () => undefined
    const attemptResult = await ledger.beginAttemptIfAbsent({
      dispatchIntentId: rawIntent.dispatchIntentId,
      nodeVisitId: rawIntent.nodeVisitId,
      workflowInstanceId: rawIntent.workflowInstanceId,
      ownerPrincipalId: rawIntent.ownerPrincipalId,
    }, async (attempt, { recordDeliveryStarted, targetSource }) => {
      try {
        // WEC V5: only a fresh lookup under admission ownership can select the target.
        let resolved
        try {
          resolved = await resolvePrincipalToAgent(attempt.ownerPrincipalId)
        } catch {
          return { kind: 'resolution_blocked', code: 'principal_resolution_unavailable' }
        }
        if (resolved?.ok !== true || typeof resolved.agentId !== 'string' || !resolved.agentId.trim()) {
          const code = typeof resolved?.code === 'string' && resolved.code.trim()
            ? resolved.code : 'principal_resolution_unavailable'
          return { kind: 'resolution_blocked', code }
        }
        if (!await confirmedTarget(attempt, targetSource, resolved.agentId, readInstanceDetail, detailMatchesActivation)) {
          return { kind: 'resolution_blocked', code: 'admission_target_changed' }
        }
        if (!cycle.ready(attempt, resolved.agentId)) {
          return { kind: 'resolution_blocked', code: 'target_dependency_unavailable', blockedAgentId: resolved.agentId }
        }
        const requestId = attempt.attemptId
        const message = buildInstruction({
          workflowInstanceId: attempt.workflowInstanceId,
          nodeVisitId: attempt.nodeVisitId,
          dispatchIntentId: attempt.dispatchIntentId,
          attemptId: attempt.attemptId,
        })
        const request = {
          requestId,
          agentId: resolved.agentId,
          message,
          messageOrigin: provenanceFor(attempt),
        }
        // THE write-ahead fence: durable before ANY router.deliver call, so a
        // crash after the invocation can never look like "never invoked".
        // WPB R2-A port：可选红acted观察与围栏共享同一 fsync（B3 recovery-observation）。
        recordDeliveryStarted(prepareRecoveryObservation?.(attempt, request))
        // PPR V2: the first invocation enters the delivery domain for good.
        // Even an explicit pre-execution rejection must terminate this attempt.
        const delivery = await deliverRun(request)
        if (!delivery.ok) return { kind: 'delivery_failed', reason: `delivery_rejected:${delivery.code}` }
        // CTR-SRE-002: best-effort target-Agent dispatch baseline inside the admission lock.
        const workflowStateVersionAtDispatch = await readbacks.sampleDispatch(attempt, resolved.agentId)
        return {
          kind: 'run_delivered',
          agentId: resolved.agentId,
          requestId,
          sessionId: delivery.sessionId,
          reconciliationHandle: delivery.reconciliationHandle,
          messageId: delivery.messageId,
          ...(workflowStateVersionAtDispatch === undefined ? {} : { workflowStateVersionAtDispatch }),
        }
      } catch (error) {
        return {
          kind: 'delivery_failed',
          reason: `engine_error:${error?.code ?? error?.name ?? 'Error'}:${String(error?.message ?? error).slice(0, 160)}`,
        }
      }
    }, hasQuiescentTurn, prepare, (attempt) => ownerResumeOps.canOwnerResume(attempt, ownerResumeOps.queryTurnReconciliation))
    recordAttemptResult(attemptResult)
    if (!attemptResult.created) {
      if (attemptResult.cause === 'pre_plan_unavailable' || attemptResult.cause === 'owner_resume_proof_unavailable') {
        return { action: 'pre_plan_unavailable', nodeVisitId: rawIntent.nodeVisitId, ...(attemptResult.attempt?.attemptId === undefined ? {} : { attemptId: attemptResult.attempt.attemptId }) }
      }
      if (attemptResult.cause === 'deferred_quiescence') {
        log.warn?.(`workflow-execution: re-entry deferred for ${attemptResult.attempt.nodeVisitId} — execution quiescence unproven (fence stands; C-013); rechecked next sweep`)
        return { action: 'deferred_quiescence', nodeVisitId: rawIntent.nodeVisitId, attemptId: attemptResult.attempt.attemptId }
      }
      if (attemptResult.cause === 'attempt_limit_reached') {
        // The cap is a refusal, not a stasis observation. Reconciliation
        // owns ended turns and newly confirmed stale settlements. A later
        // due pass can still use a previously committed stale observation.
        if (!settledThisPass && mayEscalatePriorStale(attemptResult.attempt)
          && (debtOnly === undefined || debtOnly === attemptResult.attempt.attemptId)
          && cycle.mayContinue(attemptResult.attempt)
          && fastContinuationAllowed(attemptResult.attempt, ownerResumeOps.queryTurnReconciliation)) {
          const recorded = await escalateAttemptLimit({ attempt: attemptResult.attempt, reason: 'ATTEMPTS_EXHAUSTED' })
          if (recorded?.action === 'stale_observation') return { nodeVisitId: rawIntent.nodeVisitId, ...recorded }
        }
        return { action: 'attempt_limit_reached', nodeVisitId: rawIntent.nodeVisitId, attemptId: attemptResult.attempt.attemptId }
      }
      return { action: 'already_attempted', nodeVisitId: rawIntent.nodeVisitId, attemptId: attemptResult.attempt.attemptId }
    }
    const attempt = attemptResult.attempt
    if (attemptResult.completion.kind === 'delivery_failed') {
      return { action: 'needs_review', nodeVisitId: attempt.nodeVisitId, attemptId: attempt.attemptId, reason: attempt.reason }
    }
    if (attemptResult.completion.kind === 'resolution_blocked') {
      return { action: 'blocked', nodeVisitId: attempt.nodeVisitId, attemptId: attempt.attemptId, code: attempt.blockedCode }
    }
    return { action: 'admitted', nodeVisitId: attempt.nodeVisitId, attemptId: attempt.attemptId, agentId: attempt.delivered.agentId, sessionId: attempt.delivered.sessionId }
  }

  function hasQuiescentTurn(attempt) {
    const fact = ownerResumeOps.queryTurnReconciliation(attempt)
    return quiescent(fact) && fastContinuationAllowed(attempt, () => fact)
  }

  /** ONE authoritative settle probe: the instance detail read AS THE TARGET
   *  AGENT (its own canonical Principal; see judgment.js invariant). */
  async function probeSettle(attempt) {
    let read
    try { read = await readInstanceDetail({ agentId: attempt.delivered.agentId, workflowInstanceId: attempt.workflowInstanceId }) }
    catch { return { kind: 'unavailable', reason: 'settle_check_unavailable: instance detail dependency errored' } }
    if (read?.ok !== true) {
      return { kind: 'unavailable', reason: `settle_check_unavailable: instance detail read failed (${read?.code})` }
    }
    if (attempt.delivered.requestId !== attempt.attemptId || !originalDetail(read.body, attempt)) {
      return { kind: 'unavailable', reason: 'settle_check_unavailable: original identity unverified' }
    }
    return judgeSettleFromDetail({ body: read.body, nodeVisitId: attempt.nodeVisitId })
  }

  /** CTR-SRE-002: caller owns the age gate; business evidence comes from the target Agent read. */
  async function judgeStale(attempt) {
    // WPB-B1（delivered 字段边界规则 3 的纵深防御）：无 delivered 证据的
    // attempt（delivery_failed 形态）严禁进入 stale-settle 探测路径——显式
    // unavailable 返回，绝不隐式解引用（历史缺陷：undefined.agentId 抛错被
    // catch 仅记日志而永久跳过）。
    if (attempt.delivered === undefined) {
      return { kind: 'unavailable', reason: 'delivery_failed_has_no_delivered_evidence' }
    }
    let read
    try { read = await readInstanceDetail({ agentId: attempt.delivered.agentId, workflowInstanceId: attempt.workflowInstanceId }) }
    catch { return { kind: 'unavailable', reason: 'stale_check_unavailable: original detail read failed' } }
    if (read?.ok !== true) {
      return { kind: 'unavailable', reason: `stale_check_unavailable: instance detail read failed (${read?.code})` }
    }
    if (attempt.delivered.requestId !== attempt.attemptId || !originalDetail(read.body, attempt)) {
      return { kind: 'unavailable', reason: 'stale_check_unavailable: original identity unverified' }
    }
    const judged = judgeStaleFromDetail({ body: read.body, nodeVisitId: attempt.nodeVisitId, workflowStateVersionAtDispatch: attempt.workflowStateVersionAtDispatch })
    if (judged.kind === 'stale_confirmed' && !stableDispatch(attempt)) {
      await readbacks.schedule(attempt, 'version', 'version_changed_during_delivery')
      return { kind: 'recheck_required', reason: 'version changed during delivery' }
    }
    if (judged.kind === 'recheck_required') await readbacks.schedule(attempt, 'version', 'version_changed_recheck_required')
    return judged
  }

  // A terminal lost turn can later obtain its original Router receipt.
  // Report it through the existing read-only seam. Terminal history and
  // business authority remain unchanged, even with a positive receipt.
  function inspectDeliveries(automatic) {
    return ledger.inspectFresh(attempts => {
      const original = attempts.filter(a => a.delivered === undefined
        && (['planned', 'delivery_started'].includes(a.phase) || a.judgment === 'delivery_unverified'))
      const lost = attempts.filter(a => a.delivered !== undefined
        && ['run_outcome_unknown', 'delivery_unverified'].includes(a.judgment))
      const late = automatic ? readbacks.lateCandidates(lost) : lost
      return original.concat(late).map(attempt =>
        ({ ...reconcileDeliveryEvidence(attempt, resolveCallerCorrelation), observedAtMs: clock() }))
    })
  }

  function recordVerdict(attempt, verdict, expectedReadbackRevision) {
    return ledger.recordReconciled({
      nodeVisitId: attempt.nodeVisitId, expectedReadbackRevision,
      expectedAttemptId: attempt.attemptId, expectedGeneration: attempt.generation ?? 1,
      expectedPhase: attempt.phase,
      verdict: verdict.state,
      judgment: verdict.judgment,
      reason: verdict.reason,
    })
  }

  /** Reconcile ACTIVE attempts; blocked recovery uses the shared safe gate. */
  async function reconcileOnce() {
    // WPB R2-A port：reconcile 前故障观察导出（B3 reconcileFailureObservation）。
    if (reconcileFailureObservation !== undefined) await reconcileFailureObservation(ledger)
    await cycle.reconcile()
    const summary = { examined: 0, settled: [], needsReview: [], running: 0, blocked: 0, staleReentry: [], staleObservations: [], deliveryFailedReentry: [] }
    let candidates = await ledger.snapshotFresh(), refreshCandidates = false
    window.retain(candidates)
    for (const attempt of candidates.filter(attempt => attempt.state === 'ACTIVE')) {
      if (attempt.phase !== 'planned' || attempt.retryReason !== 'owner_assistance_resolved') continue
      refreshCandidates = true
      try {
        await ownerResumeOps.resumePlanned(ledger, attempt.nodeVisitId, cycle)
      } catch (error) {
        log.error?.(`workflow-execution: planned Owner-resume recovery failed for ${attempt.nodeVisitId}: ${error?.message ?? error}`)
      }
    }
    // Share selection until work may have changed it; every commit still replays under lock.
    if (refreshCandidates) candidates = await ledger.snapshotFresh()
    refreshCandidates = false
    for (const attempt of candidates.filter(attempt => attempt.state === 'ACTIVE')) {
      if (attempt.phase === 'resolution_blocked') {
        summary.blocked += 1
        continue
      }
      if (readbacks.owns(attempt)) continue
      summary.examined += 1
      refreshCandidates = true
      try {
        const observation = ordinaryObservation(attempt, ownerResumeOps.queryTurnReconciliation)
        const verdict = observation.judge()
        if (verdict.state === 'ACTIVE') {
          // A live-looking stale run requires positive business evidence; never settle on age alone.
          if (attempt.retryReason !== 'owner_assistance_resolved' && attempt.phase === 'run_delivered'
            && clock() - attempt.delivered.atMs >= staleNoProgressThresholdMs && cycle.mayContinue(attempt)) {
            const stale = await judgeStale(attempt)
            if (stale.kind === 'stale_confirmed') {
              const recorded = await settleStale(attempt)
              retainStaleObservation(summary, recorded)
              if (recorded.committed) {
                summary.staleReentry.push(attempt.nodeVisitId)
                retainStaleObservation(summary, await maybeEscalateAtLimit(recorded.attempt))
                continue
              }
            }
          }
          summary.running += 1
          continue
        }
        // Terminal turn/lost linkage needs the settle probe; the
        // delivery_unverified verdict does not (there is nothing to probe).
        const settle = observation.turnState !== undefined ? await probeSettle(attempt) : undefined
        const finalVerdict = settle !== undefined ? observation.judge(settle) : verdict
        if (finalVerdict.state === 'ACTIVE') {
          summary.running += 1
          continue
        }
        const recorded = await recordVerdict(attempt, finalVerdict)
        retainStaleObservation(summary, recorded)
        if (!recorded.committed) {
          if (recorded.attempt.state === 'ACTIVE') summary.running += 1
          continue
        }
        if (finalVerdict.state === 'SETTLED') summary.settled.push(attempt.nodeVisitId)
        else summary.needsReview.push(attempt.nodeVisitId)
      } catch (error) {
        log.error?.(`workflow-execution: reconcile error for ${attempt.nodeVisitId}: ${error?.message ?? error}`)
      }
    }
    if (refreshCandidates) candidates = await ledger.snapshotFresh()
    refreshCandidates = false
    // Two eligibility clocks, one snapshot. Both selectors return references
    // into that same array. A failed escalation stays eligible for a later
    // poll, never for the other selector in the same poll.
    const observedAt = clock()
    const terminal = new Set([
      ...staleCandidates(candidates, staleNoProgressThresholdMs, observedAt),
      ...runEndedCandidates(candidates, retryDelayMs, observedAt),
    ])
    for (const attempt of terminal) {
      if (attempt.state !== 'NEEDS_REVIEW' || readbacks.owns(attempt)) continue
      refreshCandidates = true
      try {
        if (!cycle.mayContinue(attempt)) continue
        const stale = await judgeStale(attempt)
        // This ended turn already has an immutable verdict. Failed version
        // verification and apparent late movement are B1/B4 read debt. The
        // independent target read can close a visit, not credit this turn.
        if (stale.kind === 'unavailable' || stale.kind === 'progressed') {
          const reason = stale.kind === 'progressed' ? 'verify_late_progress' : 'version_read_unavailable'
          retainStaleObservation(summary, await readbacks.schedule(attempt, 'version', reason))
          continue
        }
        if (!fastContinuationAllowed(attempt, ownerResumeOps.queryTurnReconciliation)) continue
        retainStaleObservation(summary, await reconcileTerminalCandidate(attempt, stale, summary.staleReentry))
      } catch (error) {
        log.error?.(`workflow-execution: stale re-entry check error for ${attempt.nodeVisitId}: ${error?.message ?? error}`)
      }
    }
    // WPB-B1（阶段 1.2）：delivery_failed NEEDS_REVIEW 候选的合法发现面——
    // 四条既有恢复环（ACTIVE 探测 / stale / run-ended / reconcileDeliveries）
    // 的过滤器全部排除该形态（静默孤儿 = Lean N1）。本环零状态写入：纯决策核
    // 仅为 effect_unknown 登记对账责任；任何分类均不得重新投递。
    if (refreshCandidates) candidates = await ledger.snapshotFresh()
    for (const attempt of deliveryFailedReentryCandidates(candidates, retryDelayMs, clock())) {
      if (readbacks.owns(attempt)) continue
      const decision = decideDeliveryReentry(attempt)
      summary.deliveryFailedReentry.push({ nodeVisitId: attempt.nodeVisitId, ...decision })
      // WPB-B2 阶段 2B G2：发现面升级为跨进程登记（若装配了传输缝）。
      // 硬不变量保留：登记失败仅降级为日志（发现面永不丢失）、零新 prompt。
      if (decision.detail.registerResponsibility && typeof registerResponsibility === 'function') {
        try {
          const registration = toResponsibilityRegistration(attempt, decision)
          await registerResponsibility(registration)
          summary.deliveryFailedReentryRegistrations =
            (summary.deliveryFailedReentryRegistrations ?? 0) + 1
        } catch (error) {
          log.warn?.(`workflow-execution: responsibility registration deferred for ${attempt.nodeVisitId}: ${error?.message ?? error}`)
        }
      }
      log.warn?.(`workflow-execution: delivery_failed re-entry candidate surfaced for ${attempt.nodeVisitId} (${decision.action}; zero new prompt)`)
    }
    // Re-read terminal delivery_unverified too: late original receipts remain
    // discoverable on every existing startup/poll, with no terminal writes.
    summary.quarantinedErrors = []
    try {
      summary.recoveries = await reconcileBlocked()
    } catch (error) {
      summary.recoveries = []
      summary.quarantinedErrors.push({ phase: 'reconcileBlocked', message: error?.message ?? String(error) })
      log.error?.(`workflow-execution: quarantined reconcileBlocked error (healthy sweep continues): ${error?.message ?? error}`)
    }
    try {
      summary.readbacks = await readbacks.reconcile()
    } catch (error) {
      summary.readbacks = []
      summary.quarantinedErrors.push({ phase: 'readbacks.reconcile', message: error?.message ?? String(error) })
      log.error?.(`workflow-execution: quarantined readbacks.reconcile error (healthy sweep continues): ${error?.message ?? error}`)
    }
    await serviceReviews(candidates, summary)
    try {
      summary.deliveryReconciliation = await inspectDeliveries(true)
    } catch (error) {
      summary.deliveryReconciliation = []
      summary.quarantinedErrors.push({ phase: 'reconcileDeliveries', message: error?.message ?? String(error) })
      log.error?.(`workflow-execution: quarantined reconcileDeliveries error (healthy sweep continues): ${error?.message ?? error}`)
    }
    return summary
  }

  const polls = createPollLoop({
    turnEnd: createTurnEndObserver({
      subscribe: onTurnReconciled, ledger, readbacks, clock, log,
      query: ownerResumeOps.queryTurnReconciliation,
      async observe(attempt, fact) {
        if (readbacks.owns(attempt)) return readbacks.observeEnd(attempt)
        const observation = ordinaryObservation(attempt, ownerResumeOps.queryTurnReconciliation, fact)
        const verdict = observation.judge(await probeSettle(attempt))
        if (verdict.state === 'ACTIVE') return
        const written = await recordVerdict(attempt, verdict)
        if (written.committed && verdict.judgment === 'settle_check_unavailable') {
          await readbacks.schedule(written.attempt, 'settlement', 'settlement_readback_required')
        }
      },
    }),
    startup: reconcileOnce,
    sweep: isStopped => runAdmissionSweep({
      reconcileOnce, control, admissionBudget, isStopped, fetchDuePage,
      pageLimit: DUE_PAGE_LIMIT, prepareAdmission: cycle.readiness(prepareAdmission, debt.inspect), resolvePrincipalToAgent, admitDueIntent, log,
    }),
    defaultIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    log,
  })

  // CTR-WAE-013: explicit control-plane recovery over the same injected seams.
  const { recoverAttempt, reconcileBlocked } = createRecoveryOperation({
    clock, config,
    currentDispatchMatches: ownerResumeOps.currentDispatchMatches, mayContinue: cycle.mayContinue, ready: cycle.ready,
    ledger,
    // WPB R2-A port：system-poller 模式下恢复路径用 legacy poller 身份（B3 resolveRecoveryPrincipalToAgent）。
    resolvePrincipalToAgent: resolveRecoveryPrincipalToAgent,
    deliverRun,
    readInstanceDetail,
    resolveCallerCorrelation,
    buildInstruction,
    provenanceFor,
  })

  return {
    ...polls,
    reconcileOnce,
    reconcileDeliveries: () => inspectDeliveries(false),
    admitDueIntent,
    recoverAttempt,
    /** WPB R2-A port：itops 运行控制面（仅阻断新 admission；持久化于 admission-control.json）。 */
    pauseAdmission: (reason) => control.pause(reason),
    resumeAdmission: () => control.resume(),
    admissionStatus: () => control.status(),
    snapshot: () => ledger.snapshot(),
  }
}

/** Keep rejected old facts reviewable without appending them to the new attempt. */
function retainStaleObservation(summary, result) {
  if (result?.action === 'stale_observation') summary.staleObservations.push(result)
}
