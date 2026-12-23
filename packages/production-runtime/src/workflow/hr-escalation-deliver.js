import { auditTimerEscalation } from '../../../workflow-execution/src/recovery/timer-escalation.js'

const TERMINAL_STATUSES = new Set([
  'COMPLETED', 'CANCELLED', 'CANCELED', 'ARCHIVED', 'FAILED', 'TERMINATED',
  'ABORTED', 'SUCCEEDED', 'CLOSED', 'SETTLED', 'ENDED', 'FINISHED', 'SKIPPED',
  'COMPLETED_WITH_FAILURE',
])

function isTerminalDetail(detail) {
  if (!detail || typeof detail !== 'object') return false
  const instance = detail.instance && typeof detail.instance === 'object' ? detail.instance : detail
  if (instance.is_terminal === true || instance.terminal === true || detail.is_terminal === true || detail.terminal === true) {
    return true
  }
  for (const key of ['status', 'state', 'workflow_status', 'workflowStatus']) {
    const val = typeof instance[key] === 'string' ? instance[key].trim().toUpperCase() : null
    if (val && TERMINAL_STATUSES.has(val)) return true
  }
  return false
}

function extractCurrentVisitId(detail) {
  if (!detail || typeof detail !== 'object') return null
  const candidates = [
    detail.current_node_visit_id,
    detail.currentNodeVisitId,
    detail.current_visit?.node_visit_id,
    detail.currentVisit?.nodeVisitId,
    detail.instance?.current_node_visit_id,
    detail.instance?.currentNodeVisitId,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() !== '') return c.trim()
  }
  return null
}

function buildHrEscalationMessage(payload) {
  const lines = [
    `[HR_ESCALATION_WAKE] reason=${payload.reason} generation=${payload.generation}`,
    `workflowInstanceId=${payload.workflowInstanceId}`,
    `nodeVisitId=${payload.nodeVisitId}`,
    `requestId=${payload.requestId}`,
  ]
  if (payload.ownerPrincipalId) lines.push(`ownerPrincipalId=${payload.ownerPrincipalId}`)
  if (payload.targetAgentId) lines.push(`targetAgentId=${payload.targetAgentId}`)
  if (payload.deadlineAt) lines.push(`deadlineAt=${payload.deadlineAt}`)
  lines.push(
    'Action required: use `workflow_instance_detail` to verify the current node visit and `workflow_assistance_read` to inspect any open assistance/responsibility record. '
    + 'If the workflow is still blocked or overdue, resolve, reassign, or escalate via the official workflow governance tools. '
    + 'Do not treat this wake message itself as Svc business authority.',
  )
  return lines.join('\n')
}

/**
 * Default production HR escalation wake processor.
 *
 * Guarantees that every accepted HR_ESCALATION_WAKE has a live processor:
 *   1. Performs a bounded Svc readback via Broker `workflow_instance_detail.read`.
 *      If the instance is already terminal, not found, or moved past `nodeVisitId`,
 *      logs STOP_NOOP and returns `{ ok: true, skipped: true }` so the store closes
 *      the stale wake cleanly without waking HR or retrying forever.
 *   2. If still active on `nodeVisitId`, delivers a structured wake turn to the
 *      HR agent via `router.deliver` (and best-effort optional Feishu notice if
 *      configured), returning `{ ok: true }` only after Router admission succeeds.
 */
