import { bindCurrentTurn } from '../../../agent-router/src/reconciliation/current-turn.js'
import { createWorkflowDelegation } from './delegation/index.js'

// A trusted startup option, never a capability or a child RPC. The registry
// must affirm a native (non-delegated) Session with an explicit null.
export function mountWorkflowDelegation(ctx, config) {
  if (config === undefined) return undefined
  const router = ctx.get('agentRouter')
  if (!router) throw new Error('workflow delegation requires the agent Router')

  // The identity provider is mounted after Broker. Resolve it on every use
  // with the actual Agent's own directory entitlement, including on recheck.
  async function resolvePrincipal(agentId) {
    const provider = ctx.get('agentPrincipalReverseResolutionAccess')
    const operation = provider?.handlers?.agent_resolve_principal_by_agent
    const reply = await operation?.resolve({ agentId }, { callerAgentId: agentId })
    if (reply?.ok === true && reply.result?.agentId === agentId) return reply.result.principalId
    throw new Error('principal unavailable')
  }

  const { channel, verifierChannel, resolveTask, now } = config
  const kernel = createWorkflowDelegation({ channel, verifierChannel, resolvePrincipal, resolveTask, now })
  const turns = new WeakSet()
  function turnFor(id, rpc) {
    const turn = bindCurrentTurn(router, id, rpc)
    if (turn) turns.add(turn)
    return turn
  }
  const trusted = turn => turns.has(turn) && turn.isCurrent() ? turn : undefined

  // Only this parent context may mint Turn references. Copying fields,
  // deserializing a handle, or using another runtime's references fails.
  ctx.provide('workflowDelegationAccess', Object.freeze({
    turn: id => turnFor(id),
    issue: (args = {}) => kernel.issue({
      ...args, turn: trusted(args.turn), targetTurn: trusted(args.targetTurn),
    }),
    consume: (args = {}) => kernel.consume({ ...args, turn: trusted(args.turn) }),
    probe: ({ turn, verifierTurn, plan } = {}) => kernel.probe({
      turn: trusted(turn), verifierTurn: trusted(verifierTurn), plan,
    }),
  }))

  return async function workflowReadGuard({ context, action, instanceId }) {
    const turn = context.sourceRpc && turnFor(context.sourceTurnExecutionId, context.sourceRpc)
    const unavailable = { ok: false, error: { code: 'authOrObsBoundary', detail: 'unavailable' } }
    if (!turn || turn.agentId !== context.agentId) return unavailable
    const blocker = await kernel.guard({ turn, action, instanceId })
    return turn.isCurrent() ? blocker : unavailable
  }
}
