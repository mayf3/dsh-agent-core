import { sameAttemptIdentity } from '../attempt-identity.js'
import { normalizeDueIntent, judgeDispatchVersionFromDetail } from '../judgment.js'
import { detailMatchesActivation } from '../owner-assistance-resume-engine.js'
import { currentLimit, mayNotify, observedReview, reviewDuty } from './review.js'

// WEC owns this pass. Neither the end observer nor a timer can call it.
// A single moving keyset page bounds discovery even for an absent intent.
// An already inspected revision is skipped until new evidence or restart.
export function createReviewConsumer({
  ledger, cycle, window, control, fetchDuePage, resolvePrincipalToAgent, readInstanceDetail,
  enabled, pageLimit, budget, log,
}) {
  const seen = new Map()
  let cursor
  // Freeze the first page's revision frontier. A missing item is considered
  // checked only after a complete scan, never on a page preceding its slot.
  let frontier = new Map()
  let busy = false

  async function select(rows) {
    const pending = new Map()
    const live = new Set()
    for (const a of rows) {
      if (!observedReview(a) || a.generation !== ledger.maxAttemptsPerVisit) continue
      live.add(a.attemptId)
      if (a.readback.revision > (seen.get(a.attemptId) ?? 0) && window.ready(a.attemptId)) {
        pending.set(a.dispatchIntentId, a)
      }
    }
    for (const id of seen.keys()) if (!live.has(id)) seen.delete(id)
    if (!pending.size) { cursor = undefined; frontier.clear(); return [] }
    if (!cursor) frontier = new Map([...pending.values()].map(a => [a.attemptId, a.readback.revision]))
    const page = await fetchDuePage({ limit: pageLimit, ...cursor })
    if (page?.ok !== true || !Array.isArray(page.items) || page.items.length > pageLimit) {
      throw new Error('review due feed unavailable')
    }
    const ids = new Set()
    const eligible = []
    for (const item of page.items) {
      const { ok, intent } = normalizeDueIntent(item)
      if (!ok || ids.has(intent.dispatchIntentId)
        || (intent.dispatchIntentId === cursor?.afterDispatchIntentId.toLowerCase()
          && item.nextEligibleAt === cursor.afterNextEligibleAt)) {
        cursor = undefined
        throw new Error('invalid review page')
      }
      ids.add(intent.dispatchIntentId)
      const a = pending.get(intent.dispatchIntentId)
      if (a && a.nodeVisitId === intent.nodeVisitId && sameAttemptIdentity(a, intent)) {
        eligible.push({ a, item })
      }
    }
    const last = eligible.length > budget ? eligible[budget - 1].item
      : page.items.length === pageLimit ? page.items.at(-1) : undefined
    cursor = last && { afterNextEligibleAt: last.nextEligibleAt, afterDispatchIntentId: last.dispatchIntentId }
    if (!last) {
      for (const [id, rev] of frontier) if (live.has(id)) seen.set(id, Math.max(seen.get(id) ?? 0, rev))
      frontier.clear()
    }
    return eligible.slice(0, budget)
  }

  async function current(a, item, version) {
    if (!cycle.mayContinue(a) || control.isPaused()) return
    const policy = await ledger.attemptPolicy(a)
    const target = await resolvePrincipalToAgent(a.ownerPrincipalId)
    if (!currentLimit(a, policy, target)) return
    const read = await readInstanceDetail({ agentId: target.agentId, workflowInstanceId: a.workflowInstanceId })
    if (read?.ok !== true || !detailMatchesActivation(read.body, a)) return
    const sample = judgeDispatchVersionFromDetail({ body: read.body })
    if (!sample.ok || sample.version !== version) return
    // Only local checks under the ledger lock. Release it before the
    // network call. Revalidate the exact observation on receipt as well.
    return ledger.inspectFresh((rows, tail) => tail?.tailIncomplete === false
      && mayNotify(a, {
        consumer: 'ordinary', policy, target, active: a.nodeVisitId === item.nodeVisitId.toLowerCase()
          && sameAttemptIdentity(a, item),
        unlocked: cycle.mayContinue(a) && !control.isPaused() && window.ready(a.attemptId),
        latest: rows.find(row => row.nodeVisitId === a.nodeVisitId),
      }))
  }

  async function check(a, item) {
    if (await current(a, item, a.workflowStateVersionAtDispatch) && !control.isPaused() && cycle.mayContinue(a)) {
      return cycle.escalateAttemptLimit({
        attempt: a, reason: 'ATTEMPTS_EXHAUSTED',
        review: version => current(a, item, version),
      })
    }
  }

  return async function service(candidates, summary) {
    const result = { examined: 0, confirmed: 0, needsFreshCase: [] }
    summary.review = result
    result.needsFreshCase = candidates.filter(a => reviewDuty(a) === 'freshCase').map(a => a.nodeVisitId)
    if (!enabled || busy || control.isPaused()) return
    busy = true
    try {
      if (!candidates.some(a => a.judgment === 'settle_check_unavailable') && !seen.size && !cursor) return
      // Rebuild from disk even if a read-only callback, a different
      // process or a previous run won the original readback CAS.
      for (const { a, item } of await select(await ledger.snapshotFresh())) {
        seen.set(a.attemptId, a.readback.revision)
        result.examined++
        try {
          if ((await check(a, item))?.committed) result.confirmed++
        } catch (error) {
          summary.quarantinedErrors.push({ phase: 'review.check', message: String(error?.message ?? error) })
          log.error?.('workflow-execution: review check failed, retained for a later observation')
        }
      }
    } catch (error) {
      summary.quarantinedErrors.push({ phase: 'review.discovery', message: String(error?.message ?? error) })
      log.error?.('workflow-execution: review discovery unavailable, retained')
    } finally {
      busy = false
    }
  }
}
