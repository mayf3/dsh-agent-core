import { originalDetail } from './original-evidence.js'
import { attemptIdFor } from '../attempt-identity.js'
import { isTarget, targetView } from './admission-evidence.js'
import { isInstanceTerminal, judgeSettleFromDetail } from '../judgment.js'
import { createAutomaticRecovery } from './automatic.js'
import { RECOVERY_RULE } from './automatic-ledger.js'
import { detailMatchesActivation } from '../owner-assistance-resume-engine.js'

/** E5 assignee probe: when the svc wire carries the visit's/instance's
 *  assignee principal, return it (lowercased) for the exact comparison;
 *  absent fields are not fabricable evidence — the visit-currency check
 *  plus svc's immutable visit rows carry the invariant. */
function findAssigneeOnDetail(detail) {
  if (detail === null || typeof detail !== 'object') return undefined
  const candidates = [
    detail.current_visit?.assignee_principal_id,
    detail.current_visit?.assigneePrincipalId,
    detail.instance?.owner_principal_id,
    detail.instance?.ownerPrincipalId,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') return candidate.toLowerCase()
  }
  return undefined
}


/**
 * @param {object} deps
 * @param {object} deps.ledger - ExecutionLedger. Policy reads and dispatch
 *   remain inside the same single-flight mutation.
 * @param {(principalId: string) => Promise<{ok:true, agentId:string}|{ok:false, code:string}>} deps.resolvePrincipalToAgent
 * @param {(req: {requestId:string, agentId:string, message:string, messageOrigin:object}) => Promise<object>} deps.deliverRun
 * @param {({agentId:string, workflowInstanceId:string}) => Promise<{ok:true, body:object}|{ok:false, code:string}>} deps.readInstanceDetail
 * @param {({requestId:string}) => {state:string, handle?:string, messageId?:string, sessionId?:string, reconciliationHandle?:string}} [deps.resolveCallerCorrelation]
 * @param {Function} deps.buildInstruction
 * @param {Function} deps.provenanceFor - (attempt) => frozen sidecar.
 */
