/**
 * @agent-core/production-runtime/src/workflow-execution-runtime.js — the
 * production wiring for WORKFLOW_AGENT_EXECUTION_V2 (whole-authority successor of V1; mount + start/stop + the ONE control-plane recovery pass-through).
 *
 * This file owns ONLY the real-I/O seam injection; every semantic lives in
 * packages/workflow-execution (engine/ledger/judgment) and the reused seams:
 *
 *   due feed          broker gateway `workflow_dispatch_intents.list_ready`
 *                     (the poller Principal holds the GLOBAL_SCHEDULER_READ
 *                     binding server-side; the gateway does token+HTTP —
 *                     no second HTTP client, no new scope handling). The
 *                     engine sweeps pages via the svc-workflow keyset
 *                     continuation (afterNextEligibleAt +
 *                     afterDispatchIntentId) until a short page.
 *   assignee mapping  `agentPrincipalResolutionAccess` (AGENT_CORE_EXACT_
 *                     PRINCIPAL_AGENT_RESOLUTION_V1 — auth-service authority
 *                     + local definition deliverability, invoked trusted and
 *                     in-process with the poller as the caller identity)
 *   Run admission     router.deliver({requestId, agentId, sessionMode:'main',
 *                     message}, {messageOrigin}) — the ONE admission seam,
 *                     with the trusted `workflow_execution` provenance
 *                     sidecar (WORKFLOW_AGENT_EXECUTION_V2 (inherited from V1) Router shape)
 *   run outcome       router.getTurnReconciliation / resolveCallerCorrelation
 *                     (the Router reconciliation store; never reply text)
 *   settle probe      broker gateway `workflow_instance_detail.read` AS THE
 *                     TARGET AGENT (visibility invariant: restricted view
 *                     mechanically proves our visit is no longer current)
 *   stale re-entry    WORKFLOW_STALE_REENTRY_V1: the SAME settle-probe read
 *                     is the stale evidence source (visit current + version
 *                     unchanged). Redispatch is READ-ONLY gated on the
 *                     superseded execution's reconciliation state — it defers
 *                     while the record is still an active unknown (fence
 *                     untouched) and proceeds only on exact-termination
 *                     convergence. Threshold:
 *                     DSH_WORKFLOW_STALE_NO_PROGRESS_MS (default 1h).
 *
 * The mount is fail-closed by configuration: without a poller agent id the
 * ledger still loads (evidence stays readable) but the engine never polls,
 * and start() logs the honest disabled line — it never fakes liveness.
 */

import { AdmissionPauseControl, createDependencyBackoff, ExecutionLedger, createWorkflowExecutionEngine, createForumProjection, DEFAULT_MAX_ATTEMPTS_PER_VISIT } from '../../workflow-execution/src/index.js'
import { resolveCredentialMetadata } from '../../broker/src/credential-store.js'
import { normalizeDueIntent } from '../../workflow-execution/src/judgment.js'
import { wakeDomainOwnerAssistanceReview } from './workflow/owner-assistance-review-wake.js'

export const WORKFLOW_EXECUTION_POLLER_AGENT_ID_ENV = 'WORKFLOW_EXECUTION_POLLER_AGENT_ID'
// WPB R2-A port（B3 档 3a 运行控制）：system poller 显式开关/专用身份 + dueWake + pollGovern。
const SYSTEM_POLLER_ENABLED_ENV = 'WORKFLOW_EXECUTION_SYSTEM_POLLER_ENABLED'
const SYSTEM_POLLER_AGENT_ID_ENV = 'WORKFLOW_EXECUTION_SYSTEM_POLLER_AGENT_ID'
const DUE_WAKE_ENABLED_ENV = 'WORKFLOW_DUE_WAKE_ENABLED'
const POLL_GOVERN_ENABLED_ENV = 'POLL_GOVERN_ENABLED'
const enabledFlag = (configValue, envName) => configValue ?? process.env[envName] === '1'
const isAgentId = (value) => typeof value === 'string' && /^agt_[A-Za-z0-9_-]+$/.test(value)
export const WORKFLOW_STALE_NO_PROGRESS_MS_ENV = 'DSH_WORKFLOW_STALE_NO_PROGRESS_MS'
export const WORKFLOW_MAX_ATTEMPTS_PER_VISIT_ENV = 'DSH_WORKFLOW_MAX_ATTEMPTS_PER_VISIT'
export const WORKFLOW_RETRY_DELAY_MS_ENV = 'DSH_WORKFLOW_RETRY_DELAY_MS'
const DUE_FEED_LIMIT = 100 // svc-workflow hard cap (1..100)

