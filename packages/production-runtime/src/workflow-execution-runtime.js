import { registeredProfile } from './workflow/assignment-profile.js'
/**
 * @agent-core/production-runtime/src/workflow-execution-runtime.js — the
 * production wiring for WORKFLOW_AGENT_EXECUTION_V2 (whole-authority successor of V1; mount + start/stop + the ONE control-plane recovery pass-through).
 *
 * Inject real I/O. The engine, ledger and judgments live in workflow-execution.
 * Broker workflow_dispatch_intents.list_ready uses the configured poller,
 * principal resolution and keyset continuation.
 * Run admission uses the sole Router delivery seam with trusted provenance.
 * Reconciliation and stale re-entry rely on exact Router termination and
 * workflow_instance_detail.read under the target Agent, never reply text.
 *
 * The mount is fail-closed by configuration: without a poller agent id the
 * ledger still loads (evidence stays readable) but the engine never polls,
 * and start() logs the honest disabled line — it never fakes liveness.
 */

import { createReceiptRecovery } from '../../workflow-execution/src/recovery/restart/confirmation.js'
import { bindCaseConfirmation } from '../../workflow-execution/src/recovery/case-confirmation.js'
import { createWorkflowRunDelivery } from './workflow/run-delivery.js'
import { createWorkflowModelCheck } from './identity/model-routing/shared-availability.js'
import { workflowTimerEscalationEnabled } from '../../workflow-execution/src/recovery/timer-escalation.js'
import { AdmissionPauseControl, createDependencyBackoff, ExecutionLedger, createWorkflowExecutionEngine, createForumProjection, DEFAULT_MAX_ATTEMPTS_PER_VISIT } from '../../workflow-execution/src/index.js'
import { resolveCredentialMetadata } from '../../broker/src/credential-store.js'
import { normalizeDueIntent } from '../../workflow-execution/src/judgment.js'
import { wakeDomainOwnerAssistanceReview } from './workflow/owner-assistance-review-wake.js'
import { initialWakeDigest, resolveOwnerFollowupTrustedConfig, wakeDomainOwnerAssistanceInitial } from './workflow/owner-assistance-followup.js'
import { createOwnerFollowupConsumer } from './workflow/owner-followup-consumer.js'
import { createOwnerFollowupAcceptance } from './workflow/owner-assistance-followup-acceptance.js'

import {
  resolveWorkflowSessionMode, resolvePositiveInt, resolveStaleNoProgressThresholdMs,
  WORKFLOW_STALE_NO_PROGRESS_MS_ENV, WORKFLOW_MAX_ATTEMPTS_PER_VISIT_ENV, WORKFLOW_RETRY_DELAY_MS_ENV,
} from './workflow/execution-options.js'
export {
  resolveStaleNoProgressThresholdMs, WORKFLOW_STALE_NO_PROGRESS_MS_ENV,
  WORKFLOW_MAX_ATTEMPTS_PER_VISIT_ENV, WORKFLOW_RETRY_DELAY_MS_ENV, WORKFLOW_EXECUTION_SESSION_MODE_ENV,
} from './workflow/execution-options.js'

export const WORKFLOW_EXECUTION_POLLER_AGENT_ID_ENV = 'WORKFLOW_EXECUTION_POLLER_AGENT_ID'
// WPB R2-A port（B3 档 3a 运行控制）：system poller 显式开关/专用身份 + dueWake + pollGovern。
const SYSTEM_POLLER_ENABLED_ENV = 'WORKFLOW_EXECUTION_SYSTEM_POLLER_ENABLED'
const SYSTEM_POLLER_AGENT_ID_ENV = 'WORKFLOW_EXECUTION_SYSTEM_POLLER_AGENT_ID'
const DUE_WAKE_ENABLED_ENV = 'WORKFLOW_DUE_WAKE_ENABLED'
const POLL_GOVERN_ENABLED_ENV = 'POLL_GOVERN_ENABLED'
const enabledFlag = (configValue, envName) => configValue ?? process.env[envName] === '1'
const isAgentId = (value) => typeof value === 'string' && /^agt_[A-Za-z0-9_-]+$/.test(value)
const DUE_FEED_LIMIT = 100 // svc-workflow hard cap (1..100)

