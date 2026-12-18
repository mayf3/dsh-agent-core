import { workflowTimerEscalationEnabled } from '../../workflow-execution/src/recovery/timer-escalation.js'
import { createHrEscalationWakeAccess } from './hr-escalation-store.js'
import { handleHrEscalationWakeRequest, HrEscalationHttpError } from './hr-escalation-wakes.js'

function loopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function hasTrustedSvcFields(candidate) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return false
  const principalId = candidate.principalId ?? candidate.svcPrincipalId ?? candidate.servicePrincipalId
  const clientId = candidate.clientId ?? candidate.svcClientId ?? candidate.serviceClientId
  return typeof principalId === 'string' && principalId !== ''
    && typeof clientId === 'string' && clientId !== ''
}

function resolveHrEscalationTrustedSvc({ ctx, config, access, fallback }) {
  const rawConfig = config?.hrEscalation
  const envPrincipal = process.env.WORKFLOW_HR_ESCALATION_SVC_PRINCIPAL_ID
    ?? process.env.HR_ESCALATION_SVC_PRINCIPAL_ID
  const envClient = process.env.WORKFLOW_HR_ESCALATION_SVC_CLIENT_ID
    ?? process.env.HR_ESCALATION_SVC_CLIENT_ID
  const envType = process.env.WORKFLOW_HR_ESCALATION_SVC_PRINCIPAL_TYPE
    ?? process.env.HR_ESCALATION_SVC_PRINCIPAL_TYPE
  const envCandidate = typeof envPrincipal === 'string' && envPrincipal !== ''
    && typeof envClient === 'string' && envClient !== ''
    ? { principalId: envPrincipal, clientId: envClient, principalType: envType ?? 'service' }
    : null
  const candidates = [
    typeof ctx.get === 'function' ? ctx.get('hrEscalationTrustedSvc') : null,
    typeof ctx.get === 'function' ? ctx.get('hrEscalationWakeTrustedSvc') : null,
    access?.hrEscalationTrustedSvc,
    access?.config,
    access?.trustedSvc,
    fallback?.trustedSvc,
    rawConfig?.trustedSvc,
    rawConfig?.enabled === false ? null : rawConfig,
    envCandidate,
  ]
  for (const candidate of candidates) {
    if (hasTrustedSvcFields(candidate)) return candidate
  }
  return null
}

/** Resolve the rollout switch once per mount. A disabled mount must not open
 * the store, scan the backlog or reach an injected access service. */
export function mountHrEscalation(ctx, config, log) {
  const hr = config.hrEscalation
  const enabled = workflowTimerEscalationEnabled(config) && config.enabled !== false && hr?.enabled !== false
  let fallback = null
  if (enabled && typeof hr?.dir === 'string' && hr.dir !== '' && !ctx.get('hrEscalationWakeAccess')) {
    try {
      fallback = createHrEscalationWakeAccess({
        workflowTimerEscalationEnabled: true,
        dir: hr.dir,
        trustedSvc: hr.trustedSvc ?? (hasTrustedSvcFields(hr) ? hr : null),
        clock: hr.clock,
        processorLockTimeoutMs: hr.processorLockTimeoutMs,
        lockTimeoutMs: hr.lockTimeoutMs,
        deliver: hr.deliver ?? hr.recover,
        log,
      })
      ctx.provide('hrEscalationWakeAccess', fallback)
    } catch {
      log.error('hr-escalation store unavailable')
      fallback = null
    }
  }

  async function handle(req, url) {
    if (!enabled) throw new HrEscalationHttpError(503, 'not_ready', 'HR escalation is disabled')
    if (!loopbackAddress(req.socket?.remoteAddress)) {
      throw new HrEscalationHttpError(403, 'forbidden', 'HR escalation wake requires a loopback peer')
    }
    // Runtime services mount after the HTTP server. Resolve only the
    // workflow verifier and the restricted wake seam, never a chat route.
    const dedicated = ctx.get('hrEscalationWakeAccess') ?? fallback
    const workflow = dedicated ? null : ctx.get('workflowExecutionAccess')
    const access = dedicated ?? (workflow?.hrEscalationWake ? workflow : null)
    return handleHrEscalationWakeRequest({
      req, url, access, log, workflowTimerEscalationEnabled: enabled,
      verifier: ctx.get('workflowExecutionTokenVerifier'),
      trustedSvc: resolveHrEscalationTrustedSvc({ ctx, config, access, fallback }),
    })
  }
  return { fallback, handle }
}
