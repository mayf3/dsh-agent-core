// CTR-OF-005/006/007. A separate, read-only mandate to check one historical
// handoff. It never changes the validity window of an ordinary installation.
import { checkOwnerVisibility, isCanonicalUuid, requiresSpecialPath, validateOwnerFollowupDetail } from '../owner-assistance-followup-contract.js'

const keys = ['workflowInstanceId', 'nodeVisitId', 'assistanceCaseId', 'requestCommandId']
const positive = n => Number.isSafeInteger(n) && n > 0
const denied = Object.freeze({ ok: false, code: 'deadline_unverified' })

export function deadlinePin(scope, versioned) {
  if (!Object.hasOwn(scope, 'deadlineCase')) return
  const d = scope.deadlineCase
  if (!d || !versioned || Object.hasOwn(scope, 'acceptTechnicalCustody')
    || !keys.every(k => isCanonicalUuid(d[k]))
    || !positive(d.workflowStateVersion) || !positive(d.decisionRevision)
    || ![1, 2, 3].includes(d.round) || Object.keys(d).length !== keys.length + 3) {
    throw new TypeError('invalid read-only deadline scope')
  }
  return Object.freeze({ ...d })
}

export function deadlineReads({ pin, read, valid, ownerPrincipalId, domainId, routing, inbox }) {
  const expected = { ...pin, ownerPrincipalId, reason: 'DEADLINE', expectedWorkflowStateVersion: pin.workflowStateVersion }
  const matches = row => row?.workflowInstanceId === pin.workflowInstanceId && row.nodeVisitId === pin.nodeVisitId
    && row.assistanceCaseId === pin.assistanceCaseId
  const authorized = id => id === pin.assistanceCaseId && valid()
  async function detail({ assistanceCaseId }) {
    if (!authorized(assistanceCaseId)) return denied
    const reply = await read(assistanceCaseId)
    const d = reply?.result
    if (!authorized(assistanceCaseId) || !matches(d) || d.domainId !== domainId || d.decisionCohort !== 'MANAGED'
      || d.requestCommandId !== pin.requestCommandId || d.workflowStateVersion !== pin.workflowStateVersion
      || !validateOwnerFollowupDetail(reply, expected).ok || requiresSpecialPath(d).required
      || !(Date.parse(d.ownerFollowup.deadlineAt) <= Date.now())) return denied
    return reply
  }
  return Object.freeze({
    async ready(packet) {
      if (!matches(packet) || packet.ownerPrincipalId !== ownerPrincipalId
        || packet.reason !== 'DEADLINE' || packet.round !== pin.round) return false
      return (await detail(packet)).ok === true
    },
    readDetail: detail,
    async readOwnerInbox({ assistanceCaseId }) {
      if (!authorized(assistanceCaseId)) return denied
      const route = await routing(assistanceCaseId)
      const r = route?.result
      if (!authorized(assistanceCaseId) || route?.ok !== true || !matches(r) || r.domainId !== domainId
        || r.decisionRevision !== pin.decisionRevision || r.classification !== 'TECHNICAL'
        || r.custodyState !== 'PENDING_HANDOFF') return denied
      // This Broker operation is paged by Owner, not Case. Fail closed on a
      // missing or ambiguous row. Never return a neighbouring Case or text.
      const page = await inbox()
      if (!authorized(assistanceCaseId) || page?.ok !== true || !Array.isArray(page.result?.items)) return denied
      const rows = page.result.items.filter(x => x?.assistanceCaseId === assistanceCaseId)
      if (rows.length !== 1 || !matches(rows[0]) || rows[0].domainId !== domainId
        || !checkOwnerVisibility(rows[0]).ok || requiresSpecialPath(rows[0]).required) return denied
      const { workflowInstanceId, nodeVisitId, currentNodeVisitId, status, workflowStateVersion,
        ownerFollowup, ownerFollowupGap } = rows[0]
      return { ok: true, result: { items: [{ assistanceCaseId, domainId, workflowInstanceId, nodeVisitId,
        currentNodeVisitId, status, workflowStateVersion, ownerFollowup, ownerFollowupGap }] } }
    },
  })
}
