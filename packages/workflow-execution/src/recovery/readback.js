import { isInstanceTerminal, judgeDispatchVersionFromDetail, judgeSettleFromDetail } from '../judgment.js'
import { detailMatchesActivation } from '../owner-assistance-resume-engine.js'
import { lateSettlement } from './late-settlement.js'
import { stableDispatch } from './continuation.js'
import { originalDetail } from './original-evidence.js'
import { readbackCategory, readbackIdentity } from './readback-ledger.js'

// Keep only the existing in-memory throttle. Map insertion order is the
// service order. Unlike sorting by a default timestamp of zero, new work
// cannot pass an already due request. One selected id moves to the back
// even when its read is unavailable. No state grants delivery authority.
export function selectLateReads(nextLookup, attempts, now, maxDelayMs, budget) {
  const current = new Map(attempts.map(a => [a.attemptId, a]))
  for (const id of nextLookup.keys()) if (!current.has(id)) nextLookup.delete(id)
  for (const id of current.keys()) if (!nextLookup.has(id)) nextLookup.set(id, now)
  const due = []
  for (const [id, at] of nextLookup) if (at <= now) due.push(id)
  const selected = due.slice(0, budget)
  for (const id of selected) {
    nextLookup.delete(id)
    nextLookup.set(id, now + maxDelayMs)
  }
  return selected.map(id => current.get(id))
}

