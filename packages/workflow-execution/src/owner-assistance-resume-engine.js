import { captureTarget, isTarget } from './recovery/admission-evidence.js'
import { attemptIdFor } from './attempt-identity.js'
import { isInstanceTerminal, judgeDispatchVersionFromDetail, normalizeDueIntent } from './judgment.js'
import { quiescent, staleCreditAt } from './recovery/continuation.js'
import { originalDetail, originalTurn } from './recovery/original-evidence.js'
import { outcomeCompatible } from './recovery/late-settlement.js'
import { validateOwnerAssistanceResumeEvidence } from './owner-assistance-resume.js'

function sameId(left, right) {
  return typeof left === 'string' && typeof right === 'string' && left.toLowerCase() === right.toLowerCase()
}

export function detailMatchesActivation(body, identity) {
  const detail = body?.detail
  const visit = detail?.current_visit
  const instance = detail?.instance
  return body?.visibility === 'full'
    && instance?.is_terminal === false
    && !isInstanceTerminal(instance)
    && sameId(instance?.workflow_instance_id, identity.workflowInstanceId)
    && sameId(detail?.current_node_visit_id, identity.nodeVisitId)
    && sameId(visit?.node_visit_id, identity.nodeVisitId)
    && sameId(visit?.workflow_instance_id, identity.workflowInstanceId)
    && sameId(visit?.assignee_principal_id, identity.ownerPrincipalId)
}

