import { bindOwnerEvidence } from './owner-round/provider.js'
import { installOrdinaryOwnerFollowup } from './owner-round/installation.js'
import { mountWorkflowExecutionRuntime } from '../workflow-execution-runtime.js'
import { mountWorkflowExecutionContextRuntime } from '../workflow-execution-context-runtime.js'
import { mountWorkflowProgressRuntime } from '../workflow-progress-runtime.js'
// Latest-main integration: BOTH wirings coexist —
//   WORKFLOW_EXECUTION_CONTROL_V1 (projectExecutionTrace → workflowExecutionAccess)
//   DEVELOPMENT_EXECUTION_SURFACE_V1 (mountDevelopmentExecutionRuntime)
import { mountDevelopmentExecutionRuntime } from '../development-execution-runtime.js'
import { mountFixedOperationRuntime } from '../fixed-operation-runtime.js'
import { loadCredentialFor } from '../../../broker/src/credential-store.js'
import { commandPosition } from '../../../workflow-execution/src/command-positions.js'
import { projectExecutionTrace } from '../../../workflow-execution/src/projection.js'
import { projectExecutionAttention } from '../../../workflow-execution/src/attention.js'
import { workflowTimerEscalationEnabled } from '../../../workflow-execution/src/recovery/timer-escalation.js'
import { createHrEscalationProcessor } from './hr-escalation-guard.js'
import { createDefaultHrEscalationDeliver } from './hr-escalation-deliver.js'
import { createHrEscalationWakeAccess } from '../../../product-api/src/hr-escalation-store.js'

