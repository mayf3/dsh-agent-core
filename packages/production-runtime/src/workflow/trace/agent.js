import { randomUUID } from 'node:crypto'
import { commandPosition } from '../../../../workflow-execution/src/command-positions.js'
import { createIsolatedWorkflowGateway } from '../../../../broker/src/gateway.js'
import { check, fields, hashBytes, encode, same, string } from '../../../../broker/src/capabilities/workflow/trace-wire/wire.js'

const svcPrefix = 'https://svc.private/internal/v1/workflow-instances/'

/** No external client can install this binding. The parent supplies both peers,
 * the authenticated launch and the pre-authorized transition. Neither the
 * prompt nor RPC parameters are authorities for identity, URL or permission. */
export function createAgentBridge({ journal, identity, service, ledger, current, trust, witness }) {
  let busy = false
  const used = new Set()
  return async function broker(envelope) {
    const { agentId, turnExecutionId, callId, params, handoff } =
      fields(envelope, 'agentId turnExecutionId callId params handoff')
    const job = current()
    check(job && !busy && !used.has(turnExecutionId) && job.agentId === agentId &&
      job.turnExecutionId === turnExecutionId && string(callId))
    check(same(params, { capabilityId: 'workflow_execute', operation: 'transition', args: job.transition }))
    const { principalId, name, messageOrigin, transition } = job
    const { workflowInstanceId, nodeVisitId, attemptId } = messageOrigin
    check(workflowInstanceId === journal.root()[2] && workflowInstanceId === transition.workflowInstanceId)
    const actor = identity.state.clients[name]
    check(actor.agentId === agentId && principalId === actor.principalId)
    const request = encode({ agentId, turnExecutionId, callId, params })
    const native = { agentId, turnExecutionId, callId, nodeVisitId, attemptId, toolName: params.capabilityId }
    const accepted = journal.accept(handoff, request, { trust: trust(), sender: 'harness',
      routeId: 'agent-core/broker', actorPrincipalId: principalId, native })
    busy = true
    used.add(turnExecutionId)
    const frames = []
    const base = svcPrefix + workflowInstanceId
    const preflight = base + '/owner-obligation'
    const submit = base + '/transitions'
    let previous
    async function fetchImpl(url, init) {
      journal.requireStart()
      check(current() === job && busy)
      if (url === identity.state.origin + '/oauth/token') return identity.fetchImpl(url, init)
      const { method, body, headers, signal } = init
      const token = headers.Authorization
      check(token.startsWith('Bearer ') && token.length > 32)
      const idempotencyKey = headers['Idempotency-Key']
      const retry = previous && previous.status === 401 && previous.url === url
      if (url === preflight) check(method === 'GET' && !body && !idempotencyKey && (!previous || retry))
      else {
        check(url === submit && method === 'POST' && string(idempotencyKey))
        check(retry || (previous?.url === preflight && previous.status === 404))
        const { workflowInstanceId: instance, ...expected } = transition
        check(instance === workflowInstanceId && same(JSON.parse(body), expected))
      }
      if (retry) check(previous.idempotencyKey === idempotencyKey)
      const operationId = retry ? previous.operationId : randomUUID()
      const response = await service.invoke({
        name, method, path: new URL(url).pathname, raw: Buffer.from(body ?? ''), signal,
        token: token.slice(7), idempotencyKey, operationId, native,
      })
      previous = { url, status: response.status, operationId, idempotencyKey }
      frames.push({ operationId, status: String(response.status) })
      return new Response(response.body, { status: response.status, headers: { 'content-type': 'application/json' } })
    }
    const gateway = createIsolatedWorkflowGateway({
      authServiceOrigin: identity.state.origin, fetchImpl,
      credential(id) { return id === agentId && job === current() ? identity.credential(name) : undefined },
      resolveWorkflowCommand: input => commandPosition(ledger, input),
      resolveWorkflowProvenance(context) {
        check(job === current() && context.sourceTurnExecutionId === turnExecutionId && context.agentId === agentId)
        return messageOrigin
      },
    })
    journal.event({ kind: 'BROKER', stage: 'INVOKE', native, materials: [{ stage: 'INVOKE', bytes: params }] })
    const context = { agentId, sourceTurnExecutionId: turnExecutionId }
    Object.defineProperty(context, 'sourceRpc', { value: Object.freeze({
      sessionId: job.sessionId, isCurrent: () => job === current() && busy,
    }) })
    const result = await gateway.execute(params, context)
    journal.event({ kind: 'BROKER', stage: 'RETURN', native: { ...native, outcome: result.ok ? 'RECEIVED' : 'REFUSED' },
      materials: [{ stage: 'RETURN', bytes: result }] })
    const rpc = { ok: true, result }
    const response = encode(rpc)
    journal.event({ kind: 'TRANSFER', stage: 'SETTLE', from: [accepted], handoff, native: {
      ...native, routeId: 'agent-core/broker', actorPrincipalId: principalId, outcome: 'RECEIVED',
      operationId: handoff.body.operationId, invocationId: handoff.body.invocationId, attemptOrdinal: handoff.body.attemptOrdinal,
    }, materials: [{ stage: 'RESPONSE', bytes: response }] })
    witness.push({ agentId, turnExecutionId, callId, request: hashBytes(request), response: hashBytes(response), frames })
    check(result.ok && previous?.url === submit && previous.status === 200, 'BROKER_REFUSED')
    busy = false
    return rpc
  }
}
