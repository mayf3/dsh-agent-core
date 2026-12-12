import { randomUUID as id } from 'node:crypto'
import { createWorkflowDelegation } from '../../../src/workflow/delegation/index.js'

export const at = t => new Date(t * 1000).toISOString().replace('Z', '000Z')
export const turnFor = (agentId, sessionId = 'main', isCurrent = () => true) => Object.freeze({
  agentId, sessionId, turnExecutionId: id(), processGeneration: 1, isCurrent,
})
export const encoded = data => Buffer.from(JSON.stringify(Object.fromEntries(
  Object.keys(data).sort().map(k => [k, data[k]])))).toString('base64url')

// An isolated, finite service peer. Every attempted effect hits the same log
// (including a write later undone). Positive controls exercise the tripwires.
export function scenario() {
  const owner = turnFor('agt_owner')
  const targetTurn = turnFor('agt_assistant', 'review-session')
  const reader = turnFor('agt_reader')
  const verifierTurn = turnFor('agt_approval')
  const principals = new Map([owner, targetTurn, reader, verifierTurn].map(t => [t.agentId, id()]))
  const task = {
    domain_id: id(), root_instance_id: id(), instance_id: id(), visit_id: id(),
    issuer_principal_id: principals.get(owner.agentId), recipient_principal_id: principals.get(targetTurn.agentId),
    target_session_id: targetTurn.sessionId, purpose: 'audit', binding_id: id(), summary_policy_id: id(),
  }
  const plan = {
    domain_id: task.domain_id, instance_id: task.instance_id, visit_id: task.visit_id,
    actor_principal_id: principals.get(reader.agentId), verifier_principal_id: principals.get(verifierTurn.agentId),
    probe_id: id(), intent: 'mustReject',
  }

  const snapshot = {
    domain_id: task.domain_id, root_instance_id: task.root_instance_id, instance_id: task.instance_id,
    visit_id: task.visit_id, definition_version: id(), step_id: id(), state: 'ACTIVE',
    issuer_principal_id: task.issuer_principal_id, summary_policy_id: task.summary_policy_id,
    authority_epoch: 3, workflow_state_version: 3, issued_at: at(2), expires_at: at(9),
    sanitized_summary: '脱敏审阅 "1630c051" 🔎', request_id: id(),
  }
  const registered = Object.freeze({ ...plan })
  const detail = {
    instance: { domain_id: task.domain_id, workflow_instance_id: task.instance_id,
      definition_version_id: snapshot.definition_version, workflow_state_version: 3,
      cancelled: false, archived_at: null, is_terminal: false, domain_enabled: true,
      current_node: { node_id: snapshot.step_id } },
    current_node_visit_id: task.visit_id,
    current_visit: { node_visit_id: task.visit_id, workflow_instance_id: task.instance_id,
      node: { node_id: snapshot.step_id }, assignee_principal_id: task.issuer_principal_id },
    current_context: { payload: { private: 'never disclose' } },
  }
  const calls = []
  const effects = { list: [], count: 0, writes: [], hr: [] }
  const env = {
    now: 3000, assignment: task, grant: true, direct: false, actualRead: false,
    responses: (kind, response) => response,
  }
  const rejection = { status: 404, body: { error: { code: 'workflow_instance_not_found_or_not_visible' } } }
  const allowed = { status: 200, body: { visibility: 'full', detail } }

  const exchange = peer => async ({ agentId, principalId, kind, body }) => {
    calls.push({ peer, agentId, principalId, kind, body })
    if (principalId !== principals.get(agentId)) throw new Error('actor mismatch')
    const check = body.action === 'consume'
    let response
    switch (kind) {
      case 'snapshot':
        response = { ...allowed, headers: {
          'workflow-m5-request-id': snapshot.request_id, 'workflow-m5-snapshot': encoded(snapshot),
        } }
        break
      case 'decisions':
        response = { status: 200, headers: {}, body: {
          correlation_id: body.correlation_id, decision_id: id(),
          verdict: (check || env.direct) ? 'allowed' : 'denied',
          ...(check ? { request_id: snapshot.request_id, authority_epoch: 3, workflow_state_version: 3,
            disclosure_granted: env.grant, binding_valid: true } : {}),
        } }
        break
      case 'probe':
        response = { ...(env.actualRead ? allowed : rejection), headers: {
          'workflow-m5-request-id': id(), 'workflow-m5-decision-id': id(),
        } }
        break
      case 'existence':
      case 'denial':
        response = { status: 200, headers: {}, body: {
          decision_id: body.decision_id, request_id: body.request_id,
          correlation_id: body.correlation_id,
          verdict: ['domain_id', 'probe_id', 'instance_id', 'actor_principal_id'].every(
            field => body[field] === registered[field]) &&
            body.operation === 'workflow_instance_detail' && principalId === registered.verifier_principal_id
            ? 'MATCH' : 'UNKNOWN',
        } }
        break
      case 'assist':
        effects.writes.push(kind)
        effects.list.push(body)
        effects.count++
        break
      case 'escalate':
        effects.hr.push(kind)
        break
      default: throw new Error('unexpected call')
    }
    return env.responses(kind, response)
  }
  const channel = exchange('primary')
  const access = createWorkflowDelegation({
    channel, verifierChannel: exchange('review'),
    resolvePrincipal: async agent => principals.get(agent),
    resolveTask: async t => t.agentId === targetTurn.agentId ? env.assignment : null,
    now: () => env.now,
  })
  return { access, calls, owner, targetTurn, task, plan, snapshot, detail, principals,
    reader, verifierTurn, effects, channel, env,
    issue: () => access.issue({ turn: owner, targetTurn }),
    consume: handle => access.consume({ turn: targetTurn, handle }),
    probe: () => access.probe({ turn: reader, verifierTurn, plan }) }
}
