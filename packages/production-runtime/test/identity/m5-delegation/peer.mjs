// Invoked ONLY by the isolated peer.rs.txt test. All synthetic credentials
// arrive on a private pipe, never via argv, inherited service env or disk.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { createWorkflowChannel, parseUniqueJson } from '../../../src/workflow/delegation/channel.js'
import { createWorkflowDelegation } from '../../../src/workflow/delegation/index.js'

const turn = (agentId, sessionId) => Object.freeze({
  agentId, sessionId, turnExecutionId: randomUUID(), processGeneration: 1, isCurrent: () => true,
})
const reply = message => process.stdout.write(JSON.stringify(message) + '\n')
let phase = 'setup'

async function exercise(lines) {
  const next = async () => {
    const { value, done } = await lines.next()
    assert.ok(!done)
    return value
  }
  const { port, tls, tokens, task, plan, expected } = parseUniqueJson(await next())
  assert.ok(Number.isInteger(port) && port >= 49152 && port <= 65535 && port !== 55432)
  assert.notEqual(task.issuer_principal_id, task.recipient_principal_id)
  assert.equal(plan.actor_principal_id, task.recipient_principal_id)
  assert.notEqual(plan.actor_principal_id, plan.verifier_principal_id)
  const owner = turn('issuer', 'main')
  const target = turn('collaborator', task.target_session_id)
  // Same outsider principal as the collaborator. The controlled probe is a
  // distinct, unassigned review turn, never the delegated target session.
  const reader = turn('collaborator', 'main')
  const verifier = turn('verifier', 'main')
  const identities = new Map([
    [owner.agentId, task.issuer_principal_id],
    [target.agentId, task.recipient_principal_id],
    [verifier.agentId, plan.verifier_principal_id],
  ])
  const calls = []
  function observe(secondary) {
    const send = createWorkflowChannel({
      origin: 'https://127.0.0.1:' + port, ca: tls.ca,
      ...(secondary ? tls.other : tls.client),
      tokenFor({ agentId, principalId }) {
        assert.equal(secondary, agentId === verifier.agentId)
        assert.equal(identities.get(agentId), principalId)
        return tokens[agentId]
      },
    })
    // Observe the actual wire response, never substitute a decision.
    return async input => {
      const response = await send(input)
      const { status, headers, body } = response
      const { kind, agentId } = input
      calls.push({
        operation: kind === 'decisions' ? input.body.action : kind, agentId, status,
        result: body.verdict ?? body.error?.code ?? body.visibility,
        hasSnapshot: Object.hasOwn(headers, 'workflow-m5-snapshot'),
        request: headers['workflow-m5-request-id'] ?? body.request_id,
        decision: headers['workflow-m5-decision-id'] ?? body.decision_id,
        correlation: body.correlation_id,
      })
      return response
    }
  }
  const api = createWorkflowDelegation({
    channel: observe(false), verifierChannel: observe(true),
    resolvePrincipal: async id => identities.get(id),
    resolveTask: async current => current === target ? task : null,
  })
  const denied = { ok: false, error: { code: 'authOrObsBoundary', detail: 'denied' } }
  const observed = start => calls.slice(start).map(c => [c.operation, c.agentId, c.status, c.result])

  phase = 'guard'
  for (const action of ['workflow_instance_detail', 'fresh-read']) {
    assert.deepEqual(await api.guard({ turn: target, action, instanceId: task.instance_id }), denied)
  }
  assert.deepEqual(observed(0), [
    ['workflow_instance_detail', target.agentId, 200, 'denied'],
    ['fresh-read', target.agentId, 200, 'denied'],
  ])
  phase = 'issue'
  const issued = await api.issue({ turn: owner, targetTurn: target })
  assert.equal(issued.ok, true)
  phase = 'consume'
  const consume = () => api.consume({ turn: target, handle: issued.handle })
  const result = await consume()
  assert.equal(result.ok, true)
  const { content_digest, ...visible } = result.payload
  assert.deepEqual(visible, expected)
  assert.match(content_digest, /^[a-f0-9]{64}$/)
  assert.deepEqual(observed(2), [
    ['snapshot', owner.agentId, 200, 'full'],
    ['consume', target.agentId, 200, 'allowed'],
  ])
  assert.equal(calls[2].request, calls[3].request)
  reply({ phase, digest: content_digest, request: calls[2].request,
    decision: calls[3].decision, correlation: calls[3].correlation })

  phase = 'probe'
  assert.equal(await next(), 'probe')
  const verdict = await api.probe({ turn: reader, verifierTurn: verifier, plan })
  assert.deepEqual(verdict, { intent: 'mustReject', observed: 'verifiedRejection',
    verdict: 'negativePass', lean: 'negativePass' })
  assert.deepEqual(observed(4), [
    ['probe', reader.agentId, 404, 'workflow_instance_not_found_or_not_visible'],
    ['existence', verifier.agentId, 200, 'MATCH'],
    ['denial', verifier.agentId, 200, 'MATCH'],
  ])
  for (const leg of calls.slice(5)) {
    assert.equal(leg.request, calls[4].request)
    assert.equal(leg.decision, calls[4].decision)
  }
  assert.notEqual(calls[5].correlation, calls[6].correlation)
  reply({ phase, request: calls[4].request, decision: calls[4].decision,
    existence: calls[5].correlation, denial: calls[6].correlation })

  phase = 'revoke'
  assert.equal(await next(), 'revoked')
  assert.deepEqual(await consume(), denied)
  assert.deepEqual(observed(7), [['consume', target.agentId, 200, 'denied']])
  assert.notEqual(calls[7].correlation, calls[3].correlation)
  reply({ phase, decision: calls[7].decision, correlation: calls[7].correlation })

  // ACC-M5A-002. Keep the same nonparticipant, service channel and JWT.
  // Only the service's role data changes between the two prechecks.
  const registration = parseUniqueJson(await next())
  const assigned = turn('collaborator', task.target_session_id)
  const other = turn('issuer', registration.other_session)
  const active = { ...task, binding_id: registration.binding, summary_policy_id: registration.policy }
  const reverse = {
    ...task, binding_id: registration.reverse, summary_policy_id: registration.other_policy,
    target_session_id: other.sessionId, issuer_principal_id: task.recipient_principal_id,
    recipient_principal_id: task.issuer_principal_id,
  }
  const roles = createWorkflowDelegation({
    channel: observe(false),
    resolvePrincipal: async id => identities.get(id),
    resolveTask: async t => t === assigned ? active : t === other ? reverse : null,
  })
  for (const role of ['list', 'auditor']) {
    phase = role
    assert.equal(await next(), role)
    const start = calls.length
    const guard = await roles.guard({
      turn: assigned, action: 'workflow_instance_detail', instanceId: task.instance_id,
    })
    assert.deepEqual(guard, role === 'list' ? denied : null)
    // Delegated turns cannot reissue, even if their principal separately
    // holds an operation grant. No snapshot request in this path.
    assert.deepEqual(await roles.issue({ turn: assigned, targetTurn: other }), denied)
    assert.deepEqual(observed(start), [
      ['workflow_instance_detail', assigned.agentId, 200, role === 'list' ? 'denied' : 'allowed'],
    ])
    const check = calls[start]
    reply({ phase, native: guard === null, decision: check.decision, correlation: check.correlation })

    // Independent issuance challenge from an unassigned control turn after
    // the ordinary GET count was checked. A live M5 registration alone does
    // not make the outsider this Visit's assignee.
    phase = role + '-issue'
    assert.equal(await next(), 'issue')
    const attempt = await roles.issue({ turn: reader, targetTurn: other })
    assert.equal(attempt.ok, false)
    assert.ok(!Object.hasOwn(attempt, 'handle'))
    assert.deepEqual(observed(start + 1), [
      role === 'list'
        ? ['snapshot', reader.agentId, 404, 'workflow_instance_not_found_or_not_visible']
        : ['snapshot', reader.agentId, 200, 'full'],
    ])
    const response = calls[start + 1]
    assert.equal(response.hasSnapshot, false)
    reply({ phase, request: response.request })
  }
  assert.equal(calls.length, 12)
}

if (process.env.M5_DISPOSABLE_PEER !== '1' || process.stdin.isTTY) {
  throw new Error('requires the isolated Core / Svc test harness')
}
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
try {
  await exercise(input[Symbol.asyncIterator]())
} catch {
  // Do not forward assertions, service bodies, TLS data or token errors.
  reply({ phase: 'failed-' + phase })
  process.exitCode = 1
} finally {
  input.close()
}
