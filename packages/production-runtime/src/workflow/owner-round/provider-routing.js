// The paired Svc returns a flat DecisionRoutingView separately from detail.
// Only project it inside this read-only adapter for the scoped channel.
import { pendingTechnicalOffer, workOrderDisposition } from './technical-offer.js'
import {
  normalizeDecisionRoutingRead, evaluateOwnerFollowupCustody,
} from '../owner-assistance-followup-disposition.js'

const denied = Object.freeze({ ok: false, code: 'decision_routing_unverifiable' })

export function projectRouting(reply, detail, intakeOwner) {
  const r = reply?.result
  if (reply?.ok !== true || !r || r.assistanceCaseId !== detail.assistanceCaseId
    || r.domainId !== detail.domainId || r.workflowInstanceId !== detail.workflowInstanceId
    || r.nodeVisitId !== detail.nodeVisitId || !Number.isSafeInteger(r.decisionRevision) || r.decisionRevision < 1
    || ['custody', 'decisionRouting', 'routing'].some(key => Object.hasOwn(r, key))) return denied
  if (r.custodyState === 'PENDING_HANDOFF') {
    if (intakeOwner && detail.ownerFollowup?.ownerPrincipalId === intakeOwner) {
      const disposition = pendingTechnicalOffer(r, detail)
      const view = { ok: true, result: { ...r, disposition } }
      if (disposition && normalizeDecisionRoutingRead(view, detail).routed === true) return view
    }
    return { ok: false, code: 'custody_not_accepted', error: { code: 'custody_not_accepted' } }
  }
  if (r.custodyState !== 'ACCEPTED') return denied
  let disposition = r.disposition
  if (r.classification === 'TECHNICAL') {
    disposition = workOrderDisposition(r.classification, r.disposition, detail)
    if (disposition === r.disposition || disposition.responsiblePrincipalId !== r.custodyResponsiblePrincipalId) return denied
  }
  const custody = {
    assistanceCaseId: r.assistanceCaseId, decisionRevision: r.decisionRevision,
    custodyState: r.custodyState, holderPrincipalId: r.custodyResponsiblePrincipalId, receiptRef: r.custodyReceiptRef,
  }
  return { ok: true, result: { ...r, disposition, custody } }
}

export function scopedReads(detail, routing, authorized, intakeOwner) {
  async function latest(args, d) {
    if (!d || d.assistanceCaseId !== args.assistanceCaseId || !authorized()) return denied
    const view = projectRouting(await routing(args), d, intakeOwner)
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
