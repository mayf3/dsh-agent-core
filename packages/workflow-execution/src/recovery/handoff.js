import { replaysOrigin } from './restart/origin.js'
import { pinnedPolicy } from './admission-evidence.js'
import { sameAttemptIdentity } from '../attempt-identity.js'
import { judgeDispatchVersionFromDetail } from '../judgment.js'
import { detailMatchesActivation } from '../owner-assistance-resume-engine.js'
import { currentLimit, handoffSource, mayNotify, sameHandoff } from './review.js'

// An old service receipt may still be valid as history after a case
// has closed. Inspect the original assignee's current version at every
// boundary, including after the Router replies. No remote I/O under lock.
export function createHandoffFence({
  ledger, resolvePrincipalToAgent, readInstanceDetail, control, window, mayContinue,
}) {
  const unlocked = a => mayContinue(a) && !control.isPaused() && window.ready(a.attemptId)
  return async function current(a, version, item, transfer) {
    const origin = transfer?.origin ?? a
    if (!unlocked(a) || !handoffSource(origin)) return false
    const policy = await pinnedPolicy(ledger, a, a.delivered.agentId)
    if (!policy) return false
    const target = await resolvePrincipalToAgent(a.ownerPrincipalId)
    if (!currentLimit(origin, policy, target)) return false
    const read = await readInstanceDetail({ agentId: target.agentId, workflowInstanceId: a.workflowInstanceId })
    if (read?.ok !== true || !detailMatchesActivation(read.body, a)) return false
    const sample = judgeDispatchVersionFromDetail({ body: read.body })
    if (transfer?.receipt && sample.ok && sample.version > transfer.receipt.workflowStateVersion) transfer.expired = true
    if (!sample.ok || sample.version !== version) return false
    return ledger.inspectFresh((rows, tail) => {
      if (tail?.tailIncomplete !== false) return false
      const latest = rows.find(row => row.nodeVisitId === a.nodeVisitId)
      if (transfer?.cold && !replaysOrigin(latest, origin)) return false
      if (transfer || handoffSource(a) !== 'readDebt') return unlocked(a) && sameHandoff(latest, a, transfer?.origin)
      return mayNotify(a, {
        consumer: 'ordinary', policy, target, active: !!item
          && a.nodeVisitId === item.nodeVisitId.toLowerCase() && sameAttemptIdentity(a, item),
        unlocked: unlocked(a), latest,
      })
    })
  }
}
