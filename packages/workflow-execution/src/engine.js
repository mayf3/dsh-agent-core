/**
 * Workflow execution: reconcile, sweep due intents, resolve, write ahead, deliver.
 * WAE V2 owns admission/recovery; SRE V1 requires read-only quiescence before
 * stale re-entry; WEC V1 bounds continuation. Business progress comes only from
 * svc-workflow. Lifecycle cleanup remains Router-owned; UNKNOWN is never replayed.
 * I/O wiring: production-runtime/src/workflow-execution-runtime.js.
 */

import { buildExecutionInstruction } from './instruction.js'
import { createRecoveryOperation } from './recovery/operation.js'
import { createReadbackOperations } from './recovery/readback.js'
import { normalizeDueIntent, judgeSettleFromDetail, judgeAttempt, judgeStaleFromDetail } from './judgment.js'
import { createOwnerAssistanceResumeOperations } from './owner-assistance-resume-engine.js'
import { createAttemptLimitEscalation, createTerminalAttemptOperations, staleCandidates, runEndedCandidates } from './terminal-attempt-operations.js'
import { classifyDeliveryFailure, deliveryFailedReentryCandidates, decideDeliveryReentry } from './delivery-reentry.js'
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
  resolveCallerCorrelation,
  readInstanceDetail,
  readOwnerAssistanceResumeEvidence,
  escalateAttemptLimit: escalateAttemptLimitDep,
  buildInstruction = buildExecutionInstruction,
  registerResponsibility,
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

  function provenanceFor(attempt) {
    // Trusted runtime-owned provenance, never model input.
    return Object.freeze({
      kind: 'workflow_execution',
      workflowInstanceId: attempt.workflowInstanceId,
      nodeVisitId: attempt.nodeVisitId,
      attemptId: attempt.attemptId,
    })
  }

  const escalateAttemptLimit = createAttemptLimitEscalation({ ledger, escalateAttemptLimit: escalateAttemptLimitDep, log })
  const readbacks = createReadbackOperations({ ledger, readInstanceDetail, resolvePrincipalToAgent, clock, config, log })

  const { isAtAttemptLimit, maybeEscalateAtLimit, settleStale, reconcileTerminalCandidate } =
    createTerminalAttemptOperations({ ledger, escalateAttemptLimit })

  /**
   * CTR-WAE-012/013: resolution may block recoverably, but delivery_started
   * precedes Router invocation and post-invocation failures remain terminal.
   * CTR-SRE-004: unproven quiescence defers before mint, preserving eligibility.
   */
  async function admitDueIntent(rawIntent, recordAttemptResult = () => {}, preparedAgent) {
    const attemptResult = await ledger.beginAttemptIfAbsent({
      dispatchIntentId: rawIntent.dispatchIntentId,
      nodeVisitId: rawIntent.nodeVisitId,
      workflowInstanceId: rawIntent.workflowInstanceId,
      ownerPrincipalId: rawIntent.ownerPrincipalId,
    }, async (attempt, { recordDeliveryStarted }) => {
      try {
        // WPB R2-A port：依赖门已就绪时复用其解析结果（B3 preparedAgent 语义）。
        const resolved = preparedAgent ?? await resolvePrincipalToAgent(rawIntent.ownerPrincipalId)
        if (!resolved.ok) return { kind: 'resolution_blocked', code: resolved.code }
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
        // WPBC-L3A T1：截点前拒单（trusted_not_executed 白名单）→ 有界回卷重派。
        // 同一 attempt / 同一 requestId / 同一 op-key；delivery_started 只落一次；
        // 至多 MAX_DELIVERY_REWINDS 次额外重试，防止死循环。写后失联（非白名单）
        // 一律不重试，走既有 effect_unknown 责任链。
        const MAX_DELIVERY_REWINDS = 2
        const REWIND_BASE_DELAY_MS = 250
        let delivery = await deliverRun(request)
        if (!delivery.ok) {
          let rewinds = 0
          while (rewinds < MAX_DELIVERY_REWINDS
            && classifyDeliveryFailure({ phase: 'delivery_failed', reason: `delivery_rejected:${delivery.code}` }) === 'trusted_not_executed') {
            rewinds += 1
            await new Promise(resolve => setTimeout(resolve, REWIND_BASE_DELAY_MS * rewinds))
            delivery = await deliverRun(request)
            if (delivery.ok) {
              log.warn?.(`workflow-execution: trusted pre-exec rejection rewound and redispatched for ${attempt.nodeVisitId} (rewind ${rewinds}/${MAX_DELIVERY_REWINDS})`)
            }
          }
          if (!delivery.ok && rewinds > 0) {
            log.error?.(`workflow-execution: trusted pre-exec rewind exhausted for ${attempt.nodeVisitId} after ${rewinds} bounded retries (${delivery.code}) — parking without B-2 responsibility registration`)
          }
        }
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
    }, hasQuiescentTurn, ownerResumeOps.prepareAttemptPlan, (attempt) => ownerResumeOps.canOwnerResume(attempt, ownerResumeOps.queryTurnReconciliation))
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
        // CTR-WEC1-004: the fresh locked fence refused a past-limit mint.
        // Escalate once from that exact predecessor and leave.
        if (attemptResult.attempt.escalation === undefined) {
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

  function queryTurnState(attempt) {
    return ownerResumeOps.queryTurnReconciliation(attempt)?.state
  }

  const ownerResumeOps = createOwnerAssistanceResumeOperations({
    fetchDuePage, resolvePrincipalToAgent, readInstanceDetail, readOwnerAssistanceResumeEvidence,
    resolveCallerCorrelation, getTurnReconciliation, deliverRun, buildInstruction, provenanceFor, duePageLimit: DUE_PAGE_LIMIT,
  })

  // Called under the ledger admission lock, before any generation mint.
  // Settlement may precede registry/fence cleanup. Retain legacy state-only
  // proof and Router's nullable defaults; explicit unknown evidence defers.
  function hasQuiescentTurn(attempt) {
    const result = ownerResumeOps.queryTurnReconciliation(attempt)
    if (result === null || typeof result !== 'object' || Array.isArray(result)
      || !['settled', 'evicted', 'restart_lost', 'never_existed'].includes(result.state)) return false
    const snapshot = result.snapshot
    if (snapshot === undefined) return true
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false
    if (snapshot.state !== undefined && snapshot.state !== result.state) return false
    return ['none', 'armed', 'cleared'].includes(snapshot.fenceState ?? 'none')
      && [null, 'settled'].includes(snapshot.recoveryState ?? null)
  }

  /** ONE authoritative settle probe: the instance detail read AS THE TARGET
   *  AGENT (its own canonical Principal; see judgment.js invariant). */
  async function probeSettle(attempt) {
    let read
    try { read = await readInstanceDetail({ agentId: attempt.delivered.agentId, workflowInstanceId: attempt.workflowInstanceId }) }
    catch { return { kind: 'unavailable', reason: 'settle_check_unavailable: instance detail dependency errored' } }
    if (!read.ok) {
      return { kind: 'unavailable', reason: `settle_check_unavailable: instance detail read failed (${read.code})` }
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
    const read = await readInstanceDetail({ agentId: attempt.delivered.agentId, workflowInstanceId: attempt.workflowInstanceId })
    if (!read.ok) {
      return { kind: 'unavailable', reason: `stale_check_unavailable: instance detail read failed (${read.code})` }
    }
    const judged = judgeStaleFromDetail({ body: read.body, nodeVisitId: attempt.nodeVisitId, workflowStateVersionAtDispatch: attempt.workflowStateVersionAtDispatch })
    if (judged.kind === 'recheck_required') await readbacks.schedule(attempt, 'version', 'version_changed_recheck_required')
    return judged
  }

  function reconcileDeliveries() {
    return ledger.inspectFresh(attempts => attempts.filter(attempt => attempt.delivered === undefined
      && (['planned', 'delivery_started'].includes(attempt.phase)
        || attempt.judgment === 'delivery_unverified'))
      .map(attempt => ({ ...reconcileDeliveryEvidence(attempt, resolveCallerCorrelation), observedAtMs: clock() })))
  }

  /** Reconcile ACTIVE attempts; blocked recovery uses the shared safe gate. */
  async function reconcileOnce() {
    // WPB R2-A port：reconcile 前故障观察导出（B3 reconcileFailureObservation）。
    if (reconcileFailureObservation !== undefined) await reconcileFailureObservation(ledger)
    const summary = { examined: 0, settled: [], needsReview: [], running: 0, blocked: 0, staleReentry: [], staleObservations: [], deliveryFailedReentry: [] }
    let candidates = await ledger.snapshotFresh(), refreshCandidates = false
    for (const attempt of candidates.filter(attempt => attempt.state === 'ACTIVE')) {
      if (attempt.phase !== 'planned' || attempt.retryReason !== 'owner_assistance_resolved') continue
      refreshCandidates = true
      try {
        await ledger.continuePlannedOwnerResume(attempt.nodeVisitId,
          (fresh) => ownerResumeOps.verifyPlannedOwnerResume(fresh),
          (fresh, { recordDeliveryStarted }) => ownerResumeOps.continuePlannedOwnerResume(fresh, recordDeliveryStarted))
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
        const turnState = queryTurnState(attempt)
        const verdict = judgeAttempt(attempt, { turnState })
        if (verdict.state === 'ACTIVE') {
          // A live-looking stale run requires positive business evidence; never settle on age alone.
          if (attempt.retryReason !== 'owner_assistance_resolved' && attempt.phase === 'run_delivered'
            && clock() - attempt.delivered.atMs >= staleNoProgressThresholdMs) {
            const stale = await judgeStale(attempt)
            if (stale.kind === 'stale_confirmed') {
              const recorded = await settleStale(attempt)
              retainStaleObservation(summary, recorded)
              if (recorded.committed) {
                summary.staleReentry.push(attempt.nodeVisitId)
                retainStaleObservation(summary, await maybeEscalateAtLimit(attempt))
                continue
              }
            }
          }
          summary.running += 1
          continue
        }
        // Terminal turn/lost linkage needs the settle probe; the
        // delivery_unverified verdict does not (there is nothing to probe).
        const settle = turnState !== undefined ? await probeSettle(attempt) : undefined
        const finalVerdict = settle !== undefined ? judgeAttempt(attempt, { turnState, settle }) : verdict
        if (finalVerdict.state === 'ACTIVE') {
          summary.running += 1
          continue
        }
        const recorded = await ledger.recordReconciled({
          nodeVisitId: attempt.nodeVisitId,
          expectedAttemptId: attempt.attemptId, expectedGeneration: attempt.generation ?? 1,
          expectedPhase: attempt.phase,
          verdict: finalVerdict.state,
          judgment: finalVerdict.judgment,
          reason: finalVerdict.reason,
        })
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
    for (const attempt of staleCandidates(candidates, staleNoProgressThresholdMs, clock())) {
      if (attempt.state !== 'NEEDS_REVIEW') continue
      if (readbacks.owns(attempt)) continue
      refreshCandidates = true
      try {
        const stale = await judgeStale(attempt)
        retainStaleObservation(summary, await reconcileTerminalCandidate(attempt, stale, summary.staleReentry))
      } catch (error) {
        log.error?.(`workflow-execution: stale re-entry check error for ${attempt.nodeVisitId}: ${error?.message ?? error}`)
      }
    }
    // CTR-WEC1-004: fast continuation uses the retry delay; durable UNKNOWN is excluded.
    if (refreshCandidates) candidates = await ledger.snapshotFresh()
    for (const attempt of runEndedCandidates(candidates, retryDelayMs, clock())) {
      if (readbacks.owns(attempt)) continue
      try {
        const stale = await judgeStale(attempt)
        retainStaleObservation(summary, await reconcileTerminalCandidate(attempt, stale, summary.staleReentry))
      } catch (error) {
        log.error?.(`workflow-execution: run-ended continuation check error for ${attempt.nodeVisitId}: ${error?.message ?? error}`)
      }
    }
    // WPB-B1（阶段 1.2）：delivery_failed NEEDS_REVIEW 候选的合法发现面——
    // 四条既有恢复环（ACTIVE 探测 / stale / run-ended / reconcileDeliveries）
    // 的过滤器全部排除该形态（静默孤儿 = Lean N1）。本环零状态写入：纯决策核
    // 恒判 effect_unknown → open_durable_reconciliation_no_redispatch，由 B-2
    // 责任链消费（责任登记 + eligibility 经原 dispatch_intent_id/原 op-key 回卷）。
    if (refreshCandidates) candidates = await ledger.snapshotFresh()
    for (const attempt of deliveryFailedReentryCandidates(candidates, retryDelayMs, clock())) {
      if (readbacks.owns(attempt)) continue
      const decision = decideDeliveryReentry(attempt)
      summary.deliveryFailedReentry.push({ nodeVisitId: attempt.nodeVisitId, ...decision })
      // WPB-B2 阶段 2B G2：发现面升级为跨进程登记（若装配了传输缝）。
      // 硬不变量保留：登记失败仅降级为日志（发现面永不丢失）、零新 prompt。
      if (typeof registerResponsibility === 'function') {
        try {
          const registration = toResponsibilityRegistration(attempt, decision)
          await registerResponsibility(registration)
          summary.deliveryFailedReentryRegistrations =
            (summary.deliveryFailedReentryRegistrations ?? 0) + 1
        } catch (error) {
          log.warn?.(`workflow-execution: responsibility registration deferred for ${attempt.nodeVisitId}: ${error?.message ?? error}`)
        }
      }
      log.warn?.(`workflow-execution: delivery_failed re-entry candidate surfaced for ${attempt.nodeVisitId} (${decision.action}; zero new prompt -- B-2 responsibility chain consumes)`)
    }
    // Re-read terminal delivery_unverified too: late original receipts remain
    // discoverable on every existing startup/poll, with no terminal writes.
    summary.recoveries = await reconcileBlocked()
    summary.readbacks = await readbacks.reconcile()
    summary.deliveryReconciliation = await reconcileDeliveries()
    return summary
  }

  /** Reconcile, then sweep due intents; malformed entries fail loudly. stop() drains this work. */
  function pollOnce() {
    const running = _pollOnceImpl()
    inflight = running
    return running.finally(() => { if (inflight === running) inflight = null })
  }
  async function _pollOnceImpl() {
    const reconciled = await reconcileOnce()
    // WPB R2-A port：itops 暂停 = 仅阻断新 admission（reconcile/settle 照常）。
    if (control.isPaused()) {
      return { ok: true, paused: true, reconciled, admissions: [], skipped: [], pages: 0, admissionBudget: { paused: true } }
    }
    const admissions = []
    const skipped = []
    let pages = 0
    const budget = admissionBudget.begin()
    let boundReached = false
    let boundSkipped = 0
    let cursor
    let drainedEarly = false
    const seenTuples = new Set()
    while (true) {
      if (stopped) {
        drainedEarly = true
        break
      }
      const page = await fetchDuePage({
        limit: DUE_PAGE_LIMIT,
        ...(cursor?.afterNextEligibleAt === undefined ? {} : { afterNextEligibleAt: cursor.afterNextEligibleAt }),
        ...(cursor?.afterDispatchIntentId === undefined ? {} : { afterDispatchIntentId: cursor.afterDispatchIntentId }),
      })
      if (!page.ok) {
        return { ok: false, phase: 'list_due_intents', code: page.code, reconciled, admissions, skipped, pages, drainedEarly }
      }
      pages += 1
      const items = Array.isArray(page.items) ? page.items : []
      const exhausted = items.length < DUE_PAGE_LIMIT
      const last = items[items.length - 1]
      if (!exhausted && (last === null || typeof last !== 'object'
        || typeof last.nextEligibleAt !== 'string' || last.nextEligibleAt === ''
        || typeof last.dispatchIntentId !== 'string' || last.dispatchIntentId === '')) {
        log.error?.('workflow-execution: due-feed cursor protocol violation (full page without a well-formed last record) — sweep stopped')
        return { ok: false, phase: 'due_feed_cursor', code: 'cursor_protocol_violation', reconciled, admissions, skipped, pages }
      }
      // Validate the whole page before WEC: any earlier tuple makes this
      // scan non-advancing. A later poll gets a new Set and starts at page one.
      for (const raw of items) {
        const tuple = JSON.stringify([raw?.nextEligibleAt, raw?.dispatchIntentId])
        if (seenTuples.has(tuple)) {
          log.error?.('workflow-execution: due-feed repeated tuple — sweep stopped before page admission')
          return { ok: false, phase: 'due_feed_cursor', code: 'cursor_not_advancing', reconciled, admissions, skipped, pages }
        }
      }
      for (const raw of items) seenTuples.add(JSON.stringify([raw?.nextEligibleAt, raw?.dispatchIntentId]))
      for (const raw of items) {
        const normalized = normalizeDueIntent(raw)
        if (!normalized.ok) {
          skipped.push({ reason: normalized.reason })
          log.warn?.(`workflow-execution: skipped malformed due record (${normalized.reason})`)
          continue
        }
        if (!budget.take(normalized.intent.nodeVisitId)) {
          boundReached = true
          boundSkipped += 1
          continue
        }
        // WPB R2-A port：依赖就绪门（B3 prepareAdmission/dependency-backoff）——
        // 未就绪即推迟，绝不 mint；门内已解析的 agent 身份复用入 admission。
        if (control.isPaused()) {
          admissions.push({ action: 'paused', nodeVisitId: normalized.intent.nodeVisitId })
          continue
        }
        let prepared
        if (prepareAdmission !== undefined) {
          let dependency
          try { dependency = await prepareAdmission({ intent: normalized.intent, resolvePrincipalToAgent }) }
          catch { dependency = { ready: false, reason: 'dependency_state_unavailable' } }
          if (dependency?.ready !== true || control.isPaused()) {
            admissions.push({
              action: 'deferred_dependency',
              nodeVisitId: normalized.intent.nodeVisitId,
              reason: dependency?.ready === true ? 'admission_paused' : dependency?.reason ?? 'dependency_unknown',
              ...(dependency?.nextCheckAt === undefined ? {} : { nextCheckAt: dependency.nextCheckAt }),
            })
            budget.recordResult('deferred_dependency')
            continue
          }
          if (typeof dependency.agentId === 'string' && dependency.agentId !== '') {
            prepared = { ok: true, agentId: dependency.agentId }
          }
        }
        try {
          const result = await admitDueIntent(normalized.intent, budget.recordCreated, prepared)
          admissions.push(result)
          budget.recordResult(result.action)
        } catch (error) {
          log.error?.(`workflow-execution: admission error: ${error?.message ?? error}`)
          admissions.push({ action: 'engine_error', error: String(error?.message ?? error) })
          budget.recordUnknown()
        }
      }
      if (exhausted) break
      cursor = { afterNextEligibleAt: last.nextEligibleAt, afterDispatchIntentId: last.dispatchIntentId }
    }
    if (!drainedEarly) budget.finish()
    if (boundReached) {
      log.warn?.(`workflow-execution: bounded admission probes (${JSON.stringify(budget.stats)}); ${boundSkipped} due intents deferred to a later probe rotation`)
    }
    return { ok: true, reconciled, admissions, skipped, pages, admissionBudget: { ...budget.stats } }
  }


  // ── interval runner (mirrors the scheduler's single-flight tick) ────────
  let timer
  let ticking = false
  let stopped = false
  let inflight = null
  let startupReconcile = null
  async function tick() {
    if (ticking) return
    ticking = true
    try {
      const result = await pollOnce()
      if (!result.ok) {
        log.warn?.(`workflow-execution: poll pass failed at ${result.phase} (${result.code}) — will retry next tick`)
      }
    } catch (error) {
      log.error?.(`workflow-execution: poll tick failed: ${error?.message ?? error}`)
    } finally {
      ticking = false
    }
  }
  function trackedTick() {
    // T42 r2: a busy tick starts NO work — the previous poll still owns the
    // drain. Return the active drain promise instead of letting this no-op
    // tick clobber (and instantly clear) the attribution: pre-r2, inflight
    // was overwritten with the busy no-op promise, stop() saw nothing
    // running, and the real poll continued unsupervised past shutdown.
    if (ticking) return inflight ?? Promise.resolve()
    const running = tick()
    inflight = running
    return running.finally(() => { if (inflight === running) inflight = null })
  }

  // CTR-WAE-013: explicit control-plane recovery over the same injected seams.
  const { recoverAttempt, reconcileBlocked } = createRecoveryOperation({
    clock, config,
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
    pollOnce,
    reconcileOnce,
    reconcileDeliveries,
    admitDueIntent,
    recoverAttempt,
    /** WPB R2-A port：itops 运行控制面（仅阻断新 admission；持久化于 admission-control.json）。 */
    pauseAdmission: (reason) => control.pause(reason),
    resumeAdmission: () => control.resume(),
    admissionStatus: () => control.status(),
    /** CTR-WEC1-006: coalesce kicks with the single-flight poll; a lost kick is harmless. */
    kick() {
      if (ticking || inflight !== null) return { ok: true, coalesced: true }
      void trackedTick()
      return { ok: true, kicked: true }
    },
    /** Arm the interval loop (+ one immediate reconcile catch-up). */
    start({ intervalMs = DEFAULT_POLL_INTERVAL_MS, catchup = true } = {}) {
      if (timer !== undefined) return
      if (catchup) {
        // T42 r2: the startup reconcile is drain-owned like any poll pass —
        // tracked so stop() awaits it (pre-r2 it was void fire-and-forget
        // outside drain ownership).
        startupReconcile = reconcileOnce().catch((error) => log.error?.(`workflow-execution: startup reconcile failed: ${error?.message ?? error}`))
        startupReconcile.finally(() => { startupReconcile = null })
      }
      timer = setInterval(() => { void trackedTick() }, intervalMs)
      timer.unref?.()
      log.log?.(`workflow-execution: poll loop armed (intervalMs=${intervalMs})`)
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
      stopped = true
      // Bounded drain (CTR — DSH_SHUTDOWN_CONTRACT; r2 per T42): await every
      // outstanding engine operation — the active poll pass AND the startup
      // reconcile (previously void fire-and-forget outside drain ownership).
      // Without either this resolves immediately. Callers that await stop()
      // get a truthful "nothing is still running" result.
      const draining = [inflight, startupReconcile].filter(Boolean)
      if (draining.length) return Promise.all(draining.map((p) => p.catch(() => {})))
      return Promise.resolve()
    },
    snapshot: () => ledger.snapshot(),
  }
}

/** Keep rejected old facts reviewable without appending them to the new attempt. */
function retainStaleObservation(summary, result) {
  if (result?.action === 'stale_observation') summary.staleObservations.push(result)
}