export function createReadbackOperations({
  ledger, readInstanceDetail, resolvePrincipalToAgent, clock, config, log, queryTurnReconciliation, recordVerdict,
}) {
  const budget = config.maxReadbackChecksPerPoll ?? 25
  const delayMs = config.readbackRetryDelayMs ?? 30_000
  const maxDelayMs = config.readbackMaxDelayMs ?? 300_000
  for (const [name, value] of Object.entries({ maxReadbackChecksPerPoll: budget,
    readbackRetryDelayMs: delayMs, readbackMaxDelayMs: maxDelayMs })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`workflow-execution: config.${name} must be a finite positive integer`)
  }
  if (maxDelayMs < delayMs) throw new TypeError('workflow-execution: readback max delay must cover initial delay')
  if (!Number.isSafeInteger(clock() + maxDelayMs)) throw new TypeError('workflow-execution: readback next-check exceeds safe timestamp')

  // SRE-002. Every acknowledged path calls this once under the same
  // admission/recovery lock, between delivery_started and run_delivered.
  // The Router receipt survives failure of the optional version read.
  async function deliveryReceipt(attempt, agentId, delivery) {
    const receipt = { agentId, requestId: attempt.attemptId, sessionId: delivery.sessionId,
      reconciliationHandle: delivery.reconciliationHandle, messageId: delivery.messageId }
    try {
      const read = await readInstanceDetail({ agentId, workflowInstanceId: attempt.workflowInstanceId })
      if (read?.ok === true && detailMatchesActivation(read.body, attempt)) {
        const sample = judgeDispatchVersionFromDetail({ body: read.body })
        if (sample.ok && Number.isSafeInteger(sample.version)) {
          return { ...receipt, workflowStateVersionAtDispatch: sample.version }
        }
      }
    } catch { /* missing sample retains baseline read responsibility */ }
    try { log.warn?.(`workflow-execution: dispatch version probe unavailable for ${attempt.nodeVisitId}`) }
    catch { /* a broken logger cannot turn Router admission into delivery_failed */ }
    return receipt
  }

  // A local Router query is not a B1/B4 settlement or another delivery.
  // Budget and rotation are local to this engine. Restart rebuilds order
  // from the WAL and does not preserve progress through this rotation.
  const nextLookup = new Map()
  function lateCandidates(attempts) {
    return selectLateReads(nextLookup, attempts, clock(), maxDelayMs, budget)
  }

  function owns(attempt) { return readbackCategory(attempt) !== undefined }

  async function schedule(attempt, category, reason) {
    if (attempt.readback?.status === 'pending') return { committed: false, cause: 'already_scheduled' }
    return ledger.recordReadback({ ...readbackIdentity(attempt), category, result: 'scheduled', reason,
      failures: 0, observedAtMs: clock(), retryDelayMs: delayMs })
  }

  async function check(attempt) {
    const category = readbackCategory(attempt)
    const finish = lateSettlement(attempt, queryTurnReconciliation, recordVerdict)
    let settle
    let result = 'unavailable', reason = 'read_unavailable', observationBaseline
    try {
      // Revalidate the original Principal mapping, never fall back to a poller
      // identity. Failure retains responsibility without business settlement.
      const resolved = await resolvePrincipalToAgent(attempt.ownerPrincipalId)
      if (!resolved.ok || resolved.agentId !== attempt.delivered.agentId || attempt.delivered.requestId !== attempt.attemptId) {
        reason = 'target_identity_unavailable'
      } else {
        const read = await readInstanceDetail({ agentId: resolved.agentId, workflowInstanceId: attempt.workflowInstanceId })
        if (!read.ok) reason = 'instance_detail_unavailable'
        else if (!originalDetail(read.body, attempt)) reason = 'instance_identity_unverified'
        else {
          const settled = judgeSettleFromDetail({ body: read.body, nodeVisitId: attempt.nodeVisitId })
          if (settled.kind === 'settled') {
            result = 'closed'
            reason = read.body.visibility === 'historical_participant' ? 'historical_participant' : 'node_visit_no_longer_current'
          } else if (settled.kind === 'still_current'
            && read.body.detail.current_visit?.assignee_principal_id === attempt.ownerPrincipalId) {
            if (isInstanceTerminal(read.body.detail.instance)) {
              result = 'closed'
              reason = 'instance_terminal'
            } else {
              const sample = judgeDispatchVersionFromDetail({ body: read.body })
              if (sample.ok) {
                if (finish && resolved.ok === true && read.ok === true
                  && detailMatchesActivation(read.body, attempt)) settle = settled
                observationBaseline = { kind: 'late_current_read', source: 'target_agent_instance_detail',
                  version: sample.version, observedAtMs: clock() }
                result = category === 'version' && stableDispatch(attempt)
                  && sample.version === attempt.workflowStateVersionAtDispatch
                  ? 'revalidated' : 'still_current'
                reason = result === 'revalidated' ? 'original_version_revalidated' : 'unfinished_visit_recheck'
              } else reason = 'current_version_unavailable'
            }
          } else reason = 'visit_or_visibility_unverified'
        }
      }
    } catch { reason = 'read_dependency_unavailable' }
    const failures = result === 'unavailable' ? Math.min((attempt.readback?.failures ?? 0) + 1, 53) : 0
    const observedAtMs = observationBaseline?.observedAtMs ?? clock()
    const stillCurrentExp = result === 'still_current' && attempt.readback?.lastResult === 'still_current'
      ? Math.min(attempt.readback?.revision ?? 0, 5) : 0
    const backoffExp = result === 'unavailable' ? Math.min(failures, 30) : stillCurrentExp
    const retryDelayMs = Math.min(maxDelayMs, delayMs * 2 ** backoffExp)
    const written = await ledger.recordReadback({ ...readbackIdentity(attempt), category, result, reason,
      failures, observedAtMs, retryDelayMs,
      ...(observationBaseline === undefined ? {} : { observationBaseline }) })
    return finish ? finish(written, settle) : written
  }

  async function reconcile() {
    const results = []
    // Startup, polls and the read-only branch of the same loop share this
    // bounded selector. A registration costs a slot. No business delivery.
    // Module 17 隔离检疫：恢复归档合并后可能存在历史事件与当前投影 CAS 不一致
    // 的候选——单条隔离入 results 并如实计数，绝不毒化整个 poll tick。
    for (const attempt of await ledger.listReadbackCandidatesFresh(budget, clock())) {
      try {
        const category = readbackCategory(attempt)
        results.push(attempt.readback?.status === 'pending'
          ? await check(attempt) : await schedule(attempt, category, `${category}_readback_required`))
      } catch (error) {
        results.push({ nodeVisitId: attempt.nodeVisitId, isolated: true, error: String(error?.message ?? error) })
      }
    }
    return results
  }
  // A fresh end notification can settle an unsampled visit. A repeated
  // notification cannot bypass the backoff of an actual failed read.
  async function observeEnd(attempt) {
    if (attempt.readback?.status === 'pending' && attempt.readback.lastResult !== 'scheduled'
      && attempt.readback.nextCheckAtMs > clock()) return
    return check(attempt)
  }

  return { deliveryReceipt, owns, schedule, reconcile, lateCandidates, observeEnd, delayMs, maxDelayMs, budget }
}