/** Positive-integer env resolution; undefined/'' → fallback, garbage → fail loud. */
function resolvePositiveInt({ configValue, envValue, fallback, name }) {
  const raw = configValue ?? envValue
  if (raw === undefined || raw === '') return fallback
  const parsed = typeof raw === 'number' ? raw : (/^\d+$/.test(String(raw).trim()) ? Number.parseInt(String(raw), 10) : NaN)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new TypeError(`workflow-execution-runtime: ${name} must be a positive integer (got ${JSON.stringify(raw)})`)
  }
  return parsed
}

/**
 * WORKFLOW_STALE_REENTRY_V1 CTR-SRE-002 threshold wiring: explicit config
 * wins, then the env, then the 1h default. Fail-loud on a non-positive-
 * integer (a silently-degraded threshold would be an invisible policy
 * change). Callers SHOULD keep it above the router's turn deadline so the
 * unknown marking always precedes any stale evaluation.
 */
export function resolveStaleNoProgressThresholdMs({ configValue, envValue } = {}) {
  const raw = configValue ?? envValue
  if (raw === undefined || raw === '') return 3_600_000
  const parsed = typeof raw === 'number' ? raw : (/^\d+$/.test(String(raw).trim()) ? Number.parseInt(String(raw), 10) : NaN)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new TypeError(`workflow-execution-runtime: stale threshold must be a positive integer (got ${JSON.stringify(raw)})`)
  }
  return parsed
}

/**
 * @param {object} deps
 * @param {object} deps.ctx - cordis context (brokerGateway / agentPrincipal-
 *   ResolutionAccess services are read at mount time, after their rows).
 * @param {object} deps.layout - resolveProductionLayout() output.
 * @param {object} deps.router - the composed agent-router service.
 * @param {object} deps.log - { log, warn, error }.
 * @param {object} [deps.config] - { pollerAgentId?, maxAdmissionsPerPoll?,
 *   intervalMs?, staleNoProgressThresholdMs? }; pollerAgentId falls back to
 *   WORKFLOW_EXECUTION_POLLER_AGENT_ID, the stale threshold to
 *   DSH_WORKFLOW_STALE_NO_PROGRESS_MS, then 1h.
 */
export async function wakeDomainOwnerAssistance(payload) {
  const { router, principalAccess, pollerAgentId, workflowInstanceId, nodeVisitId, assistanceCaseId, ownerPrincipalId, reason, phase } = payload
  if (phase === 'GOVERNANCE_CHILD_REVIEW') return wakeDomainOwnerAssistanceReview(payload)
  if (phase !== undefined) return { ok: false, code: 'invalid_owner_wake_phase' }
  if (typeof assistanceCaseId !== 'string' || assistanceCaseId === '') {
    return { ok: false, code: 'assistance_case_missing' }
  }
  if (typeof ownerPrincipalId !== 'string' || ownerPrincipalId === '') {
    return { ok: false, code: 'owner_principal_missing' }
  }
  const resolved = await principalAccess.handlers.agent_resolve_principal.resolve(
    { principalId: ownerPrincipalId },
    { callerAgentId: pollerAgentId },
  )
  if (!resolved?.ok || typeof resolved.result?.agentId !== 'string') {
    return { ok: false, code: resolved?.error?.code ?? 'owner_resolution_failed', detail: resolved?.error?.detail }
  }

  const ownerAgentId = resolved.result.agentId
  const requestId = `wfassist-${assistanceCaseId}`
  const correlation = `workflow-assistance:${assistanceCaseId}`
  const existing = typeof router.resolveCallerCorrelation === 'function'
    ? router.resolveCallerCorrelation({ requestId })
    : undefined
  if (existing?.state === 'pending' || existing?.state === 'settled') {
    return { ok: true, ownerAgentId, requestId, reused: true }
  }

  const message = [
    '[WORKFLOW_OWNER_ASSISTANCE]',
    `Workflow ${workflowInstanceId} node visit ${nodeVisitId} is OWNER_PENDING (${reason ?? 'ATTENTION_REQUIRED'}).`,
    `Assistance case: ${assistanceCaseId}.`,
    'You are the enabled Domain Owner. Do not take over the original assignee execution by default.',
    'Use workflow_assistance_read owner_inbox/detail to inspect the case and existing evidence.',
    'If governance work is needed, inspect exact published Definition Context/terminal schemas and case facts with workflow_definition_read; select one same-Domain version and acceptance transition by acceptance-task fit, never names. Unresolved ambiguity stops before mutation. Use workflow_assistance_action create_and_bind_governance_child once atomically. On ambiguous response read the exact case detail and match child/version/binding/acceptance digest/prerequisite; unproven commit remains UNKNOWN with no replacement or new-key call.',
    'If you can remove the blocker, use workflow_assistance_action resolve. If Domain Owner handling is insufficient, explicitly use escalate_to_human.',
    'Do not claim workflow completion unless the authoritative workflow transition/receipt says so.',
  ].join('\n')

  try {
    const receipt = await router.deliver(
      { requestId, agentId: ownerAgentId, sessionMode: 'main', message },
      { messageOrigin: Object.freeze({ kind: 'inter_agent', sourceAgentId: pollerAgentId, correlation }) },
    )
    return { ok: true, ownerAgentId, requestId, sessionId: receipt?.sessionId }
  } catch (error) {
    const after = typeof router.resolveCallerCorrelation === 'function'
      ? router.resolveCallerCorrelation({ requestId })
      : undefined
    if (after?.state === 'pending' || after?.state === 'settled') {
      return { ok: true, ownerAgentId, requestId, reused: true }
    }
    return {
      ok: false,
      code: error?.code ?? error?.status ?? 'owner_wake_failed',
      detail: String(error?.message ?? error).slice(0, 200),
    }
  }
}

