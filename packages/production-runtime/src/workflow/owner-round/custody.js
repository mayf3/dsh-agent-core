// CTR-OF-001/002/006/007. One current technical offer, one original UUID.
// No classification, business action, or resolution authority is implied.
import { isDeepStrictEqual } from 'node:util'
import { acceptOwnerCustodyIntent } from '../../../../broker/src/transport/http.js'
import { originalPending } from '../../../../workflow-execution/src/recovery/case-confirmation.js'
import { attemptIdFor } from '../../../../workflow-execution/src/attempt-identity.js'
import { isCanonicalUuid, validateOwnerFollowupDetail } from '../owner-assistance-followup-contract.js'
import { projectRouting, sameCustody } from './provider-routing.js'

export function intakeReader({ read, routing, ownerPrincipalId, valid }) {
  return async function inspect(packet, basis) {
    if (!valid() || packet.reason === 'DEADLINE' || packet.ownerPrincipalId !== ownerPrincipalId
      || basis.decisionCohort !== 'MANAGED' || !Number.isSafeInteger(basis.decisionRevision)) return
    const reply = await read(packet.assistanceCaseId)
    const d = reply?.result
    if (!valid() || !validateOwnerFollowupDetail(reply, packet).ok || d.decisionCohort !== 'MANAGED'
      || d.requestCommandId !== basis.requestCommandId || d.workflowStateVersion !== basis.workflowStateVersion) return
    const support = d.request?.supportingPayload
    if (!Number.isSafeInteger(support?.attemptCount) || support.attemptCount < 1
      || !isCanonicalUuid(support.dispatchIntentId) || support.dispatchIntentId === d.requestCommandId
      || support.lastAttemptId !== attemptIdFor(packet.nodeVisitId, support.attemptCount)
      || !originalPending(d, { ...support, workflowInstanceId: packet.workflowInstanceId, nodeVisitId: packet.nodeVisitId },
        { ...packet, workflowStateVersion: basis.workflowStateVersion })) return
    const route = await routing(packet.assistanceCaseId)
    if (!valid() || !projectRouting(route, d, ownerPrincipalId).ok
      || route.result.decisionRevision !== basis.decisionRevision || route.result.classification !== 'TECHNICAL') return
    return { detail: d, route }
  }
}

const refused = new Map([
  ['custody_actor_mismatch', 403], ['custody_evidence_incomplete', 422],
  ['invalid_custody_state', 422], ['invalid_custody_receipt', 422],
])

// A conflict may be an earlier commit. Never infer commitment from a latest
// GET, or retry an ambiguous call by minting another UUID in a later round.
export function custodyWriter({ gateway, agentId, readIntake, authorized }) {
  return async function prepare(packet, basis, active) {
    const permitted = () => active() && authorized()
    if (!permitted()) return
    const before = await readIntake(packet, basis)
    if (!permitted() || before?.route.result.custodyState !== 'PENDING_HANDOFF') return
    const offered = structuredClone(before.route.result)
    const until = Date.parse(before.detail.ownerFollowup.deadlineAt)
    const maySend = () => permitted() && Date.now() < until
    if (!maySend()) return
    return async (args, intent) => {
      const { assistanceCaseId, ownerPrincipalId } = packet
      const decisionRevision = basis.decisionRevision
      const requestId = intent.idempotencyKey
      if (!maySend() || !isCanonicalUuid(requestId)
        || !isDeepStrictEqual(args, { assistanceCaseId, decisionRevision, requestId, custodyState: 'ACCEPTED' })) return
      const { reply, status, sent } = await acceptOwnerCustodyIntent(gateway, agentId, args, intent, maySend)
      if (sent === false) return { ok: false, error: { code: 'custody_not_sent' } }
      if (reply?.ok === false && status !== undefined && refused.get(reply.error?.code) === status
        && reply.error.status === status) return reply
      const receiptRef = 'custody:' + requestId
      const expected = { assistanceCaseId, decisionRevision, custodyState: 'ACCEPTED', responsiblePrincipalId: ownerPrincipalId, receiptRef }
      if (!maySend() || !Number.isInteger(status) || status < 200 || status >= 300
        || !isDeepStrictEqual(reply, { ok: true, result: expected })) return
      const after = await readIntake(packet, basis)
      if (!maySend() || !after || !sameCustody(after.route, after.detail, basis)) return
      const current = { ...offered, custodyState: 'ACCEPTED', custodyResponsiblePrincipalId: ownerPrincipalId, custodyReceiptRef: receiptRef }
      if (isDeepStrictEqual(after.route.result, current)) return reply
    }
  }
}
