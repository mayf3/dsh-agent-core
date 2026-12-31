import { createHash } from 'node:crypto'
import { AGENT_ID_RE, attemptIdFor, validateIntentIds } from './attempt-identity.js'

export const DELIVERY_WAL_PROTOCOL = 'write_ahead_v1'

export async function prepareLedgerAttemptPlan(preparePlan, context) {
  if (typeof preparePlan !== 'function') return { ok: true, plan: {} }
  try {
    const plan = await preparePlan(context)
    return Number.isSafeInteger(plan?.preDeliveryWorkflowStateVersion) && plan.preDeliveryWorkflowStateVersion >= 0
      ? { ok: true, plan } : { ok: false }
  } catch { return { ok: false } }
}

/** WEC4's engine-only collection stages. Arbitrary legacy callbacks retain
 * their original held-lock discipline; only these named reads may leave it. */
export function isBoundedCollection(preparePlan) {
  return preparePlan !== null && typeof preparePlan === 'object'
    && ['capture', 'collect', 'validate'].every(key => typeof preparePlan[key] === 'function')
}

export function ledgerAttemptPlanContext({ dispatchIntentId, nodeVisitId, workflowInstanceId, ownerPrincipalId, existing, generation, ownerResume, policy }) {
  return {
    intent: { dispatchIntentId, nodeVisitId, workflowInstanceId, ownerPrincipalId },
    existing: existing === undefined ? undefined : { ...existing },
    ...(policy?.agentId === undefined ? {} : { policyAgentId: policy.agentId }),
    generation,
    retryReason: ownerResume ? 'owner_assistance_resolved' : existing === undefined ? undefined : 'stale_no_progress',
  }
}

export function buildAttemptPlannedEvent({
  attemptId, nodeVisitId, dispatchIntentId, workflowInstanceId, ownerPrincipalId,
  generation, existing, ownerResume, plan, atMs,
}) {
  return {
    kind: 'attempt_planned', attemptId, deliveryProtocol: DELIVERY_WAL_PROTOCOL,
    nodeVisitId: nodeVisitId.toLowerCase(), dispatchIntentId: dispatchIntentId.toLowerCase(),
    workflowInstanceId: workflowInstanceId.toLowerCase(), ownerPrincipalId: ownerPrincipalId.toLowerCase(),
    atMs,
    ...(generation === 1 ? {} : { generation }),
    ...(existing === undefined ? {} : { retryReason: ownerResume ? 'owner_assistance_resolved' : 'stale_no_progress' }),
    preDeliveryWorkflowStateVersion: plan.preDeliveryWorkflowStateVersion,
    ...(plan.assignmentProfile === undefined ? {} : { assignmentProfile: plan.assignmentProfile }),
    ...(ownerResume ? {
      retryReason: 'owner_assistance_resolved', previousAttemptId: existing.attemptId,
      assistanceResume: plan.assistanceResume,
    } : {}),
  }
}

// The first plan is the durable allocation. An operation selects its position,
// never the number of times that the agent has tried to perform it.
const positions = Object.freeze({ create_instance: 1, transition: 2, cancel_instance: 3, archive_instance: 4 })

function binding(intent, actor, clientId) {
  if (typeof actor !== 'string' || !AGENT_ID_RE.test(actor)
    || typeof clientId !== 'string' || !clientId.trim()) return null
  return createHash('sha256').update(JSON.stringify([
    'workflow.execute.binding.v1', intent.workflowInstanceId.toLowerCase(), intent.nodeVisitId.toLowerCase(),
    intent.dispatchIntentId.toLowerCase(), intent.ownerPrincipalId.toLowerCase(), actor, clientId,
  ])).digest('hex')
}

export function allocateCommands(event, existing, agentId, clientFor) {
  if (existing) return existing.commandAllocation
  let clientId
  try { if (agentId) clientId = clientFor?.(agentId) } catch { /* no evidence for writes */ }
  return Object.freeze({ positions, binding: binding(event, agentId, clientId) })
}

