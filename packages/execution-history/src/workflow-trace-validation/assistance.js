// CTR-WTC-003/004/010. Only use the reader's existing authorized records.
// Links are indexes into this one projection. Neither case keys, identities,
// messages, evidence payloads nor a reusable receipt escape the reader.
import { UUID_RE, attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
import { validateOwnerAssistanceResumeEvidence } from '../../../workflow-execution/src/owner-assistance-resume.js'
import { check } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

const uuid = v => typeof v === 'string' && UUID_RE.test(v)
const positive = v => Number.isSafeInteger(v) && v > 0
const request = 'ASSISTANCE_REQUESTED'
const escalation = 'ASSISTANCE_ESCALATED_TO_HUMAN'
const resolution = 'ASSISTANCE_RESOLVED'
const required = condition => { if (!condition) throw new Error('inconsistent assistance observation') }
const generation = row => Object.hasOwn(row, 'generation') ? row.generation : 1

function lifecycle(events) {
  const cases = new Map(), commands = new Set(), ids = new Set()
  for (const { data: row, index } of events) {
    if (!row.event_type.startsWith('ASSISTANCE_')) continue
    const { assistanceCaseId: id, previousStatus, newStatus } = row.event_data
    const visit = row.source_node_visit_id
    required(uuid(id) && uuid(visit) && row.target_node_visit_id === visit && uuid(row.actor_principal_id)
      && uuid(row.event_id) && !ids.has(row.event_id) && uuid(row.command_id) && !commands.has(row.command_id))
    commands.add(row.command_id)
    ids.add(row.event_id)
    if (row.event_type === request) {
      required(!cases.has(id) && previousStatus === null && newStatus === 'OWNER_PENDING')
      cases.set(id, { visit, opened: row, links: { request: index }, state: newStatus })
      continue
    }
    const c = cases.get(id)
    required(c && c.visit === visit && !c.closed && c.state === previousStatus)
    if (row.event_type === escalation) {
      required(previousStatus === 'OWNER_PENDING' && newStatus === 'HUMAN_REQUIRED')
      c.links.escalation = index
    } else {
      required(row.event_type === resolution && newStatus === 'RESOLVED')
      c.closed = row
      c.links.resolution = index
    }
    c.state = newStatus
  }
  return cases
}

// Physical page order can be reversed. The recomputed Visit/generation key
// must have exactly one plan at every position, including the first one.
function indexPlans(ledger, instanceId, version) {
  const visits = new Map(), plans = new Map(), escalations = new Map()
  for (const { data: row, index } of ledger) {
    required(row.workflowInstanceId === instanceId && uuid(row.nodeVisitId) && uuid(row.dispatchIntentId))
    if (row.kind === 'escalation_requested') {
      required(positive(row.attemptCount) && row.lastAttemptId === attemptIdFor(row.nodeVisitId, row.attemptCount)
        && !escalations.has(row.lastAttemptId))
      escalations.set(row.lastAttemptId, { row, index })
      continue
    }
    const n = generation(row)
    required(row.kind === 'attempt_planned' && uuid(row.ownerPrincipalId) && positive(n)
      && positive(row.preDeliveryWorkflowStateVersion) && row.preDeliveryWorkflowStateVersion <= version
      && attemptIdFor(row.nodeVisitId, n) === row.attemptId && !plans.has(row.attemptId))
    const visit = visits.get(row.nodeVisitId) ?? new Map()
    required(!visit.has(n))
    visit.set(n, row)
    visits.set(row.nodeVisitId, visit)
    plans.set(row.attemptId, { row, index })
  }
  for (const visit of visits.values()) {
    let prior
    for (let n = 1; n <= visit.size; n++) {
      const row = visit.get(n)
      required(row)
      if (!prior) {
        required(row.retryReason === undefined && row.previousAttemptId === undefined)
      } else {
        required(row.ownerPrincipalId === prior.ownerPrincipalId && row.dispatchIntentId === prior.dispatchIntentId
          && row.preDeliveryWorkflowStateVersion >= prior.preDeliveryWorkflowStateVersion
          && (row.retryReason === 'stale_no_progress' || row.retryReason === 'owner_assistance_resolved')
          && (row.previousAttemptId === undefined || row.previousAttemptId === prior.attemptId))
      }
      prior = row
    }
  }
  return { plans, escalations }
}

function bindPlans(cases, ledger, instanceId, version) {
  const { plans, escalations } = indexPlans(ledger, instanceId, version)
  for (const { row, index } of plans.values()) {
    if (row.retryReason !== 'owner_assistance_resolved' && !Object.hasOwn(row, 'assistanceResume')) continue
    const p = plans.get(row.previousAttemptId)
    const evidence = row.assistanceResume
    const c = cases.get(evidence?.assistanceCaseId)
    required(row.retryReason === 'owner_assistance_resolved' && c?.closed && c.links.resumePlan === undefined
      && p && p.row.nodeVisitId === c.visit && row.nodeVisitId === c.visit
      && generation(p.row) + 1 === generation(row))
    const binding = validateOwnerAssistanceResumeEvidence(evidence, {
      ...row, previousPreDeliveryWorkflowStateVersion: p.row.preDeliveryWorkflowStateVersion,
    })
    required(binding.ok && evidence.requestEventSequence === c.opened.event_sequence
      && evidence.resolutionEventSequence === c.closed.event_sequence
      && evidence.requesterPrincipalId === c.opened.actor_principal_id
      && evidence.resolverPrincipalId === c.closed.actor_principal_id)
    if (evidence.ingress === 'execution_policy') {
      const fact = escalations.get(p.row.attemptId)
      required(fact && fact.row.nodeVisitId === c.visit && fact.row.dispatchIntentId === row.dispatchIntentId
        && fact.row.attemptCount === generation(p.row) && fact.row.reason === evidence.reason
        && (fact.row.ownerPrincipalId === undefined || fact.row.ownerPrincipalId === row.ownerPrincipalId))
      c.links.executionEscalation = fact.index
      escalations.delete(p.row.attemptId)
    }
    c.links.previousPlan = p.index
    c.links.resumePlan = index
  }
  required(!escalations.size)
}

// Timeline order is presentation order, never a cause. Reconcile Svc sequence
// with the same-viewer's detail and use explicit WEC predecessor evidence only.
export function assistanceProjection(instanceId) {
  const events = [], ledger = [], details = []
  let seen = false
  function observe({ source, kind, data }, index) {
    if (source === 'svc_detail' && kind === 'svc_instance') details.push(data?.detail?.instance)
    if (source === 'svc_timeline') {
      events.push({ data, index })
      if (kind.startsWith('svc_ASSISTANCE_') || data?.event_type?.startsWith?.('ASSISTANCE_')) seen = true
    }
    if (source === 'attempts_ledger') {
      if (kind === 'attempt_escalation_requested' || data?.retryReason === 'owner_assistance_resolved'
        || data?.assistanceResume !== undefined) seen = true
      if (kind === 'attempt_attempt_planned' || kind === 'attempt_escalation_requested'
        || data?.kind === 'attempt_planned' || data?.kind === 'escalation_requested') {
        ledger.push({ data: kind === 'attempt_' + data?.kind ? data : null, index })
      }
    }
  }
  function finish(gaps) {
    if (!seen) return {}
    try {
      const [detail] = details
      required(details.length === 1 && uuid(detail.domain_id) && detail.workflow_instance_id === instanceId
        && positive(detail.workflow_state_version) && detail.workflow_state_version === events.length)
      events.sort((a, b) => a.data.event_sequence - b.data.event_sequence)
      for (const [i, { data: row }] of events.entries()) {
        required(row.workflow_instance_id === instanceId && row.event_sequence === i + 1
          && row.new_workflow_state_version === i + 1 && row.old_workflow_state_version === i
          && (i === 0) === (row.event_type === 'INSTANCE_CREATED'))
      }
      const cases = lifecycle(events)
      required(cases.size > 0)
      bindPlans(cases, ledger, instanceId, events.length)
      // These links prove neither dispatch nor delivery, including after resolution.
      return { assistance: [...cases.values()].map(c => c.links) }
    } catch {
      gaps.add('ASSISTANCE_CHAIN_INCOMPLETE')
      return {}
    }
  }
  return { observe, finish }
}

// The installed FULL profile only attests ordinary transitions. Diagnose
// intervention rows inside the verified cut before that profile's fixed
// cardinality check. No additional read, partial export or successful seal.
export function inspectInterventionCut(service, core, instanceId, domainId) {
  const events = service.select('SVC_EVENT')
  if (!events.some(e => e.native.eventType?.startsWith('ASSISTANCE_'))) return
  const projection = assistanceProjection(instanceId)
  let offset = 0
  for (const event of events) {
    const data = service.json(event, 'EVENT')
    const state = service.json(event, 'INSTANCE')
    check(event.stage === 'COMMITTED' && state.domain_id === domainId && state.workflow_instance_id === instanceId
      && data.event_id === event.native.eventId && data.event_type === event.native.eventType
      && data.target_node_visit_id === event.native.nodeVisitId
      && data.new_workflow_state_version === state.workflow_state_version
      && String(state.workflow_state_version) === event.native.workflowStateVersion
      && state.definition_version_id === event.native.definitionVersionId
      && data.command_id === event.native.commandId && String(data.event_sequence) === event.native.eventSequence,
    'ATTEMPT_MISMATCH')
    if (data.event_sequence === events.length) {
      projection.observe({ source: 'svc_detail', kind: 'svc_instance', data: { detail: { instance: state } } }, offset++)
    }
    projection.observe({ source: 'svc_timeline', kind: 'svc_' + data.event_type, data }, offset++)
  }
  for (const row of core.select('EXECUTION')) {
    const data = core.json(row, 'LEDGER')
    const expectedGeneration = data.kind === 'attempt_planned' || Object.hasOwn(data, 'generation')
      ? String(generation(data)) : undefined
    check(row.stage === 'LEDGER' && row.native.eventType === data.kind && row.native.nodeVisitId === data.nodeVisitId
      && row.native.attemptId === data.attemptId && row.native.dispatchIntentId === data.dispatchIntentId
      && row.native.generation === expectedGeneration && row.native.ownerPrincipalId === data.ownerPrincipalId
      && data.workflowInstanceId === instanceId && row.native.requestId === data.requestId,
    'ATTEMPT_MISMATCH')
    projection.observe({ source: 'attempts_ledger', kind: 'attempt_' + data.kind, data }, offset++)
  }
  const result = projection.finish(new Set())
  check(result.assistance?.length, 'ATTEMPT_MISMATCH')
  return { ...result, complete: false, gap: 'UNFENCED_ROUTE' }
}
