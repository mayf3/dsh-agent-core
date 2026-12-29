// CTR-OF-005/008. Only this installer can bind this provider to the runtime.
import { isDeepStrictEqual } from 'node:util'
import { AGENT_ID_RE, attemptIdFor } from '../../../../workflow-execution/src/attempt-identity.js'
import { intakeReader } from './custody.js'
import { deadlinePin, deadlineReads } from './deadline.js'
import { sameCustody } from './provider-routing.js'
import { registerOwnerFollowupInstallation } from './launch.js'
import { resolveTrustedWorkflowServiceConfig } from '../owner-assistance-followup.js'
import { originalPending } from '../../../../workflow-execution/src/recovery/case-confirmation.js'
import { settlementKey } from '../../../../workflow-execution/src/recovery/late-settlement.js'
import { isCanonicalUuid, isRfc3339, requiresSpecialPath, validateOwnerFollowupDetail } from '../owner-assistance-followup-contract.js'
import { normalizeRetestInstallerBinding } from '../owner-assistance-followup-retest.js'

const mounts = new WeakMap()
const intakes = new WeakMap()
const deadlines = new WeakMap()
export const boundDeadlineReads = channel => deadlines.get(channel)
// A cloned channel or arbitrary method cannot enable the custody writer.
export const boundIntake = channel => intakes.get(channel)

const stop = Object.freeze({ kind: 'stop' })
const text = s => typeof s === 'string' && s.length > 0 && s === s.trim()

export function confirmedOrigin(origin, coordinates, escalationPrincipalId) {
  return origin?.commandType === 'SYSTEM_EXECUTION_ESCALATION'
    && isCanonicalUuid(origin.systemCommandId) && origin.systemCommandId !== coordinates.requestCommandId
    && origin.requestCommandId === coordinates.requestCommandId
    && origin.assistanceCaseId === coordinates.assistanceCaseId
    && origin.requestedByPrincipalId === escalationPrincipalId
}

// Never substitute the assistance command, Owner wake or last visit alone.
export function originalTermination(detail, attempts, reconcile, owner, verifier, coordinates) {
  const found = attempts.filter(a => a.workflowInstanceId === detail.workflowInstanceId
    && a.nodeVisitId === detail.nodeVisitId)
  if (found.length !== 1) return
  const [a] = found
  const e = a.escalation
  const d = a.delivered
  if (a.state !== 'NEEDS_REVIEW' || e?.reason !== 'ATTEMPTS_EXHAUSTED'
    || !isCanonicalUuid(a.dispatchIntentId) || a.dispatchIntentId !== e.dispatchIntentId
    || !text(a.attemptId) || a.attemptId !== e.lastAttemptId
    || !Number.isSafeInteger(a.generation) || a.generation < 1 || a.generation !== e.attemptCount
    || a.attemptId !== attemptIdFor(a.nodeVisitId, a.generation)
    || !Number.isSafeInteger(a.workflowStateVersionAtDispatch) || a.workflowStateVersionAtDispatch < 1
    || detail.workflowStateVersion !== a.workflowStateVersionAtDispatch + 1
    || !text(d?.reconciliationHandle) || !text(d.messageId) || d.requestId !== a.attemptId
    || !text(d.agentId) || !isCanonicalUuid(a.ownerPrincipalId)
    || !originalPending(detail, { ...e, workflowInstanceId: a.workflowInstanceId, nodeVisitId: a.nodeVisitId },
      { assistanceCaseId: coordinates.assistanceCaseId, workflowStateVersion: coordinates.expectedWorkflowStateVersion,
        ownerPrincipalId: owner.ownerPrincipalId })) return
  const participants = [owner.agentId, owner.ownerPrincipalId, verifier.verifierId].map(id => id.toLowerCase())
  if ([a.ownerPrincipalId, d.agentId, detail.requestedByPrincipalId]
    .some(id => participants.includes(id.toLowerCase()))) return
  const fact = reconcile(d.reconciliationHandle)
  if (!fact?.snapshot || !text(fact.snapshot.promptRequestId)
    || fact.snapshot.messageId !== d.messageId || !settlementKey(a, fact)) return
  return Object.freeze({ originalOperationRef: a.dispatchIntentId, attemptRef: a.attemptId, termination: 'TERMINATED' })
}

