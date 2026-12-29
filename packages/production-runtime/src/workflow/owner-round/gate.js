/** Current, authenticated routing and disposition checks for each write. */
import { evaluateOwnerFollowupAction, parseOwnerFollowupCohort } from '../owner-assistance-followup-disposition.js'
import { workOrderDisposition } from './technical-offer.js'
import { plainObject } from './suggestion.js'
import { verifySubmission } from './decision.js'

export function roundGate({ enforceDisposition, packet, bounded, io, events, retestGate, clock }) {
  function dispositionEnforcedFor(detail) {
    if (enforceDisposition === true) return true
    if (!plainObject(detail)) return false
    if (parseOwnerFollowupCohort(detail).ok) return true
    return Object.hasOwn(detail, 'ownerFollowupGap')
      && detail.ownerFollowupGap !== undefined && detail.ownerFollowupGap !== null
  }

  async function freshRouting() {
    const operation = 'decision_routing'
    if (typeof io.readDecisionRouting !== 'function') return { ok: false, code: 'decision_routing_unavailable' }
    const call = await bounded(() => io.readDecisionRouting({ assistanceCaseId: packet.assistanceCaseId }))
    const value = call.ok ? call.value : { ok: false, code: call.code }
    events.push({
      phase: 'pre_write', kind: 'read', operation, outcome: value?.ok === true ? 'received' : 'failed',
      ...(call.ok ? {} : { code: call.code }),
    })
    return value
  }

  async function evaluateDispositionGateForWrite(sug, detail) {
    if (sug.operation === 'reconcile') return { ok: true }
    if (!dispositionEnforcedFor(detail)) return null
    const parsedCohort = parseOwnerFollowupCohort(detail)
    let routingRead
    if (parsedCohort.ok && parsedCohort.cohort === 'MANAGED'
      && ['custody', 'resolve', 'escalate_to_human'].includes(sug.operation)) {
      routingRead = await freshRouting()
    }
    // The disposition checker consumes only the validated local reference.
    // Preserve the canonical Svc payload for the actual Broker write.
    let payload = sug.payload
    if (sug.operation === 'classify' && plainObject(payload)) {
      const disposition = workOrderDisposition(payload.classification, payload.disposition, detail)
      if (disposition !== payload.disposition) payload = { ...payload, disposition }
    }
    const evaluated = await bounded(() => evaluateOwnerFollowupAction({
      action: sug.operation,
      detail,
      routingRead,
      payload,
      escalation: plainObject(sug.payload) ? sug.payload.escalation : undefined,
      retestGate,
      nowMs: clock(),
    }))
    if (!evaluated.ok) return { ok: false, code: evaluated.code, extra: {} }
    const outcome = evaluated.value
    if (!plainObject(outcome)) return { ok: false, code: 'disposition_unverifiable', extra: {} }
    if (outcome.ok !== true) {
      const extra = {}
      if (outcome.handoff !== undefined) extra.handoff = outcome.handoff
      if (outcome.unclosed === true) extra.unclosed = true
      if (outcome.attributionGovernanceItem !== undefined) {
        extra.attributionGovernanceItem = outcome.attributionGovernanceItem
      }
      if (outcome.originalPath === true) extra.originalPath = true
      if (outcome.notFound === true) extra.notFound = true
      if (outcome.blockers !== undefined) extra.blockers = outcome.blockers
      if (outcome.knownPriorOperationRef !== undefined) {
        extra.knownPriorOperationRef = outcome.knownPriorOperationRef
      }
      return {
        ok: false,
        code: typeof outcome.code === 'string' && outcome.code !== '' ? outcome.code : 'disposition_rejected',
        extra,
      }
    }
    if (sug.operation === 'escalate_to_human') {
      return verifySubmission(sug.payload.escalation, detail, routingRead, clock())
    }
    return { ok: true, result: outcome }
  }

  return evaluateDispositionGateForWrite
}
