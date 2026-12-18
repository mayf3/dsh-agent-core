import { mountWorkflowExecutionRuntime } from '../workflow-execution-runtime.js'
import { mountWorkflowExecutionContextRuntime } from '../workflow-execution-context-runtime.js'
import { mountWorkflowProgressRuntime } from '../workflow-progress-runtime.js'
// Latest-main integration: BOTH wirings coexist —
//   WORKFLOW_EXECUTION_CONTROL_V1 (projectExecutionTrace → workflowExecutionAccess)
//   DEVELOPMENT_EXECUTION_SURFACE_V1 (mountDevelopmentExecutionRuntime)
import { mountDevelopmentExecutionRuntime } from '../development-execution-runtime.js'
import { mountFixedOperationRuntime } from '../fixed-operation-runtime.js'
import { projectExecutionTrace } from '../../../workflow-execution/src/projection.js'
import { projectExecutionAttention } from '../../../workflow-execution/src/attention.js'
import { createHrEscalationWakeAccess } from '../../../product-api/src/hr-escalation-store.js'

/** Mount the existing execution capabilities and their Workflow projections. */
export function mountWorkflowCapabilityRuntime({ ctx, layout, router, log, opts, recoveryObserver }) {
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

  const workflowExecution = mountWorkflowExecutionRuntime({
    ctx,
    layout,
    router,
    log,
    ...(opts.workflowExecution === undefined ? {} : { config: opts.workflowExecution }),
    // WPB R2-A port：recovery-failure-observer 透传（B3 compose 语义）。
    ...(recoveryObserver === undefined ? {} : { recoveryObserver }),
  })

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
  const hrConfig = opts?.hrEscalation ?? opts?.workflowExecution?.hrEscalation ?? null
  let hrEscalationAccess = null
  if (hrConfig !== null && typeof hrConfig === 'object' && hrConfig.enabled !== false) {
    const dir = typeof hrConfig.dir === 'string' && hrConfig.dir !== ''
      ? hrConfig.dir
      : (typeof layout.workflowExecutionDir === 'string' && layout.workflowExecutionDir !== ''
          ? `${layout.workflowExecutionDir}/hr-escalation-wakes`
          : null)
    if (dir !== null) {
      try {
        hrEscalationAccess = createHrEscalationWakeAccess({
          dir,
          trustedSvc: hrConfig.trustedSvc ?? (hrConfig.servicePrincipalId ? hrConfig : null),
          ...(hrConfig.clock === undefined ? {} : { clock: hrConfig.clock }),
          ...(hrConfig.processorLockTimeoutMs === undefined ? {} : { processorLockTimeoutMs: hrConfig.processorLockTimeoutMs }),
          log,
        })
        const recoveryDeliver = typeof hrConfig.deliver === 'function'
          ? hrConfig.deliver
          : (typeof hrConfig.recover === 'function' ? hrConfig.recover : null)
        if (recoveryDeliver !== null) {
          hrEscalationAccess.recoverUndispatched({
            deliver: recoveryDeliver,
            ...(hrConfig.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: hrConfig.lockTimeoutMs }),
          }).then((result) => {
            log.log?.(`workflow-execution: HR escalation startup recovery ${JSON.stringify(result)}`)
          }, (error) => {
            log.error?.(`workflow-execution: HR escalation startup recovery failed: ${error?.message ?? error}`)
          })
        } else {
          hrEscalationAccess.scanRecovery().then((result) => {
            if (result?.ok) {
              log.log?.(`workflow-execution: HR escalation startup scan acceptedUndispatched=${result.acceptedUndispatched.length} corrupt=${result.corrupt.length}`)
            } else {
              log.warn?.(`workflow-execution: HR escalation startup scan failed: ${result?.code ?? 'storage_error'}`)
            }
          }, (error) => {
            log.error?.(`workflow-execution: HR escalation startup scan failed: ${error?.message ?? error}`)
          })
        }
        ctx.provide('hrEscalationWakeAccess', hrEscalationAccess)
        if (hrEscalationAccess.trustedSvc !== null) {
          ctx.provide('hrEscalationTrustedSvc', hrEscalationAccess.trustedSvc)
        }
      } catch (error) {
        log.warn?.(`workflow-execution: HR escalation store unavailable: ${error?.message ?? error}`)
        hrEscalationAccess = null
      }
    }
  }

  ctx.provide('workflowExecutionAccess', {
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
    // WPB R2-A port：itops Scheduler-occurrence 控制面（无 Agent/Broker 工具暴露）。
    ...(workflowExecution.dueWakeEnabled ? { wakeDue: workflowExecution.wakeDue } : {}),
    pauseAdmission: (reason) => workflowExecution.pauseAdmission(reason),
    resumeAdmission: () => workflowExecution.resumeAdmission(),
    admissionStatus: () => workflowExecution.admissionStatus(),
  })

  workflowExecution.hrEscalationAccess = hrEscalationAccess
  return workflowExecution
}