// recoveryObserver：B3 recovery-failure-observer 实例（prepare/reconcile）。
export function mountWorkflowExecutionRuntime({ ctx, layout, router, log, config = {}, recoveryObserver }) {
  if (ctx === undefined || layout === undefined || router === undefined || log === undefined) {
    throw new TypeError('workflow-execution-runtime: ctx, layout, router and log are required')
  }
  const gateway = ctx.get('brokerGateway')
  const principalAccess = ctx.get('agentPrincipalResolutionAccess')
  const assistanceResumeEvidenceAccess = ctx.get('workflowAssistanceResumeEvidenceAccess')
  const responsibilityRegistrationAccess = ctx.get('workflowResponsibilityRegistrationAccess')
  // Runtime-owned Workflow execution context: the exact Router turn is bound
  // to the trusted workflow_execution provenance at delivery time. Fixed
  // Operations and Progress Checkpoints both resolve this mapping; model args
  // can never mint workflow/node/attempt coordinates.
  const workflowExecutionContextAccess = ctx.get('workflowExecutionContextAccess')
  if (gateway === undefined) throw new TypeError('workflow-execution-runtime: brokerGateway service missing — mount after applyBroker')
  if (principalAccess?.handlers?.agent_resolve_principal?.resolve === undefined) {
    throw new TypeError('workflow-execution-runtime: agentPrincipalResolutionAccess service missing — mount after its provide')
  }

  const ledger = new ExecutionLedger({
    dir: layout.workflowExecutionDir,
    log,
    resolveManagedAttempt: async ({ ownerPrincipalId, workflowInstanceId, nodeVisitId }) => {
      const caller = config.pollerAgentId ?? process.env[WORKFLOW_EXECUTION_POLLER_AGENT_ID_ENV]
      const resolved = await principalAccess.handlers.agent_resolve_principal.resolve({ principalId: ownerPrincipalId }, { callerAgentId: caller })
      if (!resolved?.ok || !resolved.result?.agentId) return undefined
      const read = await gateway.execute({ capabilityId: 'workflow_owner_obligation', operation: 'read', args: { workflowInstanceId } }, { agentId: resolved.result.agentId })
      if (!read?.ok) return read?.error?.code === 'owner_obligation_not_managed' ? false : undefined
      const m = read.result
      return m?.version === 1 && m.workflowInstanceId === workflowInstanceId
        && ['INTAKE', 'REVIEW', 'DEPENDENCY'].includes(m.managedKind) && m.state === 'ACTIVE'
        && m.currentNode?.nodeVisitId === nodeVisitId ? true : undefined
    },
    // WORKFLOW_EXECUTION_CONTROL_V1 CTR-WEC1-004: the attempt limit lives on
    // the fence itself (admission policy; replay of old files unchanged).
    maxAttemptsPerVisit: resolvePositiveInt({
      configValue: config.maxAttemptsPerVisit,
      envValue: process.env[WORKFLOW_MAX_ATTEMPTS_PER_VISIT_ENV],
      fallback: DEFAULT_MAX_ATTEMPTS_PER_VISIT,
      name: 'maxAttemptsPerVisit',
    }),
  })
  // WPB R2-A port：itops 暂停控制（持久化 admission-control.json；仅阻断新 admission）。
  const admissionControl = new AdmissionPauseControl({ file: `${layout.workflowExecutionDir}/admission-control.json` })
  const pollerAgentId = config.pollerAgentId ?? process.env[WORKFLOW_EXECUTION_POLLER_AGENT_ID_ENV]
  const legacyEnabled = typeof pollerAgentId === 'string' && pollerAgentId !== ''
  const useSystemPoller = enabledFlag(config.dedicatedPollerEnabled, SYSTEM_POLLER_ENABLED_ENV) === true
  const dedicatedAgentId = config.systemPollerAgentId ?? process.env[SYSTEM_POLLER_AGENT_ID_ENV]
  const systemReady = isAgentId(dedicatedAgentId)
    && dedicatedAgentId !== pollerAgentId && dedicatedAgentId !== 'agt_hr-agent'
  const enabled = useSystemPoller ? systemReady : legacyEnabled
  const dueCaller = useSystemPoller ? dedicatedAgentId : pollerAgentId
  const dueWakeEnabled = enabledFlag(config.dueWakeEnabled, DUE_WAKE_ENABLED_ENV) === true
  const pollGovernEnabled = enabledFlag(config.pollGovernEnabled, POLL_GOVERN_ENABLED_ENV) === true
  const errors = { ok: false, code: 'poller_unconfigured' }
  const resolveFor = async (callerAgentId, principalId, access = principalAccess) => {
    const res = await access.handlers.agent_resolve_principal.resolve({ principalId }, { callerAgentId })
    if (!res.ok) return { ok: false, code: res.error?.code ?? 'resolve_failed', detail: res.error?.detail }
    return { ok: true, agentId: res.result.agentId }
  }
  const staleNoProgressThresholdMs = resolveStaleNoProgressThresholdMs({
    configValue: config.staleNoProgressThresholdMs,
    envValue: process.env[WORKFLOW_STALE_NO_PROGRESS_MS_ENV],
  })
  const retryDelayMs = resolvePositiveInt({
    configValue: config.retryDelayMs,
    envValue: process.env[WORKFLOW_RETRY_DELAY_MS_ENV],
    fallback: undefined,
    name: 'retryDelayMs',
  })

  const wakeOwnerAssistance = async (payload) => {
    // WPB R2-A 偏差声明①（对齐 B3）：wake 以 legacy poller 身份投递；system-only 象限关闭。
    if (!legacyEnabled) return { ok: false, code: 'poller_unconfigured' }
    return wakeDomainOwnerAssistance({
      router,
      principalAccess,
      pollerAgentId,
      workflowInstanceId: payload.workflowInstanceId,
      nodeVisitId: payload.nodeVisitId,
      assistanceCaseId: payload.assistanceCaseId,
      ownerPrincipalId: payload.ownerPrincipalId,
      reason: payload.reason,
      phase: payload.phase,
      ownerBindingId: payload.ownerBindingId,
      reviewWakeId: payload.reviewWakeId,
      bindingId: payload.bindingId,
      governanceChildInstanceId: payload.governanceChildInstanceId,
      childNodeVisitId: payload.childNodeVisitId,
      childDefinitionVersionId: payload.childDefinitionVersionId,
      childTerminalEventId: payload.childTerminalEventId,
      acceptanceTransitionId: payload.acceptanceTransitionId,
      acceptanceContractDigest: payload.acceptanceContractDigest,
      childSubmissionId: payload.childSubmissionId,
      childSubmissionDigest: payload.childSubmissionDigest,
    })
  }

  const engine = createWorkflowExecutionEngine({
    ledger,
    // WPB R2-A port：运行控制注入（pause/pollGovern/recovery observation）。
    admissionControl,
    prepareRecoveryObservation: recoveryObserver?.prepare,
    reconcileFailureObservation: recoveryObserver?.reconcile,
    ...(pollGovernEnabled ? {
      prepareAdmission: (() => {
        const check = createDependencyBackoff({
          dir: `${layout.workflowExecutionDir}/dependency-backoff`,
          callerAgentId: dueCaller,
          readCredentialMetadata: config.readCredentialMetadata ?? ((agentId) => resolveCredentialMetadata(agentId)),
        })
        return ({ intent }) => check({
          intent,
          resolvePrincipalToAgent: (principalId) => enabled
            ? resolveFor(dueCaller, principalId, config.preAdmissionPrincipalAccess)
            : errors,
        })
      })(),
    } : {}),
    log,
    config: {
      automaticRecoveryEnabled: enabled,
      ...(config.maxAdmissionsPerPoll === undefined ? {} : { maxAdmissionsPerPoll: config.maxAdmissionsPerPoll }),
      staleNoProgressThresholdMs,
      coalesceTrailing: dueWakeEnabled,
      ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
    },
    // WPB-B2 G2：第四环发现面跨进程登记（poller 身份取令牌；失败仅降级日志）。
    ...(typeof responsibilityRegistrationAccess === 'function' && enabled
      ? { registerResponsibility: (registration) => responsibilityRegistrationAccess({ agentId: pollerAgentId, registration }) }
      : {}),
    // WORKFLOW_STALE_REENTRY_V1 r2: no router seam is injected — the r1
    // resolveStaleTurn pass-through was removed per independent review. The
    // engine's quiescence gate reads the EXISTING router seams
    // (getTurnReconciliation / resolveCallerCorrelation) and defers the
    // generation N+1 delivery until the superseded execution is provably
    // no longer an active unknown; fence lifecycle stays untouched.
    fetchDuePage: async ({ afterNextEligibleAt, afterDispatchIntentId } = {}) => {
      if (!enabled) return { ok: false, code: 'poller_unconfigured', detail: `set ${WORKFLOW_EXECUTION_POLLER_AGENT_ID_ENV} to enable the due-feed poller` }
      // Keyset continuation (CTR-WAE-001b): the engine only ever supplies
      // BOTH-or-NEITHER cursor params, and the strings are the EXACT
      // previously returned values (never reformatted).
      const args = { limit: DUE_FEED_LIMIT }
      if (afterNextEligibleAt !== undefined) args.afterNextEligibleAt = afterNextEligibleAt
      if (afterDispatchIntentId !== undefined) args.afterDispatchIntentId = afterDispatchIntentId
      const res = await gateway.execute(
        { capabilityId: 'workflow_dispatch_intents', operation: 'list_ready', args },
        { agentId: dueCaller },
      )
      if (!res.ok) return { ok: false, code: res.error?.code ?? 'dispatch_intents_failed', detail: res.error?.detail }
      const items = res.result?.items
      if (!Array.isArray(items) || items.length > DUE_FEED_LIMIT
        || items.some(item => item?.readinessStatus !== 'READY')) {
        return { ok: false, code: 'invalid_ready_projection' }
      }
      const dueItems = items.map(({ readinessStatus, ...due }) => due)
      const tuples = new Set()
      for (const due of dueItems) {
        const tuple = JSON.stringify([due.nextEligibleAt, due.dispatchIntentId])
        if (!normalizeDueIntent(due).ok || tuples.has(tuple)
          || (due.nextEligibleAt === afterNextEligibleAt && due.dispatchIntentId === afterDispatchIntentId)) {
          return { ok: false, code: 'invalid_ready_projection' }
        }
        tuples.add(tuple)
      }
      return { ok: true, items: dueItems }
    },
    resolvePrincipalToAgent: (principalId) => !useSystemPoller || enabled ? resolveFor(dueCaller, principalId) : errors,
    // WPB R2-A port：system-poller 模式下恢复路径走 legacy poller 身份。
    ...(useSystemPoller ? {
      resolveRecoveryPrincipalToAgent: (principalId) => legacyEnabled ? resolveFor(pollerAgentId, principalId) : errors,
    } : {}),
    deliverRun: async ({ requestId, agentId, message, messageOrigin }) => {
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
        return { ok: false, code: error?.code ?? 'delivery_failed', detail: String(error?.message ?? error).slice(0, 200) }
      }
    },
    getTurnReconciliation: (handle) => router.getTurnReconciliation(handle),
    ...(typeof router.resolveCallerCorrelation === 'function'
      ? { resolveCallerCorrelation: ({ requestId }) => router.resolveCallerCorrelation({ requestId }) }
      : {}),
    readInstanceDetail: async ({ agentId, workflowInstanceId }) => {
      const res = await gateway.execute(
        { capabilityId: 'workflow_instance_detail', operation: 'read', args: { workflowInstanceId } },
        { agentId: agentId ?? pollerAgentId },
      )
      if (!res.ok) return { ok: false, code: res.error?.code ?? 'instance_detail_failed', detail: res.error?.detail }
      return { ok: true, body: res.result }
    },
    readOwnerAssistanceResumeEvidence: async (args) => {
      if (!legacyEnabled || typeof assistanceResumeEvidenceAccess !== 'function') return { ok: false, code: 'poller_unconfigured' }
      return assistanceResumeEvidenceAccess({ callerAgentId: pollerAgentId, ...args })
    },
    // WORKFLOW_EXECUTION_CONTROL_V1 CTR-WEC1-005: the ONE escalation seam —
    // svc-workflow's system execution-escalation ingress, called as the
    // poller principal (GLOBAL_SCHEDULER_READ bound server-side).
    escalateAttemptLimit: async (payload) => {
      if (!legacyEnabled) return { ok: false, code: 'poller_unconfigured' }
      const res = await gateway.execute(
        {
          capabilityId: 'workflow_execution_escalation',
          operation: 'create',
          args: {
            workflowInstanceId: payload.workflowInstanceId,
            nodeVisitId: payload.nodeVisitId,
            reason: payload.reason,
            attemptCount: payload.attemptCount,
            lastAttemptId: payload.lastAttemptId,
            dispatchIntentId: payload.dispatchIntentId,
          },
        },
        { agentId: pollerAgentId },
      )
      if (!res.ok) return { ok: false, code: res.error?.code ?? 'escalation_failed', detail: res.error?.detail }
      const ownerWake = await wakeOwnerAssistance({
        workflowInstanceId: payload.workflowInstanceId,
        nodeVisitId: payload.nodeVisitId,
        assistanceCaseId: res.result?.assistanceCaseId,
        ownerPrincipalId: res.result?.ownerPrincipalId,
        reason: payload.reason,
      })
      if (!ownerWake.ok) {
        return { ok: false, code: ownerWake.code ?? 'owner_wake_failed', detail: ownerWake.detail }
      }
      return {
        ok: true,
        escalated: res.result?.escalated,
        assistanceCaseId: res.result?.assistanceCaseId,
        ownerPrincipalId: res.result?.ownerPrincipalId,
        ownerAgentId: ownerWake.ownerAgentId,
      }
    },
  })

  // WORKFLOW_EXECUTION_CONTROL_V1 CTR-WEC1-007: the forum execution-event
  // projection. It NEVER creates threads (svc owns the canonical binding)
  // and never touches execution decisions; disabled-honest when no poller
  // principal is configured (the gateway needs a caller identity).
  const forumProjection = createForumProjection({
    dir: layout.workflowExecutionDir,
    log,
    resolveThread: async ({ workflowInstanceId }) => {
      if (!legacyEnabled) return { ok: false, code: 'poller_unconfigured' }
      const res = await gateway.execute(
        {
          // WORKFLOW_EXECUTION_CONTROL_V1 CTR-WEC1-007: the canonical-thread
          // resolution rides the EXISTING forum_list_threads capability whose
          // list operation this Spec widened with contextType/contextId.
          capabilityId: 'forum_list_threads',
          operation: 'list',
          args: { contextType: 'workflow_instance', contextId: workflowInstanceId, limit: 1 },
        },
        { agentId: pollerAgentId },
      )
      if (!res.ok) return { ok: false, code: res.error?.code ?? 'forum_threads_failed' }
      const items = Array.isArray(res.result?.items) ? res.result.items : []
      const thread = items.find((t) => t?.contextType === 'workflow_instance' && t?.contextId === workflowInstanceId)
      return { ok: true, threadId: typeof thread?.id === 'string' ? thread.id : null }
    },
    loadPostedKeys: async ({ threadId }) => {
      if (!legacyEnabled) return { ok: false, code: 'poller_unconfigured' }
      const res = await gateway.execute(
        {
          capabilityId: 'forum_read_transcript',
          operation: 'read',
          args: { threadId, format: 'json' },
        },
        { agentId: pollerAgentId },
      )
      if (!res.ok) return { ok: false, code: res.error?.code ?? 'forum_transcript_failed' }
      const transcript = res.result
      if (transcript?.thread?.id !== threadId || !Array.isArray(transcript.messages)) {
        return { ok: false, code: 'forum_transcript_shape' }
      }
      return {
        ok: true,
        keys: transcript.messages
          .map((message) => message?.metadata?.eventKey)
          .filter((key) => typeof key === 'string'),
      }
    },
    postMessage: async ({ threadId, content, kind, metadata }) => {
      if (!legacyEnabled) return { ok: false, code: 'poller_unconfigured' }
      const res = await gateway.execute(
        {
          // CTR-WEC1-007: messages are ordinary reviewer-safe comments via
          // the EXISTING forum_reply capability (kind=comment + metadata).
          capabilityId: 'forum_reply',
          operation: 'reply',
          args: { threadId, content, kind, metadata },
        },
        { agentId: pollerAgentId },
      )
      return res.ok ? { ok: true } : { ok: false, code: res.error?.code ?? 'forum_reply_failed' }
    },
  })

  let recoveryOnlyTimer
  let recoveryOnlyRun
  function scanWhenPollerDisabled() {
    if (recoveryObserver?.reconcile === undefined || recoveryOnlyRun !== undefined) return
    recoveryOnlyRun = recoveryObserver.reconcile(ledger).finally(() => { recoveryOnlyRun = undefined })
  }

  return {
    engine,
    ledger,
    pollerAgentId,
    enabled,
    dueCaller,
    dueWakeEnabled,
    staleNoProgressThresholdMs,
    forumProjection,
    wakeOwnerAssistance,
    /**
     * THE ONE controlled recovery operation (V2 CTR-WAE-013), surfaced as a
     * runtime-component method ONLY: the control plane (Owner/operator seam)
     * may call it with an explicit authorityRef. It is deliberately NOT a
     * broker capability/tool manifest, NOT reachable from any Agent tool
     * surface. The enabled poller also invokes this same gate through its
     * internal accepted-rule authorization, with durable blocked checks.
     */
    recoverAttempt: (args) => engine.recoverAttempt(args),
    // WPB R2-A port：dueWake（latency-only kick）+ itops 运行控制面透出。
    wakeDue: () => enabled && dueWakeEnabled ? engine.kick() : { ok: false, code: 'not_ready' },
    pauseAdmission: (reason) => engine.pauseAdmission(reason),
    resumeAdmission: () => engine.resumeAdmission(),
    admissionStatus: () => engine.admissionStatus(),
    /** Start the poll loop (+ forum projection); no-op, honestly logged, when unconfigured. */
    start({ intervalMs } = {}) {
      if (!enabled) {
        // WPB R2-A port：poller 关闭时 shadow 重建扫描照常（本地、不依赖 Auth）。
        if (recoveryObserver?.reconcile !== undefined && recoveryOnlyTimer === undefined) {
          scanWhenPollerDisabled()
          recoveryOnlyTimer = setInterval(scanWhenPollerDisabled, intervalMs ?? 30_000)
          recoveryOnlyTimer.unref?.()
        }
        if (legacyEnabled) forumProjection.start()
        log.warn(`workflow-execution: poller disabled — unconfigured ${useSystemPoller ? SYSTEM_POLLER_AGENT_ID_ENV : WORKFLOW_EXECUTION_POLLER_AGENT_ID_ENV} (ledger at ${layout.workflowExecutionDir} stays evidence-only)`)
        return
      }
      engine.start({ ...(intervalMs === undefined ? {} : { intervalMs }) })
      if (legacyEnabled) forumProjection.start()
      log.log(`workflow-execution: poller enabled (agent ${dueCaller}, due feed limit ${DUE_FEED_LIMIT})`)
    },
    stop() {
      // DSH_SHUTDOWN_CONTRACT (Phase A): the engine's stop() returns the
      // bounded drain promise; compose.stop() awaits THIS method before
      // scheduler.stop() and ctx.disposeAll(), so the drain semantics must
      // propagate — dropping the promise made the await resolve while a poll
      // was still in flight (late delivery into a disposed Router became
      // reachable). WORKFLOW_EXECUTION_CONTROL_V1 (main): the forum
      // projection loop stops with it (synchronous timer clear).
      const draining = engine.stop()
      forumProjection.stop()
      if (recoveryOnlyTimer !== undefined) {
        clearInterval(recoveryOnlyTimer)
        recoveryOnlyTimer = undefined
      }
      return recoveryOnlyRun === undefined ? draining : Promise.all([draining, recoveryOnlyRun])
    },
  }
}
