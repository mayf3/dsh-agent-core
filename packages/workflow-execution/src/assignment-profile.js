// Keep the installation coordinate on the original attempt WAL. It is never
// a permit. A missing installer must not turn a prior selection into a default.
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export function recordedProfile(current, event) {
  const stamp = event.assignmentProfile
  if ((stamp !== undefined && !digest(stamp)) ||
      (current !== undefined && current.assignmentProfile !== stamp)) {
    throw new Error('workflow-execution: inconsistent assignment profile')
  }
  return stamp === undefined ? {} : { assignmentProfile: stamp }
}

export function withAssignmentProfile(prepare, installed, canStart) {
  // Neither the service's detail nor a task provides an installer.
  return {
    capture: prepare.capture,
    // Synchronous last check under ledger ownership, with no yield before append.
    beforeAppend(plan) {
      return plan.assignmentProfile === undefined || canStart?.(plan.agentId) === true
    },
    async collect(context, reads) {
      const plan = await prepare.collect(context, reads)
      if (plan === undefined) return
      const { existing, intent, generation } = context
      if (installed === undefined) return existing?.assignmentProfile === undefined ? plan : undefined
      const stamp = await installed.select({
        intent: structuredClone(intent), generation, agentId: plan.agentId,
        stateVersion: plan.preDeliveryWorkflowStateVersion,
        prior: existing?.assignmentProfile,
      })
      // Only positive exclusion selects an ordinary route.
      if (stamp === null) return existing?.assignmentProfile === undefined ? plan : undefined
      if (!digest(stamp) || (existing && existing.assignmentProfile !== stamp)) return
      return { ...plan, assignmentProfile: stamp }
    },
    async validate(context, plan, reads) {
      if (await prepare.validate(context, plan, reads) !== true) return false
      if (plan.assignmentProfile === undefined) return context.existing?.assignmentProfile === undefined
      return installed?.current({
        intent: structuredClone(context.intent), generation: context.generation,
        agentId: plan.agentId, stateVersion: plan.preDeliveryWorkflowStateVersion,
        stamp: plan.assignmentProfile,
      }) === true
    },
  }
}

// Do not add a task-controlled field to the wire request. This second
// argument comes only from the re-read attempt with its original identity.
export function deliverPlanned(send, request, attempt) {
  if (attempt.assignmentProfile === undefined) return send(request)
  const { assignmentProfile: stamp, workflowInstanceId, nodeVisitId, dispatchIntentId,
    ownerPrincipalId, generation = 1, preDeliveryWorkflowStateVersion: stateVersion } = attempt
  return send(request, {
    stamp, generation, stateVersion, agentId: request.agentId,
    intent: { workflowInstanceId, nodeVisitId, dispatchIntentId, ownerPrincipalId },
  })
}