export function createOwnerAssistanceResumeOperations({
  fetchDuePage, resolvePrincipalToAgent, readInstanceDetail,
  readOwnerAssistanceResumeEvidence, resolveCallerCorrelation, getTurnReconciliation, deliverRun,
  buildInstruction, provenanceFor, duePageLimit,
}) {
  // Only detail/evidence collection is unlocked. Principal resolution is
  // captured under admission ownership; final equality uses canonical reads
  // under that same ownership, without collecting Owner evidence a second time.
  const prepareAttemptPlan = {
    async capture({ intent, existing, policyAgentId }) {
      const resolved = await resolvePrincipalToAgent(intent.ownerPrincipalId)
      const agentId = captureTarget(policyAgentId, resolved)
      return { request: {
        ...(agentId === undefined ? {} : { agentId }),
        workflowInstanceId: intent.workflowInstanceId,
      }, reconciliation: existing === undefined ? undefined : queryTurnReconciliation(existing) }
    },
    async collect({ intent, existing, retryReason }, { request }) {
      try {
        const read = await readInstanceDetail(request)
        const version = read?.body?.detail?.instance?.workflow_state_version
        if (!read?.ok || !detailMatchesActivation(read.body, intent)
          || !Number.isInteger(version) || version < 1) return undefined
        if (retryReason === 'stale_no_progress' && !staleCreditAt(existing, version)) return undefined
        const plan = { agentId: request.agentId, preDeliveryWorkflowStateVersion: version }
        if (retryReason === 'owner_assistance_resolved') {
          if (typeof readOwnerAssistanceResumeEvidence !== 'function' || existing === undefined) return undefined
          const result = await readOwnerAssistanceResumeEvidence({
            dispatchIntentId: intent.dispatchIntentId,
            previousAttemptId: existing.attemptId,
            preDeliveryWorkflowStateVersion: existing.preDeliveryWorkflowStateVersion,
          })
          if (result?.ok !== true) return undefined
          const checked = validateOwnerAssistanceResumeEvidence(result?.evidence, {
            dispatchIntentId: intent.dispatchIntentId,
            workflowInstanceId: intent.workflowInstanceId,
            nodeVisitId: intent.nodeVisitId,
            ownerPrincipalId: intent.ownerPrincipalId,
            previousAttemptId: existing.attemptId,
            previousPreDeliveryWorkflowStateVersion: existing.preDeliveryWorkflowStateVersion,
            preDeliveryWorkflowStateVersion: version,
          })
          if (!checked.ok) return undefined
          plan.assistanceResume = checked.evidence
        }
        return plan
      } catch { return undefined }
    },
    async validate({ intent, existing, retryReason }, plan, { request, reconciliation }) {
      if (plan.agentId !== request.agentId) return false
      if (retryReason === 'stale_no_progress' && !staleCreditAt(existing, plan.preDeliveryWorkflowStateVersion)) return false
      if (retryReason === 'owner_assistance_resolved' && !quiescent(reconciliation, true)) return false
      // The due projection attests the current ACTIVE dispatch. Detail alone
      // attests only instance/visit/assignee, so unchanged local replay or two
      // matching collection reads cannot substitute for this canonical check.
      if (!await currentDispatchMatches(intent)) return false
      const read = await readInstanceDetail(request)
      return read?.ok === true && detailMatchesActivation(read.body, intent)
        && read.body.detail.instance.workflow_state_version === plan.preDeliveryWorkflowStateVersion
        && (existing === undefined || JSON.stringify(queryTurnReconciliation(existing)) === JSON.stringify(reconciliation))
    },
  }

  async function currentDispatchMatches(identity) {
    let cursor
    const seen = new Set()
    for (;;) {
      const page = await fetchDuePage({ limit: duePageLimit, ...cursor })
      if (page?.ok !== true || !Array.isArray(page.items) || page.items.length > duePageLimit) return false
      for (const raw of page.items) {
        const normalized = normalizeDueIntent(raw)
        if (!normalized.ok) return false
        const tuple = JSON.stringify([raw.nextEligibleAt, raw.dispatchIntentId])
        if (seen.has(tuple)) return false
        seen.add(tuple)
      }
      const matches = page.items.filter(raw => sameId(raw.dispatchIntentId, identity.dispatchIntentId))
      if (matches.length) return matches.length === 1 && ['workflowInstanceId', 'nodeVisitId', 'ownerPrincipalId']
        .every(key => sameId(matches[0][key], identity[key]))
      if (page.items.length < duePageLimit) return false
      const last = page.items.at(-1)
      cursor = { afterNextEligibleAt: last.nextEligibleAt, afterDispatchIntentId: last.dispatchIntentId }
    }
  }

  function queryTurnReconciliation(attempt) {
    const delivered = attempt.delivered
    if (delivered === undefined) return undefined
    let result
    if (typeof delivered.reconciliationHandle === 'string') {
      try { result = getTurnReconciliation(delivered.reconciliationHandle) } catch { result = undefined }
    }
    if (result !== undefined && !originalTurn(attempt, result)) return { state: 'unverified' }
    if ((result === undefined || ['evicted', 'restart_lost', 'never_existed'].includes(result?.state))
      && typeof resolveCallerCorrelation === 'function') {
      try {
        const correlated = resolveCallerCorrelation({ requestId: delivered.requestId })
        if (correlated !== undefined && !originalTurn(attempt, correlated)) return { state: 'unverified' }
        if (correlated?.state !== undefined && correlated.state !== 'never_existed') result = correlated
      } catch { /* keep the primary answer */ }
    }
    return result
  }

  function canOwnerResume(attempt, queryTurnReconciliation) {
    if (attempt.state !== 'NEEDS_REVIEW' || attempt.judgment !== 'run_ended_no_submission'
      || attempt.delivered === undefined) return false
    const fact = queryTurnReconciliation(attempt)
    return quiescent(fact, true) && outcomeCompatible(attempt, fact)
  }

  function unissued(attempt) {
    if (typeof resolveCallerCorrelation !== 'function'
      || !Number.isSafeInteger(attempt.generation) || attempt.generation < 2
      || attempt.attemptId !== attemptIdFor(attempt.nodeVisitId, attempt.generation)
      || attempt.previousAttemptId !== attemptIdFor(attempt.nodeVisitId, attempt.generation - 1)
      || !Number.isSafeInteger(attempt.preDeliveryWorkflowStateVersion)
      || attempt.preDeliveryWorkflowStateVersion < 1) return false
    const fact = resolveCallerCorrelation({ requestId: attempt.attemptId })
    return fact?.state === 'never_existed' && Object.keys(fact).length === 1
  }

  // Both callbacks execute inside the same locked ledger mutation. Keep
  // the first verified binding local to this invocation, even across
  // concurrent reconciles. Never transfer a permit to a different actor.
  async function resumePlanned(ledger, nodeVisitId, cycle) {
    let selected
    return ledger.continuePlannedOwnerResume(nodeVisitId, async attempt => {
      if (!unissued(attempt) || !await currentDispatchMatches(attempt)) return false
      const principal = await resolvePrincipalToAgent(attempt.ownerPrincipalId)
      if (principal?.ok !== true || !isTarget(principal.agentId)) return false
      selected = principal.agentId
      const { dispatchIntentId, workflowInstanceId, ownerPrincipalId } = attempt
      const policy = await ledger.attemptPolicy({ dispatchIntentId, nodeVisitId, workflowInstanceId, ownerPrincipalId })
      if (!policy || (policy.agentId !== undefined && policy.agentId !== selected)
        || (policy.managed && attempt.generation > policy.limit)) return false
      const read = await readInstanceDetail({ agentId: selected, workflowInstanceId })
      return read?.ok === true && detailMatchesActivation(read.body, attempt)
        && read.body.detail.instance.workflow_state_version === attempt.preDeliveryWorkflowStateVersion
    }, (a, { recordDeliveryStarted }) => continuePlannedOwnerResume(a, recordDeliveryStarted, cycle, selected))
  }

  async function continuePlannedOwnerResume(attempt, recordDeliveryStarted, cycle, selected) {
    let deliveryStarted = false
    try {
      const resolved = await resolvePrincipalToAgent(attempt.ownerPrincipalId)
      if (resolved?.ok !== true || resolved.agentId !== selected) {
        return { kind: 'resume_proof_unavailable' }
      }
      const read = await readInstanceDetail({ agentId: resolved.agentId, workflowInstanceId: attempt.workflowInstanceId })
      if (!read?.ok || read.body?.visibility !== 'full'
        || !detailMatchesActivation(read.body, attempt)
        || read.body.detail?.instance?.workflow_state_version !== attempt.preDeliveryWorkflowStateVersion) {
        return { kind: 'resume_proof_unavailable' }
      }
      if (!cycle.mayContinue(attempt) || !unissued(attempt)) return { kind: 'resume_proof_unavailable' }
      if (!cycle.ready(attempt, selected)) {
        return { kind: 'resolution_blocked', code: 'target_dependency_unavailable', blockedAgentId: selected }
      }
      recordDeliveryStarted()
      deliveryStarted = true
      const delivery = await deliverRun({
        requestId: attempt.attemptId,
        agentId: resolved.agentId,
        message: buildInstruction({ workflowInstanceId: attempt.workflowInstanceId, nodeVisitId: attempt.nodeVisitId, dispatchIntentId: attempt.dispatchIntentId, attemptId: attempt.attemptId }),
        messageOrigin: provenanceFor(attempt),
      })
      if (!delivery?.ok) return { kind: 'delivery_failed', reason: `delivery_rejected:${delivery?.code ?? 'unknown'}` }
      let workflowStateVersionAtDispatch
      try {
        const after = await readInstanceDetail({ agentId: resolved.agentId, workflowInstanceId: attempt.workflowInstanceId })
        if (after?.ok === true && originalDetail(after.body, attempt)) {
          const judged = judgeDispatchVersionFromDetail({ body: after.body })
          if (judged.ok) workflowStateVersionAtDispatch = judged.version
        }
      } catch { /* dispatch version remains optional for stale eligibility */ }
      return { kind: 'run_delivered', agentId: resolved.agentId, requestId: attempt.attemptId, sessionId: delivery.sessionId,
        reconciliationHandle: delivery.reconciliationHandle, messageId: delivery.messageId,
        ...(workflowStateVersionAtDispatch === undefined ? {} : { workflowStateVersionAtDispatch }) }
    } catch (error) {
      if (!deliveryStarted) return { kind: 'resume_proof_unavailable' }
      return { kind: 'delivery_failed', reason: `delivery_unverified: owner-resume continuation failed (${error?.code ?? error?.name ?? 'Error'})` }
    }
  }

  return { prepareAttemptPlan, canOwnerResume, currentDispatchMatches, queryTurnReconciliation,
    resumePlanned }
}
