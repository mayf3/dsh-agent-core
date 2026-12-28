import { replaysOrigin } from './restart/origin.js'
import { pinnedPolicy } from './admission-evidence.js'
import { sameAttemptIdentity } from '../attempt-identity.js'
import { judgeDispatchVersionFromDetail } from '../judgment.js'
import { detailMatchesActivation } from '../owner-assistance-resume-engine.js'
import { currentLimit, handoffSource, mayNotify, sameHandoff } from './review.js'

// One confirmation interval per pass. Each sample is independently
// authorized. A subsequent policy with the same cap can still disagree.
// Only the local, synchronous check may run inside the append lock.
export function createHandoffFence({
  ledger, resolvePrincipalToAgent, readInstanceDetail, control, window, mayContinue,
}) {
  return function begin(a, item, transfer) {
    const origin = transfer?.origin ?? a
    const open = control.captureOpen?.() ?? (() => !control.isPaused())
    const ready = () => mayContinue(a) && open() && window.ready(a.attemptId)
    let first
    async function verify(version) {
      if (!ready() || !handoffSource(origin)) return false
      const policy = await pinnedPolicy(ledger, a, a.delivered.agentId)
      if (!policy || !ready()) return false
      first ??= { ...policy }
      if (policy.managed !== first.managed || policy.limit !== first.limit || policy.agentId !== first.agentId) return false
      const target = await resolvePrincipalToAgent(a.ownerPrincipalId)
      if (!ready() || !currentLimit(origin, policy, target)) return false
      const read = await readInstanceDetail({ agentId: target.agentId, workflowInstanceId: a.workflowInstanceId })
      if (read?.ok !== true || !detailMatchesActivation(read.body, a)) return false
      const sample = judgeDispatchVersionFromDetail({ body: read.body })
      if (!sample.ok) return false
      if (sample.version > a.workflowStateVersionAtDispatch) window.holdOpening(a.attemptId)
      if (transfer?.receipt && sample.version > transfer.receipt.workflowStateVersion) transfer.expired = true
      if (!ready() || sample.version !== version) return false
      return ledger.inspectFresh((rows, tail) => {
        if (tail?.tailIncomplete !== false) return false
        const latest = rows.find(row => row.nodeVisitId === a.nodeVisitId)
        if (transfer?.cold && !replaysOrigin(latest, origin)) return false
        if (transfer || handoffSource(a) !== 'readDebt') return ready() && sameHandoff(latest, a, transfer?.origin)
        return mayNotify(a, {
          consumer: 'ordinary', policy, target, active: !!item
            && a.nodeVisitId === item.nodeVisitId.toLowerCase() && sameAttemptIdentity(a, item),
          unlocked: ready(), latest,
        })
      })
    }
    return { ready, verify }
  }
}