export function createRecoveryOperation({
  ledger,
  currentDispatchMatches,
  mayContinue,
  ready,
  resolvePrincipalToAgent,
  deliverRun,
  readInstanceDetail,
  resolveCallerCorrelation,
  buildInstruction,
  provenanceFor,
  clock = () => Date.now(),
  config = {},
}) {
  const automaticCalls = new WeakSet()
  const automatic = createAutomaticRecovery({ ledger, clock, config, readInstanceDetail, resolvePrincipalToAgent, recover: (args, context) => {
    automaticCalls.add(context)
    return recoverAttempt(args, context)
  } })
  /** Shared FIFO/OwnerLock/fresh-replay recovery. The automatic capability is
   * closure-owned and single-use; public call arguments cannot mint it.
   * E1 requires that capability or explicit authorityRef. Every safety gate
   * precedes recovery_authorized; delivery_started precedes Router invocation.
   * Checkpoint metadata is responsibility only, never business settlement. */
  async function recoverAttempt({ nodeVisitId, authorityRef }, context) {
    const auto = context !== undefined && automaticCalls.has(context)
    if (auto) automaticCalls.delete(context)
    if (!auto && (typeof authorityRef !== 'string' || !authorityRef.trim() || authorityRef.trim() === RECOVERY_RULE)) {
      return { outcome: 'REFUSED_CALL', reason: 'authorityRef is required for every recovery invocation (CTR-WAE-013)' }
    }
    if (auto) authorityRef = RECOVERY_RULE
    try {
      return await ledger.mutateWithRecord(nodeVisitId, async (record, getAttempt) => {
        const attempt = getAttempt()
        if (attempt === undefined) return { outcome: 'NO_OP_NO_ATTEMPT', nodeVisitId }
        if (attempt.state !== 'ACTIVE') return { outcome: 'NO_OP_TERMINAL', nodeVisitId, attemptId: attempt.attemptId }
        if (auto && !automatic.eligible(attempt, context)) return { outcome: 'REFUSED_CALL', reason: 'automatic_trigger_changed_or_disabled', nodeVisitId }
        if (auto) await automatic.checkpoint(record, attempt, context)
        let gateEvidence = { ledger: 'pre_admission_resolution_failure', originalExecution: 'never_started', tools: 'never_dispatched' }
        const audit = () => auto ? automatic.audit(attempt, context, gateEvidence) : undefined
        function hold(evidenceClass) {
          return { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass, nodeVisitId, attemptId: attempt.attemptId }
        }
        async function refuse(refused) {
          if (auto) await automatic.retainRefusal(record, getAttempt(), context)
          await record.recoveryRefused(authorityRef, refused, audit())
          return { outcome: 'RECOVERY_REFUSED', refused, nodeVisitId, attemptId: attempt.attemptId }
        }
        async function dispatch() {
          // E4 — ledger-side shape + delivery-domain evidence.
          if (attempt.phase !== 'resolution_blocked' || attempt.deliveryStartedAtMs !== undefined || attempt.delivered !== undefined) {
            const evidenceClass = attempt.phase === 'planned'
              ? 'not_pre_admission_blocked'
              : `delivery_domain:${attempt.phase}`
            return { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass, nodeVisitId, attemptId: attempt.attemptId }
          }
          // A failed lookup can be repaired. A proven change after a
          // selection cannot be repaired by merely repeating resolution.
          if (attempt.attemptId !== attemptIdFor(attempt.nodeVisitId, attempt.generation ?? 1)) return hold('attempt_identity_unverified')
          if (attempt.targetConflict) return hold('prior_target_conflict')
          if (!mayContinue(attempt)) return hold('retained_operation')
          // E4 — fresh Router correlation for requestId = attemptId: the only
          // passing answer is exactly never_existed with NO attributable fields.
          // pending/settled/evicted/restart_lost/unreadable all refuse
          // (outcome-unknown is never zero); a never_existed answer carrying a
          // handle/messageId is contradictory evidence and refuses too.
          if (typeof resolveCallerCorrelation !== 'function') {
            return { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass: 'router_correlation_unavailable', nodeVisitId, attemptId: attempt.attemptId }
          }
          let correlation
          try {
            correlation = resolveCallerCorrelation({ requestId: attempt.attemptId })
          } catch (error) {
            return { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass: 'router_correlation_error', nodeVisitId, attemptId: attempt.attemptId }
          }
          if (correlation?.state !== 'never_existed') {
            return { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass: `router_correlation:${correlation?.state ?? 'unavailable'}`, nodeVisitId, attemptId: attempt.attemptId }
          }
          if (correlation.handle !== undefined || correlation.messageId !== undefined
            || correlation.sessionId !== undefined || correlation.reconciliationHandle !== undefined) {
            return { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass: 'attributable_delivery_evidence', nodeVisitId, attemptId: attempt.attemptId }
          }
          if (Object.keys(correlation).some(key => key !== 'state')) {
            return { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass: 'unverified_router_evidence', nodeVisitId, attemptId: attempt.attemptId }
          }
          gateEvidence = { ...gateEvidence, router: 'fresh_exact_never_existed_without_linkage', requestId: attempt.attemptId }
          // E5 verification pass — a resolution READ first (the read is NOT the
          // execution re-resolution). A verification failure (identity still
          // unrepaired) appends the fresh resolution_blocked fact the accepted
          // CTR-WAE-012 mandates for EVERY resolution-phase failure ("appended
          // when the resolution phase fails"), with NO recovery_authorized
          // precedent (authorization never precedes this path, and
          // resolution_blocked is not a refusal — the 012 refusal-path
          // constraint stays intact). The attempt stays blocked with ZERO Runs:
          // the designed interim behavior while identity is unrepaired.
          const verified = await resolvePrincipalToAgent(attempt.ownerPrincipalId)
          if (!verified.ok) {
            await record.resolutionBlocked(verified.code)
            return { outcome: `STILL_BLOCKED:${verified.code}`, nodeVisitId, attemptId: attempt.attemptId }
          }
          if (!isTarget(verified.agentId)) {
            return { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass: 'resolved_agent_unverified', nodeVisitId, attemptId: attempt.attemptId }
          }
          // An earlier dependency hold on a resolved Agent is a veto,
          // never authorization to reuse that Agent or switch to another.
          if (attempt.blockedAgentId !== undefined && verified.agentId !== attempt.blockedAgentId) {
            return hold('held_target_changed')
          }
          // E5 — world verification IN THE RESOLVED AGENT'S CONTEXT (the only
          // mechanically decidable view; a poller view cannot see visit
          // currency). Drift or unreadable state ⇒ refused ⇒ terminal — and NO
          // authorization ever precedes a refusal.
          const probe = await readInstanceDetail({ agentId: verified.agentId, workflowInstanceId: attempt.workflowInstanceId })
          if (probe.ok && !originalDetail(probe.body, { workflowInstanceId: attempt.workflowInstanceId })) {
            return { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass: 'instance_identity_unverified', nodeVisitId, attemptId: attempt.attemptId }
          }
          const settle = probe.ok ? judgeSettleFromDetail({ body: probe.body, nodeVisitId }) : undefined
          if (settle === undefined || settle.kind === 'unavailable') {
            const refused = probe.ok ? 'instance_state_unavailable' : `instance_state_unavailable:${probe.code}`
            if (auto) return { outcome: 'RECOVERY_INAPPLICABLE', evidenceClass: refused, nodeVisitId, attemptId: attempt.attemptId }
            return refuse(refused)
          }
          if (settle.kind === 'settled') {
            return refuse(settle.reason)
          }
          // E5 — assignee identity: the visit's assignee is immutable on
          // svc-workflow rows, and when the wire carries it we compare it
          // exactly against the attempt's ownerPrincipalId (drift ⇒ refused).
          const assignee = findAssigneeOnDetail(probe.body?.detail)
          if (assignee !== undefined && assignee !== attempt.ownerPrincipalId.toLowerCase()) {
            const refused = `assignee_no_longer_current:${assignee}`
            return refuse(refused)
          }
          if (isInstanceTerminal(probe.body?.detail?.instance)) {
            return refuse('instance_terminal')
          }
          if (!detailMatchesActivation(probe.body, attempt)) return hold('activation_identity_unverified')
          // PPR2 keeps historical resolution-only rows eligible. A row
          // with a recorded pre-delivery baseline is also bound to it,
          // and to the exact active dispatch. Never manufacture a baseline.
          const version = attempt.preDeliveryWorkflowStateVersion
          if (version !== undefined) {
            if (!Number.isSafeInteger(version) || version < 1
              || probe.body.detail.instance.workflow_state_version !== version) return hold('activation_version_changed')
          }
          // WAE-013's original resolution-only format can run with an
          // embedded local budget. The mounted service always installs
          // a policy provider. Failure or absence of its reply cannot
          // select the standalone contract, even for a manual ruling.
          const standalone = version === undefined && (attempt.generation ?? 1) === 1
            && attempt.retryReason === undefined && attempt.assistanceResume === undefined
            && Object.hasOwn(ledger, 'resolveManagedAttempt') && ledger.resolveManagedAttempt === undefined
          if (!standalone && await currentDispatchMatches(attempt) !== true) return hold('dispatch_unverified')
          const { dispatchIntentId, workflowInstanceId, ownerPrincipalId } = attempt
          const policy = await ledger.attemptPolicy({ dispatchIntentId, nodeVisitId, workflowInstanceId, ownerPrincipalId })
          if (!policy || (policy.agentId !== undefined && policy.agentId !== verified.agentId)
            || ((!attempt.assistanceResume || policy.managed) && (attempt.generation ?? 1) > policy.limit)) {
            return hold('attempt_policy_unverified')
          }
          if (!mayContinue(attempt)) return hold('retained_operation')
          if (!ready(attempt, verified.agentId)) {
            if (attempt.blockedAgentId === undefined) {
              await record.resolutionBlocked('target_dependency_unavailable', verified.agentId)
            }
            return hold('target_dependency_unavailable')
          }
          if (auto && !automatic.enabled()) return { outcome: 'REFUSED_CALL', reason: 'automatic_rule_disabled', nodeVisitId }
          gateEvidence = { ...gateEvidence, world: 'fresh_exact_current_activation', agentId: verified.agentId }
          // E6 — EVERY fresh precondition has now passed (E1–E5): record the
          // governance act, then re-execute resolution FRESH (never the
          // verification read's result — no cache), write-ahead, ONE Run.
          await record.recoveryAuthorized(authorityRef, audit())
          const resolved = await resolvePrincipalToAgent(attempt.ownerPrincipalId)
          if (!resolved.ok) {
            // Identity flapped between verification and execution: the authorized
            // recovery re-blocks the SAME attempt with ZERO Runs (the fresh
            // blocked fact is authorized — it follows its recovery_authorized).
            await record.resolutionBlocked(resolved.code)
            return { outcome: `STILL_BLOCKED:${resolved.code}`, nodeVisitId, attemptId: attempt.attemptId }
          }
          if ((auto && !automatic.enabled()) || targetView(verified.agentId, verified.agentId, resolved.agentId) !== 'dispatch') {
            await record.resolutionBlocked('recovery_authority_or_target_changed')
            return { outcome: 'STILL_BLOCKED:recovery_authority_or_target_changed', nodeVisitId, attemptId: attempt.attemptId }
          }
          if (!mayContinue(attempt)) return hold('retained_operation')
          if (!ready(attempt, resolved.agentId)) {
            await record.resolutionBlocked('target_dependency_unavailable', resolved.agentId)
            return hold('target_dependency_unavailable')
          }
          const requestId = attempt.attemptId
          const message = buildInstruction({
            workflowInstanceId: attempt.workflowInstanceId,
            nodeVisitId: attempt.nodeVisitId,
            dispatchIntentId: attempt.dispatchIntentId,
            attemptId: attempt.attemptId,
          })
          await record.deliveryStarted()
          const delivery = await deliverRun({
            requestId,
            agentId: resolved.agentId,
            message,
            messageOrigin: provenanceFor(attempt),
          })
          if (!delivery.ok) {
            await record.deliveryFailed(`delivery_rejected:${delivery.code}`)
            return { outcome: `DELIVERY_REJECTED:${delivery.code}`, nodeVisitId, attemptId: attempt.attemptId }
          }
          await record.runDelivered({
            agentId: resolved.agentId,
            requestId,
            sessionId: delivery.sessionId,
            reconciliationHandle: delivery.reconciliationHandle,
            messageId: delivery.messageId,
          })
          return {
            outcome: 'RECOVERED_RUN_ADMITTED',
            nodeVisitId,
            attemptId: attempt.attemptId,
            agentId: resolved.agentId,
            sessionId: delivery.sessionId,
          }
        }
        const result = await dispatch()
        if (auto && getAttempt().state === 'ACTIVE' && getAttempt().phase === 'resolution_blocked') {
          await automatic.checkpoint(record, getAttempt(), context, `${result.outcome}${result.evidenceClass ? `:${result.evidenceClass}` : ''}`)
        }
        return result
      })
    } catch (error) {
      // A projection guard fired (e.g. the attempt entered the delivery domain
      // under a concurrent recovery): fail closed without a second delivery.
      return {
        outcome: 'RECOVERY_INAPPLICABLE',
        evidenceClass: 'attempt_changed',
        detail: String(error?.message ?? error).slice(0, 200),
        nodeVisitId,
      }
    }
  }
  return { recoverAttempt, reconcileBlocked: automatic.reconcile }
}
