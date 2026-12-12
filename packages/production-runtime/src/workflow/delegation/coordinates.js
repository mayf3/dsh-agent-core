import { randomUUID } from 'node:crypto'

// Fail closed without reflecting wire data or private context.
export function requireFact(condition) {
  if (!condition) throw new Error('authority unavailable')
}

export function uuid(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value) &&
    value !== '00000000-0000-0000-0000-000000000000'
}

export function text(x) {
  return typeof x === 'string' && x.trim() !== '' && x.isWellFormed()
}

export function closed(object, names) {
  return object !== null && typeof object === 'object' &&
    Object.getPrototypeOf(object) === Object.prototype &&
    Reflect.ownKeys(object).length === names.length &&
    names.every(key => Object.hasOwn(object, key) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(object, key), 'value'))
}

const taskIds = [
  'domain_id', 'root_instance_id', 'instance_id', 'visit_id', 'issuer_principal_id',
  'recipient_principal_id', 'binding_id', 'summary_policy_id',
]
const taskFields = [...taskIds, 'purpose', 'target_session_id']

export function taskRecord(value) {
  requireFact(closed(value, taskFields) && taskIds.every(k => uuid(value[k])) &&
    text(value.purpose) && text(value.target_session_id) && value.target_session_id !== 'main' &&
    value.issuer_principal_id !== value.recipient_principal_id)
  return Object.freeze(Object.fromEntries(taskFields.map(k => [k, value[k]])))
}

export function sameTask(a, b) {
  return taskFields.every(k => a[k] === b[k])
}

export function live(turn) {
  requireFact(turn && Object.isFrozen(turn) && text(turn.agentId) && text(turn.sessionId) &&
    text(turn.turnExecutionId) && turn.processGeneration != null && turn.isCurrent() === true)
}

// The caller keeps the complete coordinate in the one request's closure.
// The responder must echo a fresh UUID, never a caller-controlled correlation.
export function decision(task, actor, action) {
  const { domain_id, root_instance_id, instance_id, visit_id } = task
  return { domain_id, root_instance_id, instance_id, visit_id,
    actor_principal_id: actor, action, correlation_id: randomUUID() }
}

export function decide(response, query) {
  const b = response.body
  const fields = ['decision_id', 'correlation_id', 'verdict']
  const consume = query.action === 'consume' && b?.verdict === 'allowed'
  if (consume) fields.push('request_id', 'authority_epoch', 'workflow_state_version',
    'disclosure_granted', 'binding_valid')
  requireFact(response.status === 200 && closed(b, fields) &&
    uuid(b.decision_id) && b.correlation_id === query.correlation_id &&
    ['allowed', 'denied'].includes(b.verdict))
  if (consume) {
    requireFact(b.request_id === query.request_id &&
      typeof b.disclosure_granted === 'boolean' && typeof b.binding_valid === 'boolean' &&
      version(b.authority_epoch) && version(b.workflow_state_version))
    return b.binding_valid && b.disclosure_granted &&
      b.authority_epoch === query.binding.authority_epoch &&
      b.workflow_state_version === query.binding.workflow_state_version
  }
  return b.verdict === 'allowed'
}

export function version(v) {
  return Number.isSafeInteger(v) && v > 0
}

export function visitMatches(detail, target) {
  return detail?.instance?.domain_id === target.domain_id &&
    detail.instance.workflow_instance_id === target.instance_id &&
    detail.current_node_visit_id === target.visit_id &&
    detail.current_visit?.node_visit_id === target.visit_id &&
    detail.current_visit.workflow_instance_id === target.instance_id
}
