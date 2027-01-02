import { relayScheduledCommand } from './process/scheduler-receipt.js'
import { hasAssignment, invokeAssignment } from './assignment-profile.js'
/**
 * @agent-core/agent-router/src/parent-rpc-relay.js — the parent-RPC relay
 * the Router installs on every per-agent process (extracted from the former
 * src/index.js startup wiring in the PR #42 structure refactor — no
 * semantic change).
 *
 * A per-agent process asks the Control Plane to run a Router domain
 * operation (switch) or a trusted Broker capability call (broker). The DSH
 * tool itself owns no policy — it forwards the request over the
 * demo-server parent-RPC channel; every decision happens here in the
 * Router.
 */

import { NATIVE_GOAL_RPC_METHOD, admitNativeGoalContinuation } from './process/native-goal-admission.js'

import { bindWebsiteNativeMessage } from './process/website-inquiry-admission.js'

/** The tool method name per-agent processes use over the parent-RPC relay. */
export const SWITCH_RPC_METHOD = 'agent-core/switchAgent'

/**
 * The parent-RPC method for trusted Broker capability calls (relay ->
 * gateway). The child sends ONLY { capabilityId, operation, args }; the
 * caller identity is decided by the Router from the actual proc.agentId.
 * Kept in sync with packages/broker/src/relay.js (BROKER_RPC_METHOD).
 */
export const BROKER_RPC_METHOD = 'agent-core/broker'

/**
 * AGENT_CORE_AGENT_SESSION_MESSAGING_V1 R3 — exact source-turn proof at the
 * parent-RPC boundary. The runtime-owned source correlation is the child's
 * rpcMeta.turnExecutionId, trusted ONLY when it passes all three frozen
 * conditions: it belongs to THIS AgentProcess generation (the executions map
 * is per-process and minted under this generation), it is present in that
 * process's execution map, and it is not settled. This works for a source
 * Run that itself originated through deliver() (no activeIngressContext
 * exists there) and for the ordinary turn-mode path alike; missing or stale
 * proof yields `undefined` and the capability fails before Router delivery.
 */
function provenSourceTurnExecutionId(proc, rpcMeta) {
  const candidate = rpcMeta?.turnExecutionId
  if (typeof candidate !== 'string' || candidate === '') return undefined
  const execution = proc.executions?.get(candidate)
  if (execution === undefined || execution.settled === true) return undefined
  return candidate
}

// Keep the live RPC proof private to the immediate gateway. Spreading the
// trusted context for unrelated LOCAL handlers must not copy this closure.
function withRpcSource(context, proc, getProc, execution, signal, permit) {
  const origin = execution?.workflowProvenance
  const originalAttempt = origin?.attemptId
  const originalVisit = origin?.nodeVisitId
  const session = execution?.sessionId
  const generation = proc.processGeneration
  const source = Object.freeze({
    processGeneration: proc.processGeneration,
    sessionId: execution?.sessionId,
    // A restricted reader can recheck the same parent-owned turn on receipt.
    ...(permit === undefined ? {} : { maySend: key => source.isCurrent() && permit(key, source.isCurrent) === true }),
    ...(typeof permit?.readOriginal === 'function' ? {
      originalInstanceId: execution?.workflowProvenance?.workflowInstanceId,
      readOriginal: (agentId, args) => permit.readOriginal(agentId, args, source.isCurrent),
    } : {}),
    isCurrent: () => execution !== undefined && (!permit?.readOriginal ||
      (proc.processGeneration === generation && execution.workflowProvenance === origin &&
        origin?.attemptId === originalAttempt && origin?.nodeVisitId === originalVisit &&
        execution.sessionId === session && origin?.workflowInstanceId === source.originalInstanceId))
      && getProc() === proc && proc.agentId === context.agentId
      && proc.state === 'READY' && proc.exit === undefined && !signal?.aborted
      && proc.executions?.get(context.sourceTurnExecutionId) === execution
      && !execution.settled && !execution.unknownMarked,
  })
  return Object.defineProperty(context, 'sourceRpc', { value: source })
}

/**
 * Create the per-process parent-RPC handler bound to one agent slot.
 * @param {object} deps
 * @param {string} deps.agentId - the ACTUAL identity of the owning process
 *   (the trusted spawning relationship — never anything the child says).
 * @param {object} deps.log - structured logger.
 * @param {function} deps.getProc - () => the wired process (read lazily so
 *   the handler can be installed on the proc it dispatches for).
 * @param {function} deps.getBrokerGateway - () => broker gateway service
 *   (ctx.get('brokerGateway'), resolved lazily per request).
 * @param {function} deps.switchAgent - the unified switch domain operation
 *   (binding-resolution).
 */
