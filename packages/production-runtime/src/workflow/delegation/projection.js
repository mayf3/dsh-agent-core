import { createHash } from 'node:crypto'
import { parseUniqueJson } from './channel.js'
import { closed, requireFact, text, uuid, version, visitMatches } from './coordinates.js'

const disclosed = [
  'root_instance_id', 'instance_id', 'visit_id', 'definition_version',
  'state', 'step_id', 'sanitized_summary',
]
const metadata = [
  'request_id', 'domain_id', 'issuer_principal_id', 'authority_epoch', 'workflow_state_version',
  'summary_policy_id', 'issued_at', 'expires_at',
]
const bound = [
  'issuer_principal_id', 'recipient_principal_id', 'purpose', 'authority_epoch',
  'workflow_state_version', 'issued_at', 'expires_at', 'max_hop', 'target_session_id',
]
const pick = (x, keys) => Object.fromEntries(keys.map(k => [k, x[k]]))

// RFC 8785 subset. V1 consists exclusively of records with ASCII keys,
// well-formed Unicode strings and safe integers. No floats, arrays or nulls.
function canonical(x) {
  if (typeof x === 'string') {
    requireFact(x.isWellFormed())
    return JSON.stringify(x)
  }
  if (Number.isSafeInteger(x)) return JSON.stringify(x)
  requireFact(x && Object.getPrototypeOf(x) === Object.prototype)
  return '{' + Object.keys(x).sort().map(k => JSON.stringify(k) + ':' + canonical(x[k])).join(',') + '}'
}

export function digest(payload, binding) {
  requireFact(closed(payload, disclosed) && closed(binding, bound))
  return createHash('sha256').update(canonical({ schema: 'M5A.ReadProjection.v1', payload, binding })).digest('hex')
}

function timestamp(value) {
  // Preserve the microseconds emitted by Svc. Date.parse alone rounds away
  // both ends of the half-open interval and normalizes invalid calendar days.
  requireFact(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value))
  const whole = value.slice(0, 23) + 'Z'
  const milliseconds = Date.parse(whole)
  requireFact(new Date(milliseconds).toISOString() === whole)
  const us = milliseconds * 1000 + Number(value.slice(23, 26))
  requireFact(Number.isSafeInteger(us))
  return us
}

export function inWindow(binding, now) {
  const from = timestamp(binding.issued_at)
  const to = timestamp(binding.expires_at)
  const time = now() * 1000
  requireFact(Number.isSafeInteger(time))
  // A wall clock sampled with millisecond resolution covers that whole tick.
  return to > from && to - from <= 60_000_000 && from <= time && time + 999 < to
}

export function issueRecord(response, task, targetTurn) {
  const { status, body, headers } = response
  const raw = headers['workflow-m5-snapshot']
  requireFact(status === 200 && body?.visibility === 'full' &&
    !Object.hasOwn(headers, 'workflow-m5-decision-id') &&
    typeof raw === 'string' && raw.length <= 4096 && /^[A-Za-z0-9_-]+$/.test(raw))
  const bytes = Buffer.from(raw, 'base64url')
  requireFact(bytes.toString('base64url') === raw)
  const s = parseUniqueJson(new TextDecoder('utf8', { fatal: true }).decode(bytes))
  requireFact(closed(s, [...metadata, ...disclosed]) &&
    Buffer.from(canonical(s)).equals(bytes) &&
    uuid(s.request_id) && s.request_id === headers['workflow-m5-request-id'] &&
    ['domain_id', 'root_instance_id', 'instance_id', 'visit_id', 'issuer_principal_id',
      'summary_policy_id'].every(k => s[k] === task[k]) &&
    uuid(s.definition_version) && uuid(s.step_id) && s.state === 'ACTIVE' &&
    version(s.authority_epoch) && version(s.workflow_state_version) && text(s.sanitized_summary))
  const d = body.detail
  requireFact(visitMatches(d, task) && d.current_visit.assignee_principal_id === task.issuer_principal_id &&
    d.instance.workflow_state_version === s.workflow_state_version &&
    d.instance.definition_version_id === s.definition_version &&
    d.current_visit.node?.node_id === s.step_id && d.instance.current_node?.node_id === s.step_id &&
    d.instance.cancelled === false && d.instance.archived_at === null &&
    d.instance.is_terminal === false && d.instance.domain_enabled === true)
  const payload = pick(s, disclosed)
  const binding = Object.freeze({
    issuer_principal_id: task.issuer_principal_id, recipient_principal_id: task.recipient_principal_id,
    purpose: task.purpose, target_session_id: task.target_session_id, max_hop: 0,
    authority_epoch: s.authority_epoch, workflow_state_version: s.workflow_state_version,
    issued_at: s.issued_at, expires_at: s.expires_at,
  })
  const content_digest = digest(payload, binding)
  return Object.freeze({ task, targetTurn, request_id: s.request_id, binding,
    payload: Object.freeze({ ...payload, content_digest }) })
}

export function intact(record) {
  const { payload, binding } = record
  return closed(payload, [...disclosed, 'content_digest']) && binding.max_hop === 0 &&
    payload.content_digest === digest(pick(payload, disclosed), binding)
}
