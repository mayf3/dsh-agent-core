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
  return async function current(a, version, item) {
    if (!unlocked(a) || !handoffSource(a)) return false
    const policy = await pinnedPolicy(ledger, a, a.delivered.agentId)
    if (!policy) return false
    const target = await resolvePrincipalToAgent(a.ownerPrincipalId)
    if (!currentLimit(a, policy, target)) return false
    const read = await readInstanceDetail({ agentId: target.agentId, workflowInstanceId: a.workflowInstanceId })
    if (read?.ok !== true || !detailMatchesActivation(read.body, a)) return false
    const sample = judgeDispatchVersionFromDetail({ body: read.body })
    if (!sample.ok || sample.version !== version) return false
    return ledger.inspectFresh((rows, tail) => {
      if (tail?.tailIncomplete !== false) return false
      const latest = rows.find(row => row.nodeVisitId === a.nodeVisitId)
      if (handoffSource(a) !== 'readDebt') return unlocked(a) && sameHandoff(latest, a)
      return mayNotify(a, {
        consumer: 'ordinary', policy, target, active: !!item
          && a.nodeVisitId === item.nodeVisitId.toLowerCase() && sameAttemptIdentity(a, item),
        unlocked: unlocked(a), latest,
      })
    })
  }
}
