// The paired Svc returns a flat DecisionRoutingView separately from detail.
// Only project it inside this read-only adapter for the scoped channel.
import {
  normalizeDecisionRoutingRead, evaluateOwnerFollowupCustody,
} from '../owner-assistance-followup-disposition.js'

const denied = Object.freeze({ ok: false, code: 'decision_routing_unverifiable' })

export function projectRouting(reply, detail) {
  const r = reply?.result
  if (reply?.ok !== true || !r || r.assistanceCaseId !== detail.assistanceCaseId
    || r.domainId !== detail.domainId || r.workflowInstanceId !== detail.workflowInstanceId
    || r.nodeVisitId !== detail.nodeVisitId || !Number.isSafeInteger(r.decisionRevision) || r.decisionRevision < 1
    || ['custody', 'decisionRouting', 'routing'].some(key => Object.hasOwn(r, key))) return denied
  if (r.custodyState === 'PENDING_HANDOFF') {
    return { ok: false, code: 'custody_not_accepted', error: { code: 'custody_not_accepted' } }
  }
  if (r.custodyState !== 'ACCEPTED') return denied
  let disposition = r.disposition
  if (r.classification === 'TECHNICAL') {
    // ADH requires this reference to name the *assistance command*.
    // Consume it only here. It can never attest an execution or its effect.
    if (!disposition || !['TECHNICAL', 'REPAIR'].includes(disposition.kind)
      || disposition.assistanceCaseId !== detail.assistanceCaseId || disposition.requestCommandId !== detail.requestCommandId
      || disposition.originalOperationRef !== detail.requestCommandId
      || disposition.sourceAuthorityRef !== 'case:' + detail.assistanceCaseId
      || disposition.responsiblePrincipalId !== r.custodyResponsiblePrincipalId) return denied
    disposition = { ...disposition }
    delete disposition.originalOperationRef
  }
  const custody = {
    assistanceCaseId: r.assistanceCaseId, decisionRevision: r.decisionRevision,
    custodyState: r.custodyState, holderPrincipalId: r.custodyResponsiblePrincipalId, receiptRef: r.custodyReceiptRef,
  }
  return { ok: true, result: { ...r, disposition, custody } }
}

export function scopedReads(detail, routing, authorized) {
  async function latest(args, d) {
    if (!d || d.assistanceCaseId !== args.assistanceCaseId || !authorized()) return denied
    const view = projectRouting(await routing(args), d)
    return authorized() ? view : denied
  }
  return {
    async readDetail(args) {
      const reply = await detail(args)
      const d = reply?.result
      if (reply?.ok !== true || d?.decisionCohort !== 'MANAGED') return reply
      const view = await latest(args, d)
      if (!view.ok) return view
      if (Object.hasOwn(d, 'decisionRevision')) return denied
      return { ok: true, result: { ...d, decisionRevision: view.result.decisionRevision } }
    },
    async readDecisionRouting(args) {
      const reply = await detail(args)
      return reply?.ok === true ? latest(args, reply.result) : denied
    },
  }
}

export function sameCustody(reply, detail, coordinates) {
  const view = projectRouting(reply, detail)
  if (!view.ok || coordinates.decisionRevisionAbsent || view.result.decisionRevision !== coordinates.decisionRevision) return false
  const value = normalizeDecisionRoutingRead(view, detail)
  return value.ok && value.routing?.classification === 'TECHNICAL'
    && evaluateOwnerFollowupCustody({ detail, routing: value.routing }).ok
}