export function createDefaultHrEscalationDeliver({
  ctx,
  router,
  workflowExecution,
  hrConfig,
  feishuDeliver,
  log,
}) {
  const hrAgentId = String(
    hrConfig?.agentId
    ?? process.env.WORKFLOW_HR_ESCALATION_AGENT_ID
    ?? workflowExecution?.pollerAgentId
    ?? 'agt_hr-agent',
  ).trim() || 'agt_hr-agent'

  const sourceAgentId = String(
    workflowExecution?.dueCaller
    ?? workflowExecution?.pollerAgentId
    ?? hrAgentId,
  ).trim() || hrAgentId

  const feishuTo = String(
    hrConfig?.notificationDelivery?.to
    ?? process.env.WORKFLOW_HR_ESCALATION_FEISHU_TO
    ?? '',
  ).trim()

  return async function deliverHrEscalationWake(payload) {
    const gateway = ctx?.get?.('brokerGateway')

    // 1. Bounded Svc readback fence before waking HR
    if (typeof gateway?.execute === 'function') {
      try {
        const res = await gateway.execute(
          {
            capabilityId: 'workflow_instance_detail',
            operation: 'read',
            args: { workflowInstanceId: payload.workflowInstanceId },
          },
          { agentId: hrAgentId },
        )
        if (!res?.ok) {
          const errCode = res?.error?.code ?? 'readback_unavailable'
          if (errCode === 'workflow_instance_not_found_or_not_visible') {
            auditTimerEscalation(log, 'hr_escalation_guard', payload, 'STOP_NOOP', { code: 'not_found' })
            return { ok: true, skipped: true, code: 'not_found' }
          }
          auditTimerEscalation(log, 'hr_escalation_guard', payload, 'STOP_NOOP', { code: errCode })
          return { ok: false, code: errCode }
        }
        const detail = res.result?.detail ?? res.result
        if (isTerminalDetail(detail)) {
          auditTimerEscalation(log, 'hr_escalation_guard', payload, 'STOP_NOOP', { code: 'terminal' })
          return { ok: true, skipped: true, code: 'terminal' }
        }
        const currentVisitId = extractCurrentVisitId(detail)
        if (currentVisitId && currentVisitId.toLowerCase() !== String(payload.nodeVisitId).toLowerCase()) {
          auditTimerEscalation(log, 'hr_escalation_guard', payload, 'STOP_NOOP', { code: 'visit_superseded' })
          return { ok: true, skipped: true, code: 'visit_superseded' }
        }
      } catch {
        auditTimerEscalation(log, 'hr_escalation_guard', payload, 'STOP_NOOP', { code: 'readback_failed' })
        return { ok: false, code: 'readback_failed' }
      }
    }

    // 2. Deliver structured wake turn to HR agent via Router
    if (typeof router?.deliver !== 'function') {
      auditTimerEscalation(log, 'hr_escalation_guard', payload, 'STOP_NOOP', { code: 'router_deliver_unavailable' })
      return { ok: false, code: 'router_deliver_unavailable' }
    }

    const message = buildHrEscalationMessage(payload)
    let receipt
    try {
      receipt = await router.deliver(
        {
          requestId: payload.requestId,
          agentId: hrAgentId,
          sessionMode: 'main',
          message,
        },
        {
          messageOrigin: Object.freeze({
            kind: 'inter_agent',
            sourceAgentId,
            correlation: Object.freeze({
              kind: 'hr_escalation_wake',
              requestId: payload.requestId,
              workflowInstanceId: payload.workflowInstanceId,
              nodeVisitId: payload.nodeVisitId,
            }),
          }),
        },
      )
    } catch (error) {
      const code = error?.code ?? 'hr_deliver_failed'
      log?.warn?.(`workflow-execution: HR escalation deliver failed for ${payload.requestId} (${code})`)
      auditTimerEscalation(log, 'hr_escalation_guard', payload, 'STOP_BOUNDED', { code })
      return { ok: false, code }
    }

    // 3. Optional best-effort Feishu notification (never overrides Router wake success)
    if (feishuTo && typeof feishuDeliver === 'function') {
      try {
        await feishuDeliver({
          job: {
            id: `hr-escalation:${payload.requestId}`,
            hrEscalation: true,
            delivery: { mode: 'announce', channel: 'feishu', to: feishuTo },
          },
          result: { status: 'error', error: 'HR_ESCALATION' },
          text: `[HR_ESCALATION] ${payload.reason} workflow=${payload.workflowInstanceId} visit=${payload.nodeVisitId} generation=${payload.generation}`,
        })
      } catch {
        log?.warn?.(`workflow-execution: HR escalation optional Feishu notice failed for ${payload.requestId}`)
      }
    }

    auditTimerEscalation(log, 'hr_escalation_guard', payload, 'PROCEEDED', {
      code: 'current',
      agentId: hrAgentId,
    })
    return {
      ok: true,
      agentId: hrAgentId,
      requestId: payload.requestId,
      sessionId: receipt?.sessionId ?? null,
    }
  }
}