export async function wakeDomainOwnerAssistance(payload) {
  const phase = payload?.phase
  if (phase === 'GOVERNANCE_CHILD_REVIEW') return wakeDomainOwnerAssistanceReview(payload)
  if (phase !== undefined) return { ok: false, code: 'invalid_owner_wake_phase' }
  return wakeDomainOwnerAssistanceInitial(payload)
}

// recoveryObserver：B3 recovery-failure-observer 实例（prepare/reconcile）。
export function mountWorkflowExecutionRuntime({ bindDeliveryWitness, ctx, layout, router, log, config = {}, resolveRouteChain, recoveryObserver }) {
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

  const pollerAgentId = config.pollerAgentId ?? process.env[WORKFLOW_EXECUTION_POLLER_AGENT_ID_ENV]
  const legacyEnabled = typeof pollerAgentId === 'string' && pollerAgentId !== ''
  const useSystemPoller = enabledFlag(config.dedicatedPollerEnabled, SYSTEM_POLLER_ENABLED_ENV) === true
  const dedicatedAgentId = config.systemPollerAgentId ?? process.env[SYSTEM_POLLER_AGENT_ID_ENV]
  const systemReady = isAgentId(dedicatedAgentId)
    && dedicatedAgentId !== pollerAgentId && dedicatedAgentId !== 'agt_hr-agent'
  const enabled = useSystemPoller ? systemReady : legacyEnabled
  const dueCaller = useSystemPoller ? dedicatedAgentId : pollerAgentId
  const eventOnlyHr = workflowTimerEscalationEnabled(config) && dueCaller === 'agt_hr-agent'
  const dueWakeEnabled = enabledFlag(config.dueWakeEnabled, DUE_WAKE_ENABLED_ENV) === true
  const pollGovernEnabled = enabledFlag(config.pollGovernEnabled, POLL_GOVERN_ENABLED_ENV) === true
  const errors = { ok: false, code: 'poller_unconfigured' }
  const resolveFor = async (callerAgentId, principalId, access = principalAccess) => {
    const res = await access.handlers.agent_resolve_principal.resolve({ principalId }, { callerAgentId })
    if (!res.ok) return { ok: false, code: res.error?.code ?? 'resolve_failed', detail: res.error?.detail }
    return { ok: true, agentId: res.result.agentId }
  }
  // A ready page, attempt policy (including revalidation) and initial
  // Principal resolution are ONE admission. Freeze the selected caller at
  // mount. A dedicated feed does not acquire legacy escalation privileges.
  const resolveAdmission = (principalId, access) =>
    enabled ? resolveFor(dueCaller, principalId, access) : errors
  const ledger = new ExecutionLedger({
    dir: layout.workflowExecutionDir,
    log, commandClientId: config.commandClientId,
    resolveManagedAttempt: async ({ ownerPrincipalId, workflowInstanceId, nodeVisitId, expectedReader }) => {
      const resolved = await resolveAdmission(ownerPrincipalId)
      if (!resolved.ok || !isAgentId(resolved.agentId)) return undefined
      if (expectedReader !== undefined && resolved.agentId !== expectedReader) return undefined
      const read = await gateway.execute({ capabilityId: 'workflow_owner_obligation', operation: 'read',
        args: { workflowInstanceId } }, { agentId: resolved.agentId })
      // Carry the assignee selected for this policy into the locked replay.
      // The class alone can stay identical when the assignee changes.
      if (!read?.ok) return read?.error?.code === 'owner_obligation_not_managed'
        ? { managed: false, agentId: resolved.agentId } : undefined
      const m = read.result
      return m?.version === 1 && m.workflowInstanceId === workflowInstanceId
        && ['INTAKE', 'REVIEW', 'DEPENDENCY'].includes(m.managedKind) && m.state === 'ACTIVE'
        && m.currentNode?.nodeVisitId === nodeVisitId ? { managed: true, agentId: resolved.agentId } : undefined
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

  const ownerFollowupConfig = config.ownerFollowup
  let ownerFollowup
  if (ownerFollowupConfig !== undefined && ownerFollowupConfig !== null) {
    if (typeof ownerFollowupConfig !== 'object' || Array.isArray(ownerFollowupConfig)) {
      throw new TypeError('workflow-execution-runtime: ownerFollowup config must be an object')
    }
    const trusted = resolveOwnerFollowupTrustedConfig(ownerFollowupConfig)
    // Explicit service pairing cannot stand in for an installed Owner
    // channel. Never deliver a follow-up via the first-wake Router.
    const channelEnabled = ownerFollowupConfig.enabled === undefined || ownerFollowupConfig.enabled === true
    if (trusted.ok && channelEnabled && ownerFollowupConfig.ownerChannels != null
      && enabled && isAgentId(dueCaller)) {
      const dir = typeof ownerFollowupConfig.dir === 'string' && ownerFollowupConfig.dir !== ''
        ? ownerFollowupConfig.dir
        : `${layout.workflowExecutionDir}/owner-followup`
      ownerFollowup = Object.freeze({
        config: trusted.config,
        accept: createOwnerFollowupConsumer({
          acceptance: createOwnerFollowupAcceptance({
            dir, principalAccess, pollerAgentId: dueCaller,
            ownerChannels: ownerFollowupConfig.ownerChannels,
            clock: ownerFollowupConfig.clock,
          }),
          service: trusted.config, consumers: ownerFollowupConfig.consumers,
          ioTimeoutMs: ownerFollowupConfig.ioTimeoutMs, log,
        }),
      })
    }
  }

  const wakeOwnerAssistance = async (payload) => {
    // WPB R2-A 偏差声明①（对齐 B3）：wake 以 legacy poller 身份投递；system-only 象限关闭。
    if (!legacyEnabled) return { ok: false, code: 'poller_unconfigured' }
    return wakeDomainOwnerAssistance({
      bindDeliveryWitness, router,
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
  const sessionMode = resolveWorkflowSessionMode(config)
  // Dependencies are supplied by the embedding program only. There is no
  // environment switch, inherited permission or issuer fallback here.
  function bindRecovery(factory) {
    if (factory === undefined) return
    const port = factory(Object.freeze({
      ledger, router, gateway, pollerAgentId, dueCaller, dir: layout.workflowExecutionDir, log, clock: Date.now,
    }))
    if (!port) throw new TypeError('workflow-execution-runtime: recovery port unavailable')
    return port
  }
  const caseAccess = {
    poller: pollerAgentId,
    read: (agentId, assistanceCaseId) => gateway.execute({
      capabilityId: 'workflow_assistance_read', operation: 'detail', args: { assistanceCaseId },
    }, { agentId }),
    resolve: principalId => principalAccess.handlers.agent_resolve_principal.resolve(
      { principalId }, { callerAgentId: pollerAgentId }),
  }
  const engine = createWorkflowExecutionEngine({
    recoverEscalation: enabled && legacyEnabled && !eventOnlyHr ? createReceiptRecovery({
      ...caseAccess, lookup: ctx.get('workflowExecutionReceiptAccess'), router, initialWakeDigest,
    }) : undefined,
    ledger,
    checkModel: resolveRouteChain === undefined ? undefined : createWorkflowModelCheck({ layout, resolveRouteChain, log }),
    executionObserver: bindRecovery(config.createExecutionObserver),
    assignmentProfile: registeredProfile(config.assignmentProfile), canStartAssignment: router.canStartAssignment,
    attemptCustody: bindRecovery(config.createAttemptCustody),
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
          resolvePrincipalToAgent: principalId => resolveAdmission(principalId, config.preAdmissionPrincipalAccess),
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
      // Check one local pre-run wait on the first page only. Never await it
      // on the ordinary due-feed path. No scan of Svc or any business write.
      if (afterNextEligibleAt === undefined && afterDispatchIntentId === undefined) {
        ownerFollowup?.accept.checkWaitingHost()
      }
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
    resolvePrincipalToAgent: principalId => resolveAdmission(principalId),
    // WPB R2-A port：system-poller 模式下恢复路径走 legacy poller 身份。
    ...(useSystemPoller ? {
      resolveRecoveryPrincipalToAgent: (principalId) => legacyEnabled ? resolveFor(pollerAgentId, principalId) : errors,
    } : {}),
    deliverRun: createWorkflowRunDelivery({ router, workflowExecutionContextAccess, config, log, sessionMode }),
    getTurnReconciliation: (handle) => router.getTurnReconciliation(handle),
    ...(typeof router.onTurnReconciled === 'function'
      ? { onTurnReconciled: listener => router.onTurnReconciled(listener) }
      : {}),
    ...(typeof router.resolveCallerCorrelation === 'function'
      ? { resolveCallerCorrelation: ({ requestId }) => router.resolveCallerCorrelation({ requestId }) }
      : {}),
    readInstanceDetail: async ({ agentId, workflowInstanceId }) => {
      if (!isAgentId(agentId)) return { ok: false, code: 'target_identity_unavailable' }
      const res = await gateway.execute(
        { capabilityId: 'workflow_instance_detail', operation: 'read', args: { workflowInstanceId } },
        { agentId },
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
    escalateAttemptLimit: async (payload, beforeWake, afterLookup) => {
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
      const receipt = Object.freeze({ ...res.result })
      const notify = async checked => {
        const ownerWake = await wakeDomainOwnerAssistanceInitial({
          bindDeliveryWitness, router, principalAccess, pollerAgentId,
          workflowInstanceId: payload.workflowInstanceId,
          nodeVisitId: payload.nodeVisitId,
          assistanceCaseId: receipt.assistanceCaseId,
          ownerPrincipalId: receipt.ownerPrincipalId,
          reason: payload.reason,
        }, agent => isAgentId(agent) && checked(agent))
        if (!ownerWake.ok) return { ok: false, code: ownerWake.code ?? 'owner_wake_failed', detail: ownerWake.detail }
        return {
          ok: true, escalated: receipt.escalated,
          assistanceCaseId: receipt.assistanceCaseId, ownerPrincipalId: receipt.ownerPrincipalId,
          ownerAgentId: ownerWake.ownerAgentId, requestId: ownerWake.requestId,
        }
      }
      const confirmation = bindCaseConfirmation({
        ...caseAccess, payload, receipt, notify,
      })
      if (typeof beforeWake !== 'function' || typeof afterLookup !== 'function'
        || await beforeWake(receipt, confirmation) !== true) return { ok: false, code: 'escalation_unconfirmed' }
      return notify(afterLookup)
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
    ownerFollowup,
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
      // The legacy HR identity may still service explicit EXECUTION_KICKs.
      // Never arm an automatic bulk sweep under this HR identity.
      void ownerFollowup?.accept.start()
      engine.start({ intervalMs, periodic: !eventOnlyHr })
      if (legacyEnabled) forumProjection.start()
      if (eventOnlyHr) log.log('workflow-execution: HR periodic due feed disabled, event kicks available')
      else log.log(`workflow-execution: poller enabled (agent ${dueCaller}, due feed limit ${DUE_FEED_LIMIT})`)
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
      if (ownerFollowup) return Promise.all([draining, ownerFollowup.accept.stop()])
      return recoveryOnlyRun === undefined ? draining : Promise.all([draining, recoveryOnlyRun])
    },
  }
}
