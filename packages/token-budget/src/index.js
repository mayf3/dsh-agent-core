/** Hard admission and session-bound runtime contracts for Agent Core. */
import { randomUUID } from 'node:crypto'

export const LIMITS = Object.freeze({
  turn: 500_000,
  context: 60_000,
  run: 2_000_000,
  runSteps: 20,
  dailyCore: 20_000_000,
  dailyRegular: 5_000_000,
  dailyGlobal: 80_000_000,
  dailyCron: 50_000_000,
  coreReserve: 30_000_000,
  compactAt: 50_000,
  hardRotateAt: 60_000,
})

export class BudgetExceededError extends Error {
  constructor(scope, requested, limit, details = {}) {
    super(`budget_exceeded: ${scope} requested=${requested} limit=${limit}`)
    this.name = 'BudgetExceededError'
    this.code = 'budget_exceeded'
    this.scope = scope
    this.requested = requested
    this.limit = limit
    this.details = details
    this.retryable = false
  }
}

const dayKey = (date) => new Date(date).toISOString().slice(0, 10)

/**
 * In-memory admission ledger. Callers must provide measured/estimated token
 * counts before work starts; no partial reservation or retry is performed.
 */
export class TokenBudgetGate {
  constructor({ limits = LIMITS, now = () => Date.now() } = {}) {
    this.limits = { ...LIMITS, ...limits }
    this.now = now
    this.ledger = new Map()
  }

  _usage(key) { return this.ledger.get(key) ?? 0 }
  _add(key, amount) { this.ledger.set(key, this._usage(key) + amount) }
  _assert(scope, requested, limit, details) {
    if (!Number.isFinite(requested) || requested < 0) throw new TypeError(`${scope} tokens must be non-negative`)
    if (requested > limit) throw new BudgetExceededError(scope, requested, limit, details)
  }

  admit({ agentId, agentClass = 'regular', isCron = false, turnTokens = 0,
    contextTokens = 0, runTokens = 0, runSteps = 0, tokens = runTokens } = {}) {
    if (!agentId) throw new TypeError('agentId is required')
    const date = dayKey(this.now())
    const dailyAgentLimit = agentClass === 'core' ? this.limits.dailyCore : this.limits.dailyRegular
    this._assert('turn', turnTokens, this.limits.turn, { agentId })
    this._assert('context', contextTokens, this.limits.context, { agentId })
    this._assert('run', runTokens, this.limits.run, { agentId })
    if (!Number.isInteger(runSteps) || runSteps < 0 || runSteps > this.limits.runSteps) {
      throw new BudgetExceededError('run_steps', runSteps, this.limits.runSteps, { agentId })
    }
    const globalKey = `global:${date}`
    const cronKey = `cron:${date}`
    const agentKey = `agent:${agentId}:${date}`
    const checks = [
      ['agent_daily', agentKey, dailyAgentLimit, tokens],
      ['global_daily', globalKey, this.limits.dailyGlobal, tokens],
      ...(isCron ? [['cron_daily', cronKey, this.limits.dailyCron, tokens]] : []),
    ]
    for (const [scope, key, limit, amount] of checks) {
      if (this._usage(key) + amount > limit) throw new BudgetExceededError(scope, this._usage(key) + amount, limit, { agentId })
    }
    for (const [, key, , amount] of checks) this._add(key, amount)
    return { admitted: true, code: 'admitted', date, agentId, tokens }
  }

  usage({ agentId, date = this.now() } = {}) {
    const day = dayKey(date)
    return {
      agent: this._usage(`agent:${agentId}:${day}`),
      global: this._usage(`global:${day}`),
      cron: this._usage(`cron:${day}`),
    }
  }
}

/** Session lifecycle with main-session compression and workflow isolation. */
export class SessionBoundRuntime {
  constructor({ limits = LIMITS, idFactory = randomUUID } = {}) {
    this.limits = limits
    this.idFactory = idFactory
    this.sessions = new Map()
    this.events = []
  }

  open({ agentId, kind = 'main', sessionId } = {}) {
    if (!agentId) throw new TypeError('agentId is required')
    const id = sessionId ?? (kind === 'main' ? 'main' : this.idFactory())
    const key = `${agentId}:${id}`
    const session = { agentId, sessionId: id, kind, tokens: 0, compressed: false, rotated: false, createdAt: Date.now() }
    this.sessions.set(key, session)
    return session
  }

  account(session, tokens) {
    if (!session || !Number.isFinite(tokens) || tokens < 0) throw new TypeError('valid session and token count required')
    session.tokens += tokens
    if (session.kind === 'main' && session.tokens >= this.limits.hardRotateAt) {
      session.rotated = true
      this.events.push({ type: 'session.rotate', agentId: session.agentId, sessionId: session.sessionId, reason: 'hard_limit', tokens: session.tokens })
    } else if (session.kind === 'main' && session.tokens >= this.limits.compactAt && !session.compressed) {
      session.compressed = true
      this.events.push({ type: 'session.compact', agentId: session.agentId, sessionId: session.sessionId, tokens: session.tokens })
    }
    return { compact: session.compressed, rotate: session.rotated }
  }

  workflowSession(agentId) { return this.open({ agentId, kind: 'workflow' }) }
}

/** Read-only aggregation used by wf-observer dashboards. */
export function observeTokenUsage(events, { now = Date.now() } = {}) {
  const windows = { '24h': 86_400_000, '7d': 604_800_000 }
  const out = {}
  for (const [window, duration] of Object.entries(windows)) {
    const from = now - duration
    const agents = {}
    for (const event of events ?? []) {
      if (event.timestamp < from || !event.agentId) continue
      const row = agents[event.agentId] ??= { tokens: 0, byKind: { main: 0, cron: 0, workflow: 0 }, sessionsOver60k: 0 }
      row.tokens += Number(event.tokens ?? 0)
      if (row.byKind[event.kind] !== undefined) row.byKind[event.kind] += Number(event.tokens ?? 0)
      if (Number(event.sessionTokens ?? 0) > LIMITS.hardRotateAt) row.sessionsOver60k++
    }
    out[window] = { agents, topSessionsOver60k: (events ?? []).filter((e) => e.timestamp >= from && Number(e.sessionTokens) > LIMITS.hardRotateAt).sort((a, b) => b.sessionTokens - a.sessionTokens).slice(0, 20) }
  }
  return out
}
