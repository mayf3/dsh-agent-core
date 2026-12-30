/**
 * The cycle has three owners. Only the existing WAE ledger may plan a run.
 * The optional observer may withhold admission or continuation. It has no
 * capability to turn a rejected canonical check into a permit. The issuer
 * owns the single escalation route and is never replaced after a lost reply.
 */
export function createExecutionCycle({ observe, custody, escalate, prepare, checkModel }) {
  function requireFunctions(port, names) {
    if (port === undefined) return
    for (const name of names) {
      if (typeof port?.[name] !== 'function') {
        throw new TypeError('workflow-execution: incomplete recovery port ' + name)
      }
    }
  }
  requireFunctions(observe, ['reconcile', 'canPlan', 'mayContinue', 'inspect'])
  requireFunctions(custody, ['reconcile', 'begin'])
  if (checkModel !== undefined && typeof checkModel !== 'function') {
    throw new TypeError('workflow-execution: invalid model check')
  }

  // A synchronous negative check, never a plan or a result. Do not
  // acquire a second ledger lock, contact the provider or switch routes.
  function model(intent, agentId) {
    if (checkModel === undefined) return { ready: true }
    try {
      const result = checkModel({ intent: structuredClone(intent), agentId })
      if (result?.ready === true || result?.ready === false) return result
    } catch { /* no permission follows from an unreadable dependency */ }
    return { ready: false, reason: 'model_dependency_unverified' }
  }

  const ready = (intent, agentId) => model(intent, agentId).ready === true
  // Existing debt belongs to the original execution. A later model hold
  // must not suppress reconciliation or the attempt-limit escalation.
  // Each path that can actually dispatch still checks the selected target.
  function mayContinue(attempt) {
    return observe === undefined || observe.mayContinue(structuredClone(attempt)) === true
  }

  // One observation pass per startup or tick. It runs outside the ledger
  // lock. If the source of a required fence is unavailable, this pass may
  // not authorise another delivery. No fallback escalation is attempted.
  async function reconcile() {
    if (observe !== undefined) await observe.reconcile()
    if (custody !== undefined) await custody.reconcile()
  }

  // validate runs inside the same reacquired lock immediately before the
  // attempt WAL append. The observer only receives copies of the evidence.
  const collection = observe === undefined && checkModel === undefined ? prepare : {
    capture: prepare.capture,
    beforeAppend: prepare.beforeAppend,
    collect: prepare.collect,
    async validate(context, plan, reads) {
      if (await prepare.validate(context, plan, reads) !== true) return false
      if (observe && await observe.canPlan(structuredClone({ context, plan })) !== true) return false
      return ready(context.intent, plan.agentId)
    },
  }

  return Object.freeze({
    reconcile, collection, ready, mayContinue,
    // Keep keyset and fairness accounting. A known local hold suppresses
    // per-item dependency work, never a scan of the next due row.
    readiness: (check, inspect) => observe === undefined && checkModel === undefined ? check : async request => {
      if (observe && observe.inspect(structuredClone(request.intent)) !== true) {
        return { ready: false, reason: 'retained_operation' }
      }
      const result = check === undefined ? { ready: true } : await check(request)
      if (result?.ready !== true || checkModel === undefined) return result
      let agentId = result.agentId
      if (agentId === undefined) {
        const current = await request.resolvePrincipalToAgent(request.intent.ownerPrincipalId)
        if (current?.ok !== true) return { ready: false, reason: 'principal_resolution_unavailable' }
        agentId = current.agentId
      }
      const resultModel = model(request.intent, agentId)
      if (resultModel.ready) return resultModel
      // An unavailable model cannot authorize a new plan. Only the original
      // locked classifier may confirm a prior capped attempt for handoff.
      const debtOnly = inspect?.(request.intent)
      return debtOnly === undefined ? resultModel : { ready: true, debtOnly }
    },
    escalateAttemptLimit: custody === undefined ? escalate : request => custody.begin(request),
  })
}