export function bindOwnerEvidence(installation, ledger, router, gateway) {
  const attach = mounts.get(installation)
  if (!attach) return
  mounts.delete(installation)
  attach({
    detail: (agentId, assistanceCaseId) => gateway.execute({
      capabilityId: 'workflow_assistance_read', operation: 'detail', args: { assistanceCaseId },
    }, { agentId }),
    routing: (agentId, assistanceCaseId) => gateway.execute({
      capabilityId: 'workflow_assistance_read', operation: 'decision_routing', args: { assistanceCaseId },
    }, { agentId }),
    inbox: agentId => gateway.execute({
      capabilityId: 'workflow_assistance_read', operation: 'owner_inbox', args: { limit: 50 },
    }, { agentId }),
    inspect: (detail, owner, verifier, coordinates) => ledger.inspectFresh((attempts, read) => {
      if (read.tailIncomplete !== false) return
      return originalTermination(detail, attempts, handle => router.getTurnReconciliation(handle), owner, verifier, coordinates)
    }),
  })
}

// Installation inputs are pre-bound capabilities. Keep all live authority
// checks at the existing acceptance and final Broker send boundaries.
export function createBoundOwner({ approval, readDelegation, readReceipt }) {
  const pinned = structuredClone(approval)
  const { service, binding: original, scope, verifier } = pinned
  const { ownerPrincipalId, agentId } = original
  const { domainId, definitionKey, nodeKey, escalationPrincipalId, validFromMs, expiresAtMs } = scope
  // Svc detail exposes the immutable node UUID, not its version UUID.
  // A version-scoped installer must pin the pair before the first read.
  const versioned = Object.hasOwn(scope, 'definitionVersionId') || Object.hasOwn(scope, 'nodeId')
  const deadline = deadlinePin(scope, versioned)
  const independent = normalizeRetestInstallerBinding({ ...verifier, proposerId: agentId })
  if (!independent.ok || !resolveTrustedWorkflowServiceConfig(service).ok
    || (versioned && (!isCanonicalUuid(scope.nodeId) || !isCanonicalUuid(scope.definitionVersionId)))
    || !text(agentId) || !AGENT_ID_RE.test(agentId) || !isCanonicalUuid(domainId) || ![nodeKey, definitionKey].every(text)
    || !isCanonicalUuid(escalationPrincipalId) || escalationPrincipalId === ownerPrincipalId
    || !isCanonicalUuid(ownerPrincipalId) || !text(original.bindingId) || original.enabled !== true
    || !Number.isSafeInteger(validFromMs) || !Number.isSafeInteger(expiresAtMs) || validFromMs >= expiresAtMs
    || !isDeepStrictEqual(original.capabilities?.slice().sort(), ['workflow.execute', 'workflow.read'])
    || typeof readDelegation !== 'function' || typeof readReceipt !== 'function' || readDelegation === readReceipt
    || independent.binding.verifierId.toLowerCase() === ownerPrincipalId.toLowerCase()) {
    throw new TypeError('invalid scoped Owner installation')
  }
  const check = independent.binding
  function valid() {
    try {
      return Date.now() >= validFromMs && Date.now() < expiresAtMs
        && isDeepStrictEqual(approval, pinned) && isDeepStrictEqual(readDelegation(), pinned)
    } catch { return false }
  }
  if (!valid()) throw new TypeError('Owner delegation unavailable')
  let source
  async function read(id) {
    if (!source || !valid() || (deadline && id !== deadline.assistanceCaseId)) return
    const reply = await source.detail(agentId, id)
    const d = reply?.result
    if (reply?.ok === false && ['service_unavailable', 'unavailable'].includes(reply.error?.code)) return false
    if (reply?.ok !== true || d?.domainId !== domainId || d.definitionKey !== definitionKey
      || d.node?.nodeKey !== nodeKey || (versioned && d.node.nodeId !== scope.nodeId)
      || d.assistanceCaseId !== id || d.ownerFollowup?.ownerPrincipalId !== ownerPrincipalId
      || !isRfc3339(d.createdAt) || (!deadline && Date.parse(d.createdAt) < validFromMs)
      || d.status !== 'OWNER_PENDING' || d.nodeVisitId !== d.currentNodeVisitId
      || d.requestedByPrincipalId !== escalationPrincipalId || requiresSpecialPath(d).required || !valid()) return
    return reply
  }
  const readIntake = Object.hasOwn(scope, 'acceptTechnicalCustody') && scope.acceptTechnicalCustody === true
    ? intakeReader({ read, routing: id => source.routing(agentId, id), ownerPrincipalId, valid }) : undefined
  const audit = deadline && deadlineReads({
    pin: deadline, read, valid, ownerPrincipalId, domainId,
    routing: id => source.routing(agentId, id), inbox: () => source.inbox(agentId),
  })
  const channel = Object.freeze({
    binding: Object.freeze({ ...original, capabilities: Object.freeze(original.capabilities), get enabled() { return valid() } }),
    verifier: check, resumeOnReady: !audit, stopAfterResolve: true,
    async ready({ packet }) {
      if (audit) return audit.ready(packet)
      const reply = await read(packet.assistanceCaseId)
      if (!reply) return reply
      if (validateOwnerFollowupDetail(reply, packet).ok) return true
    },
    async nextSuggestion({ packet, step, basis }) {
      if (audit || step !== 0 || packet.reason === 'DEADLINE' || !valid()) return stop
      if (readIntake && basis.decisionCohort === 'MANAGED') {
        const offer = await readIntake(packet, basis)
        if (!offer) return stop
        if (offer.route.result.custodyState === 'PENDING_HANDOFF') {
          return { kind: 'write', operation: 'custody', basis, payload: {
            decisionRevision: basis.decisionRevision, custodyState: 'ACCEPTED',
          } }
        }
      }
      return { kind: 'write', operation: 'resolve', basis, payload: {
        expectedWorkflowStateVersion: basis.workflowStateVersion,
        resolution: { message: 'Independent recheck cleared the original blocker. Resume on the same visit.' },
      } }
    },
    async trustedOriginalExecution(c, reason) {
      if (audit) return
      const reply = await read(c.assistanceCaseId)
      const d = reply?.result
      if (!d || reason === 'DEADLINE' || c.ownerPrincipalId !== ownerPrincipalId
        || !validateOwnerFollowupDetail(reply, { ...c, reason }).ok
        || d.requestCommandId !== c.requestCommandId || d.decisionCohort !== c.decisionCohort) return
      if (d.decisionCohort === 'MANAGED') {
        const view = await source.routing(agentId, c.assistanceCaseId)
        if (!valid() || !sameCustody(view, d, c)) return
      } else if (!c.decisionRevisionAbsent) return
      const record = await source.inspect(d, original, check, c)
      if (valid()) return record
    },
    async obtainReceipt(context) {
      if (audit || !valid()) return
      // Send lookup coordinates only. The verifier must supply its own
      // identity, execution, version, timestamps and effect facts.
      const { assistanceCaseId, round } = context.coordinates
      const receipt = await readReceipt(Object.freeze({ assistanceCaseId, round }))
      // A requester can copy supportingPayload. Require the independent
      // source to attest the completed system -> request receipt link.
      if (valid() && confirmedOrigin(receipt?.origin, context.coordinates, escalationPrincipalId)) {
        return structuredClone(receipt)
      }
    },
    // No authoritative per-write receipt reader. Preserve the UNKNOWN barrier.
    async reconcile() { return undefined },
  })
  const installation = Object.freeze({ service: Object.freeze(structuredClone(service)), channels: Object.freeze([channel]) })
  if (readIntake) intakes.set(channel, readIntake)
  if (audit) deadlines.set(channel, audit)
  mounts.set(installation, readers => { source = readers })
  return installation
}

// Called by the controlled launcher in the same process, before importing
// scripts/production-runtime.mjs. There is no provider discovery or fallback.
export function registerBoundOwner(inputs) {
  registerOwnerFollowupInstallation(createBoundOwner(inputs))
}
