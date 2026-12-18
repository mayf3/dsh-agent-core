// CTR-WTE-008: one installation/domain switch. Resolve it at composition
// time so a config rollback and restart restores the legacy path as a unit.
export function workflowTimerEscalationEnabled(options = {}) {
  const override = options?.workflowTimerEscalationEnabled
  return override === undefined
    ? process.env.WORKFLOW_TIMER_ESCALATION_ENABLED === 'true'
    : override === true
}

const REASONS = new Set([
  'AGENT_NOT_FOUND', 'AGENT_DISABLED', 'SLA_EXHAUSTED', 'OWNER_UNASSIGNED', 'GOV_ESCALATION',
])
const CATEGORIES = new Set(['stale_generation', 'terminal', 'recovered', 'invalid', 'unavailable', 'disabled'])
const DELIVERY = new Set(['DELIVERED', 'NOT_DELIVERED', 'UNKNOWN', 'NOT_ATTEMPTED'])
const BUSINESS = new Set(['ACTIVE', 'RECOVERED', 'TERMINAL', 'UNKNOWN'])

export function safeTimerIdentifier(value) {
  // Correlation keys can be composite. Exclude free text, credential
  // assignments, JWTs and long opaque values even in a purported ID.
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._:@/-]{0,511}$/i.test(value)
    || /bearer|(?:authorization|token|secret|password|credential|api[_-]?key):|[a-z0-9+/]{40}|eyJ[\w-]+\.[\w-]+\./i.test(value)) {
    return null
  }
  return value
}

// CTR-WTE-007: event/status are local constants. Project, never spread, any
// request, receipt, error, readback or injected callback result into a log.
export function auditTimerEscalation(log, event, coordinates, status, details = {}) {
  const reason = coordinates?.reason ?? coordinates?.errorCode
  const generation = coordinates?.generation
  const fields = {
    event,
    requestId: safeTimerIdentifier(coordinates?.requestId ?? coordinates?.idempotencyKey),
    workflowInstanceId: safeTimerIdentifier(coordinates?.workflowInstanceId),
    nodeVisitId: safeTimerIdentifier(coordinates?.nodeVisitId),
    reason: REASONS.has(reason) ? reason : null,
    generation: Number.isSafeInteger(generation) && generation > 0 ? generation : null,
    status,
    redacted: true,
  }
  for (const key of ['httpStatus', 'attempts', 'steps', 'dispatched', 'failed', 'skippedCorrupt']) {
    if (Number.isSafeInteger(details[key]) && details[key] >= 0) fields[key] = details[key]
  }
  if (CATEGORIES.has(details.category)) fields.category = details.category
  if (DELIVERY.has(details.notificationStatus)) fields.notificationStatus = details.notificationStatus
  if (BUSINESS.has(details.businessStatus)) fields.businessStatus = details.businessStatus
  try {
    if (typeof log === 'function') log(event, fields)
    else if (log) {
      const reconciliation = fields.httpStatus === 409 ? log.reconciliation ?? log.warn : undefined
      const sink = reconciliation ?? log.log ?? log.info ?? log.warn
      // Runtime loggers join their arguments as text.
      sink?.call(log, JSON.stringify(fields))
    }
  } catch { /* Audit sink failure cannot change admission or retry a write. */ }
  return fields
}