export function replayPlanIdentity(event, current, generation, isOwnerResume) {
  const identity = {
    attemptId: event.attemptId, generation, dispatchCount: generation,
    ...(current ? { previousAttemptId: current.attemptId,
      retryReason: isOwnerResume ? 'owner_assistance_resolved' : 'stale_no_progress' } : {}),
  }
  const allocation = event.commandAllocation
  if (allocation === undefined && current?.commandAllocation === undefined) return identity
  validateIntentIds(event)
  const hash = allocation?.binding
  if (!Number.isSafeInteger(generation) || (!current && generation !== 1)
    || event.attemptId !== attemptIdFor(event.nodeVisitId, generation)
    || (hash !== null && (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)))
    || JSON.stringify(allocation) !== JSON.stringify({ positions, binding: hash })
    || (current && current.commandAllocation?.binding !== hash)) {
    // Preserve other Visits and existing recovery diagnostics. An invalid
    // allocation stays unusable, including on all later generations.
    return { ...identity, commandAllocation: Object.freeze({ positions, binding: null }) }
  }
  return { ...identity, commandAllocation: Object.freeze({ positions, binding: hash }) }
}

// Existing delivery records are stamped with the instance by appendEvent.
// Do not let an absent or contradictory stamp become valid on later re-entry.
export function verifyCommandDelivery(current, event) {
  if (!current?.commandAllocation?.binding) return
  if (typeof event.workflowInstanceId !== 'string' || event.workflowInstanceId.toLowerCase() !== current.workflowInstanceId
    || !Number.isSafeInteger(event.atMs) || (event.attemptId !== undefined && event.attemptId !== current.attemptId)
    || (event.kind === 'run_delivered' && (current.phase !== 'delivery_started' || event.requestId !== current.attemptId))) {
    current.commandAllocation = Object.freeze({ positions, binding: null })
  }
}

// A synchronous Router can invoke tools before returning its delivery
// receipt, while the admission already owns OwnerLock. Re-entering the
// lock from that RPC would deadlock. Read its fsynced in-lock projection
// only during this scope. Never infer delivery from an abandoned start.
const writing = new WeakMap()
export function noteDeliveryStart(ledger, result) {
  writing.get(ledger)?.add(result.attempt.attemptId)
  return result
}
export async function withinLedgerMutation(ledger, operation) {
  writing.set(ledger, new Set())
  try { return await operation() }
  finally { writing.delete(ledger) }
}

export async function commandPosition(ledger, { origin, operation, agentId, sessionId, turnExecutionId, clientId }) {
  if (origin?.kind !== 'workflow_execution' || !Object.hasOwn(positions, operation)
    || typeof sessionId !== 'string' || !sessionId || typeof turnExecutionId !== 'string' || !turnExecutionId) return
  function inspect(row, duringDelivery) {
    if (row?.state !== 'ACTIVE' || !row.commandAllocation?.binding || row.deliveryProtocol !== DELIVERY_WAL_PROTOCOL
      || !Number.isSafeInteger(row.deliveryStartedAtMs) || row.attemptId !== origin.attemptId
      || row.workflowInstanceId !== origin.workflowInstanceId.toLowerCase()
      || binding(row, agentId, clientId) !== row.commandAllocation.binding) return
    if (row.phase === 'run_delivered') {
      const receipt = row.delivered
      if (receipt?.requestId !== row.attemptId || receipt.agentId !== agentId
        || receipt.sessionId !== sessionId || receipt.reconciliationHandle !== turnExecutionId) return
    } else if (row.phase !== 'delivery_started' || !duringDelivery) return
    return Object.freeze({ workflowInstanceId: row.workflowInstanceId, nodeVisitId: row.nodeVisitId,
      dispatchIntentId: row.dispatchIntentId, ordinal: row.commandAllocation.positions[operation],
      // Diagnostic eligibility only. Never part of the durable allocation or key.
      initialGeneration: row.generation === 1 })
  }
  const visit = origin.nodeVisitId.toLowerCase()
  if (writing.has(ledger)) return inspect(ledger.get(visit), writing.get(ledger).has(origin.attemptId))
  return ledger.inspectFresh((rows, read) => read.tailIncomplete ? undefined
    : inspect(rows.find(item => item.nodeVisitId === visit), false))
}