/** Mount the existing execution capabilities and their Workflow projections. */
export function mountWorkflowCapabilityRuntime({ bindDeliveryWitness, brokerCredentialsFile, ctx, layout, router, log, opts, resolveRouteChain, recoveryObserver, feishuDeliver }) {
  // AGENT_CORE_DEVELOPMENT_EXECUTION_SURFACE_V1: shared local coding-executor
  // capability. Additive and agent-agnostic; refuses honestly (config_missing)
  // until the Operator provisions dev-execution/{repos.json,backend.json}.
  mountDevelopmentExecutionRuntime({ ctx, layout, log })

  // Runtime-owned turn -> workflow_execution provenance mapping shared by
  // every Workflow-scoped LOCAL capability. It is execution context only,
  // never workflow business state.
  mountWorkflowExecutionContextRuntime({ ctx })

  // FIXED_OPERATION_V1: fixture-only fixed-operation LOCAL surface.
  mountFixedOperationRuntime({ ctx, log })

  const envTrustedWorkflowService = (() => {
    const servicePrincipalId = String(
      process.env.WORKFLOW_SERVICE_PRINCIPAL_ID
      ?? process.env.WORKFLOW_OWNER_FOLLOWUP_SERVICE_PRINCIPAL_ID
      ?? '',
    ).trim()
    const serviceClientId = String(
      process.env.WORKFLOW_SERVICE_CLIENT_ID
      ?? process.env.WORKFLOW_OWNER_FOLLOWUP_SERVICE_CLIENT_ID
      ?? '',
    ).trim()
    if (!servicePrincipalId || !serviceClientId) return undefined
    return Object.freeze({
      servicePrincipalId,
      servicePrincipalType: 'service',
      serviceClientId,
    })
  })()

  // Only the host can supply the Owner registry. Environment credentials
  // and a feature flag by themselves grant no restricted channel.
  const registration = opts.ownerFollowupInstallation
  if (registration != null && opts.workflowExecution?.ownerFollowup != null) {
    throw new TypeError('ambiguous Owner installation')
  }
  const installed = registration == null ? opts.workflowExecution?.ownerFollowup
    : installOrdinaryOwnerFollowup(registration, ctx.get('brokerGateway'))
  // Disabling a channel must not remove the service identity gate from
  // kicks or initial wakes. Export only the pairing, never the registry.
  const trustedWorkflowService = envTrustedWorkflowService ?? (installed == null
    ? undefined
    : Object.freeze({
        servicePrincipalId: installed.servicePrincipalId,
        servicePrincipalType: installed.servicePrincipalType,
        serviceClientId: installed.serviceClientId,
      }))
  const flag = process.env.WORKFLOW_OWNER_FOLLOWUP_ENABLED?.trim().toLowerCase()
  const pairingMismatch = envTrustedWorkflowService !== undefined && Object.entries(envTrustedWorkflowService)
    .some(([key, value]) => installed?.[key] != null && installed[key] !== value)
  const ownerFollowup = installed == null || pairingMismatch || (flag !== undefined && flag !== 'true')
    ? undefined
    : {
        ...envTrustedWorkflowService,
        ...(flag === 'true' ? { restrictedOwnerChannel: true } : {}),
        ...installed,
      }

  const workflowExecution = mountWorkflowExecutionRuntime({
    bindDeliveryWitness,
    resolveRouteChain,
    ctx,
    layout,
    router,
    log,
    config: {
      ...opts.workflowExecution,
      commandClientId: agentId => loadCredentialFor(brokerCredentialsFile, agentId)?.clientId,
      ownerFollowup,
      workflowTimerEscalationEnabled: workflowTimerEscalationEnabled(opts),
      executionUnrunnable: opts.executionUnrunnable ?? opts.workflowExecution?.executionUnrunnable,
    },
    // WPB R2-A port：recovery-failure-observer 透传（B3 compose 语义）。
    ...(recoveryObserver === undefined ? {} : { recoveryObserver }),
  })

  if (registration && workflowExecution.ownerFollowup) {
    bindOwnerEvidence(registration, workflowExecution.ledger, router, ctx.get('brokerGateway'))
  }

  // WORKFLOW_EXECUTION_CONTROL_V1 (CTR-WEC1-003/006): the product-api
  // /workflow-execution/* routes resolve this service at request time (the
  // same late-binding discipline as schedulerHistory/schedulerTokenVerifier).
  // traces = cross-process-fresh read model; kick = one coalesced poll
  // trigger (latency only; the poll loop stays the correctness path).
  mountWorkflowProgressRuntime({ ctx, ledger: workflowExecution.ledger, log })

  // WPB R2-A port（B3 F12 触发面）：dueWake 摘要与 itops 暂停面。
  if (workflowExecution.dueWakeEnabled) {
    ctx.provide('workflowDueWakeTokenSha256', process.env.WORKFLOW_DUE_WAKE_TOKEN_SHA256 ?? '')
  }

  const inspectProjection = project => workflowExecution.ledger.inspectFresh((attempts, ledgerRead) => {
    const result = project(attempts)
    return result !== null && ledgerRead.tailIncomplete ? { ...result, ledgerRead } : result
  })
  // AGENT_CORE_TIMER_ESCALATION_V1 CTR-WTE-001/002: optional event-driven HR
  // escalation wake ingress. Mount the durable acceptance store only when
  // explicitly configured (default-off Phase 1 per CTR-WTE-008); startup
  // recovery scans accepted-undispatched records and continues them under the
  // single processor lock.
  const envHrTrustedSvc = (() => {
    const principalId = String(
      process.env.WORKFLOW_HR_ESCALATION_SVC_PRINCIPAL_ID
      ?? process.env.HR_ESCALATION_SVC_PRINCIPAL_ID
      ?? envTrustedWorkflowService?.servicePrincipalId
      ?? '',
    ).trim()
    const clientId = String(
      process.env.WORKFLOW_HR_ESCALATION_SVC_CLIENT_ID
      ?? process.env.HR_ESCALATION_SVC_CLIENT_ID
      ?? envTrustedWorkflowService?.serviceClientId
      ?? '',
    ).trim()
    const principalType = String(
      process.env.WORKFLOW_HR_ESCALATION_SVC_PRINCIPAL_TYPE
      ?? process.env.HR_ESCALATION_SVC_PRINCIPAL_TYPE
      ?? 'service',
    ).trim() || 'service'
    if (!principalId || !clientId) return null
    return Object.freeze({ principalId, principalType, clientId })
  })()

  const envHrStoreDir = String(process.env.WORKFLOW_HR_ESCALATION_STORE_DIR ?? '').trim()
  const envHrConfig = workflowTimerEscalationEnabled(opts) && envHrTrustedSvc !== null
    ? {
        enabled: true,
        ...(envHrStoreDir ? { dir: envHrStoreDir } : {}),
        trustedSvc: envHrTrustedSvc,
      }
    : null

  const hrConfig = opts?.hrEscalation ?? opts?.workflowExecution?.hrEscalation ?? envHrConfig
  let hrEscalationAccess = null
  if (workflowTimerEscalationEnabled(opts) && hrConfig && typeof hrConfig === 'object' && hrConfig.enabled !== false) {
    const dir = typeof hrConfig.dir === 'string' && hrConfig.dir !== ''
      ? hrConfig.dir
      : (typeof layout.workflowExecutionDir === 'string' && layout.workflowExecutionDir !== ''
          ? `${layout.workflowExecutionDir}/hr-escalation-wakes`
          : null)
    if (dir !== null) {
      try {
        // A host may inject an already guarded processor, or the authorized
        // readback/action seams. Fresh wakes and recovery use the same path.
        // When mounted from env without custom seams, bind the default
        // Svc-readback-fenced Router deliverer so accepted wakes never sit
        // undispatched in ACCEPTED state.
        const deliver = typeof hrConfig.readback === 'function'
          ? createHrEscalationProcessor({
              ...hrConfig, workflowTimerEscalationEnabled: true, log,
              deliver: hrConfig.deliver ?? (hrConfig.notificationDelivery ? feishuDeliver : undefined),
            }).process
          : (hrConfig.deliver ?? hrConfig.recover ?? createDefaultHrEscalationDeliver({
              ctx, router, workflowExecution, hrConfig, feishuDeliver, log,
            }))
        hrEscalationAccess = createHrEscalationWakeAccess({
          workflowTimerEscalationEnabled: true, dir, deliver, log,
          trustedSvc: hrConfig.trustedSvc ?? (hrConfig.servicePrincipalId ? hrConfig : null),
          clock: hrConfig.clock,
          processorLockTimeoutMs: hrConfig.processorLockTimeoutMs,
          lockTimeoutMs: hrConfig.lockTimeoutMs,
        })
        ctx.provide('hrEscalationWakeAccess', hrEscalationAccess)
        if (hrEscalationAccess.trustedSvc !== null) {
          ctx.provide('hrEscalationTrustedSvc', hrEscalationAccess.trustedSvc)
        }
      } catch {
        log.warn?.('workflow-execution: HR escalation store unavailable')
        hrEscalationAccess = null
      }
    }
  }

  ctx.provide('workflowExecutionAccess', {
    commandPosition: input => commandPosition(workflowExecution.ledger, input),
    traces: ({ workflowInstanceId, nodeVisitId } = {}) => inspectProjection(
      attempts => projectExecutionTrace(attempts, { workflowInstanceId, nodeVisitId })),
    // Fleet-level attention summary: the same cross-process-fresh snapshot,
    // selected down to the attention-worthy executionStates. Read-only.
    attention: () => inspectProjection(projectExecutionAttention),
    kick: (payload) => {
      if (!workflowExecution.enabled) return { ok: false, code: 'poller_unconfigured' }
      void payload // the kick carries no semantics; the poll re-reads svc truth
      return workflowExecution.engine.kick()
    },
    ownerAssistanceWake: (payload) => workflowExecution.wakeOwnerAssistance(payload),
    ...(hrEscalationAccess === null ? {} : {
      hrEscalationWake: (payload, context) => hrEscalationAccess.hrEscalationWake(payload, context),
      hrEscalationTrustedSvc: hrEscalationAccess.trustedSvc,
    }),
    ...(trustedWorkflowService === undefined ? {} : { trustedWorkflowService }),
    ...(workflowExecution.ownerFollowup === undefined
      ? {}
      : { ownerFollowup: workflowExecution.ownerFollowup }),
    // WPB R2-A port：itops Scheduler-occurrence 控制面（无 Agent/Broker 工具暴露）。
    ...(workflowExecution.dueWakeEnabled ? { wakeDue: workflowExecution.wakeDue } : {}),
    pauseAdmission: (reason) => workflowExecution.pauseAdmission(reason),
    resumeAdmission: () => workflowExecution.resumeAdmission(),
    admissionStatus: () => workflowExecution.admissionStatus(),
  })

  workflowExecution.hrEscalationAccess = hrEscalationAccess
  return workflowExecution
}
