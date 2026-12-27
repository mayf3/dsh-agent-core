/**
 * The cycle has three owners. Only the existing WAE ledger may plan a run.
 * The optional observer may withhold admission or continuation. It has no
 * capability to turn a rejected canonical check into a permit. The issuer
 * owns the single escalation route and is never replaced after a lost reply.
 */
export function createExecutionCycle({ observe, custody, escalate, prepare }) {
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

  // One observation pass per startup or tick. It runs outside the ledger
  // lock. If the source of a required fence is unavailable, this pass may
  // not authorise another delivery. No fallback escalation is attempted.
  async function reconcile() {
    if (observe !== undefined) await observe.reconcile()
    if (custody !== undefined) await custody.reconcile()
  }

  // validate runs inside the same reacquired lock immediately before the
  // attempt WAL append. The observer only receives copies of the evidence.
  const collection = observe === undefined ? prepare : {
    capture: prepare.capture,
    collect: prepare.collect,
    async validate(context, plan, reads) {
      if (await prepare.validate(context, plan, reads) !== true) return false
      return await observe.canPlan(structuredClone({ context, plan })) === true
    },
  }

  return Object.freeze({
    reconcile, collection,
    // Keep keyset and fairness accounting. A known local hold suppresses
    // per-item dependency work, never a scan of the next due row.
    readiness: check => observe === undefined ? check : async request => {
      if (observe.inspect(structuredClone(request.intent)) !== true) {
        return { ready: false, reason: 'retained_operation' }
      }
      return check === undefined ? { ready: true } : check(request)
    },
    mayContinue: attempt => observe === undefined || observe.mayContinue(structuredClone(attempt)) === true,
    escalateAttemptLimit: custody === undefined ? escalate : request => custody.begin(request),
  })
}