export function createParentRpcHandler({ agentId, log, getProc, getBrokerGateway, switchAgent }) {
  return async (method, params, rpcMeta = {}) => {
    // Generic stop barrier: a child that is draining, exited, or whose exit
    // the parent has already observed loses every parent-side effect path
    // (Broker capability call and Binding mutation) BEFORE gateway lookup or
    // effect dispatch. This is the agent-agnostic old-worker fence: a child
    // on the far side of the stop barrier can never start another parent-side
    // effect, no matter which Agent it belongs to or how it was stopped.
    const boundProc = getProc()
    if (boundProc?.state === 'DRAINING' || boundProc?.state === 'EXITED'
        || boundProc?.exit !== undefined) {
      return { ok: false, error: { code: 'PROCESS_STOP_BARRIER_EFFECT_DENIED' } }
    }
    if (hasAssignment(boundProc) && method !== BROKER_RPC_METHOD) {
      return { ok: false, error: { code: 'ASSIGNMENT_OPERATION_DENIED' } }
    }
    if (method === NATIVE_GOAL_RPC_METHOD) return admitNativeGoalContinuation(boundProc, params, rpcMeta)
    if (method === 'agent-core/websiteInquiryMap') return bindWebsiteNativeMessage(boundProc, params, rpcMeta)
    if (method === BROKER_RPC_METHOD) {
      // TRUSTED CREDENTIAL BROKER: the caller identity is THIS proc's
      // actual agentId (the trusted spawning relationship) — never
      // anything the child says. Forged self-reported fields are ignored.
      const selfReported = [
        'agentId', 'callerAgentId', 'principalId', 'clientId', 'scope', 'audience', 'authorization',
        'processGeneration', 'turnExecutionId', 'channelNamespace', 'channelConversationId',
        'feishuChatId', 'feishuConversationId', 'feishuMessageId',
        'ingressContext', 'activeIngressContext',
        'sourceTurnExecutionId', 'workflowProvenance',
      ].filter((field) => params?.[field] !== undefined)
      if (selfReported.length > 0) {
        log.log(`[broker] agent ${agentId}: IGNORING child-supplied identity fields: ${selfReported.join(', ')}`)
      }
      const proc = getProc()
      const sourceTurnExecutionId = provenSourceTurnExecutionId(proc, rpcMeta)
      const execution = proc.executions?.get(sourceTurnExecutionId)
      const workflowProvenance = execution?.workflowProvenance
      // An explicit correlation that no longer proves a live execution must
      // not become an ordinary call after finishExecution removes the entry.
      if (sourceTurnExecutionId === undefined && (rpcMeta.turnExecutionId !== undefined
        || [...(proc.executions?.values() ?? [])].some(e => e.settled !== true && e.workflowProvenance !== undefined))) {
        return { ok: false, error: { code: 'authoritative_reference_unavailable' } }
      }
      const active = proc.activeIngressContext
      const activeExecution = active && proc.executions?.get(active.turnExecutionId)
      const boundIngressContext = active
        && active.callerAgentId === agentId
        && active.processGeneration === proc.processGeneration
        && rpcMeta.turnExecutionId === active.turnExecutionId
        && activeExecution !== undefined
        && activeExecution.settled !== true
        ? active
        : undefined
      const gateway = getBrokerGateway()
      log.log(`[broker] execute as agent ${agentId} (capability ${params?.capabilityId})`)
      // Return the gateway's INVOKE-SHAPED envelope ({ok:true,result} |
      // {ok:false,error}) VERBATIM. The transport envelope is built for us by
      // the wire: rpc-channel carries this value as rpc.response
      // params.result and the child-side RPC server resolves
      // {ok:true, result: params.result} — exactly the TWO layers the
      // child's broker relay unwraps (relay.js header contract: the
      // model-visible result is byte-identical to direct execution).
      // Wrapping it here as well would double-wrap on the child side and
      // break the relay's exact-shape unwrap — the production defect behind
      // every scheduler create returning mutation_outcome_unknown while the
      // store had committed (reads only leaked an extra {ok,result} layer).
      const input = { capabilityId: params?.capabilityId, operation: params?.operation, args: params?.args }
      return relayScheduledCommand(proc, execution, input, command => {
        if (gateway === undefined || typeof gateway.execute !== 'function') {
          return { ok: false, error: { code: 'invalid_arguments', detail: 'broker gateway unavailable in the control plane' } }
        }
        return invokeAssignment(proc, execution, command, permit => gateway.execute(
          command,
          withRpcSource({
            agentId, // ACTUAL identity — decided here, never from params
            // Re-verify the Router-owned process/generation/execution binding
            // at RPC receipt; stale/cleared/replaced contexts become absent and
            // Scheduler fails before any credential or store access.
            ingressContext: boundIngressContext,
            // R3 exact source-turn correlation for the messaging capability —
            // proven against the execution map above, absent when stale.
            sourceTurnExecutionId,
            ...(workflowProvenance === undefined ? {} : { workflowProvenance }),
            // Trusted-channel-only logical invocation anchor. It correlates a
            // lost response to this gateway-derived caller; it never supplies
            // identity and is never taken from model arguments.
            ...(typeof params?.invocationCorrelation === 'string'
              && params.invocationCorrelation.length >= 8
              && params.invocationCorrelation.length <= 128
              && /^[\x21-\x7e]+$/.test(params.invocationCorrelation)
              ? { invocationCorrelation: params.invocationCorrelation }
              : {}),
          }, proc, getProc, execution, rpcMeta.signal, permit),
        ))
      })
    }
    if (method !== SWITCH_RPC_METHOD) {
      throw new Error(`agent-router: unknown parent-RPC method ${method}`)
    }
    const proc = getProc()
    if (proc.activeBindingContext === undefined) {
      throw new Error('agent-router: no active binding context for this process (switch tool called outside a routed turn)')
    }
    return switchAgent(proc.activeBindingContext, params?.targetAgentId, {
      targetSessionId: params?.targetSessionId,
      workspace: params?.workspace,
    })
  }
}
