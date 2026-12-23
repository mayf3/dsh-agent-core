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
const finiteNonNegative = (name, value) => {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`${name} tokens must be non-negative`)
  return value
}

/** In-memory admission ledger with atomic, non-retryable rejection. */
export class TokenBudgetGate {
  constructor({ limits = LIMITS, now = () => Date.now() } = {}) {
    this.limits = { ...LIMITS, ...limits }
    this.now = now
    this.ledger = new Map()
  }

  _usage(key) { return this.ledger.get(key) ?? 0 }
  _add(key, amount) { this.ledger.set(key, this._usage(key) + amount) }
  _assert(scope, requested, limit, details) {
    finiteNonNegative(scope, requested)
    if (requested > limit) throw new BudgetExceededError(scope, requested, limit, details)
  }

  admit({ agentId, agentClass = 'regular', isCron = false, turnTokens = 0,
    contextTokens = 0, runTokens = 0, runSteps = 0, tokens } = {}) {
    if (typeof agentId !== 'string' || agentId.trim() === '') throw new TypeError('agentId is required')
    if (agentClass !== 'core' && agentClass !== 'regular') throw new TypeError('agentClass must be core or regular')
    const date = dayKey(this.now())
    const amount = tokens === undefined ? runTokens : tokens
    const dailyAgentLimit = agentClass === 'core' ? this.limits.dailyCore : this.limits.dailyRegular
    this._assert('turn', turnTokens, this.limits.turn, { agentId })
    this._assert('context', contextTokens, this.limits.context, { agentId })
    this._assert('run', runTokens, this.limits.run, { agentId })
    finiteNonNegative('tokens', amount)
    if (!Number.isInteger(runSteps) || runSteps < 0 || runSteps > this.limits.runSteps) {
      throw new BudgetExceededError('run_steps', runSteps, this.limits.runSteps, { agentId })
    }
    const globalKey = `global:${date}`
    const cronKey = `cron:${date}`
    const agentKey = `agent:${agentId}:${date}`
    const globalLimit = agentClass === 'core' ? this.limits.dailyGlobal : this.limits.dailyGlobal - this.limits.coreReserve
    const checks = [
      ['agent_daily', agentKey, dailyAgentLimit, amount],
      ['global_daily', globalKey, globalLimit, amount],
      ...(isCron ? [['cron_daily', cronKey, this.limits.dailyCron, amount]] : []),
    ]
    for (const [scope, key, limit, spend] of checks) {
      const requested = this._usage(key) + spend
      if (requested > limit) throw new BudgetExceededError(scope, requested, limit, { agentId, agentClass, isCron })
    }
    for (const [, key, , spend] of checks) this._add(key, spend)
    return { admitted: true, code: 'admitted', date, agentId, tokens: amount }
  }

  usage({ agentId, date = this.now() } = {}) {
    const day = dayKey(date)
    const global = this._usage(`global:${day}`)
    return {
      agent: this._usage(`agent:${agentId}:${day}`), global, cron: this._usage(`cron:${day}`),
      globalRemaining: this.limits.dailyGlobal - global,
      regularGlobalRemaining: this.limits.dailyGlobal - this.limits.coreReserve - global,
    }
  }
}

/** Session lifecycle with main-session compression and hard rotation. */
export class SessionBoundRuntime {
  constructor({ limits = LIMITS, idFactory = randomUUID, now = () => Date.now() } = {}) {
    this.limits = { ...LIMITS, ...limits }
    this.idFactory = idFactory
    this.now = now
    this.sessions = new Map()
    this.events = []
  }

  open({ agentId, kind = 'main', sessionId } = {}) {
    if (typeof agentId !== 'string' || agentId.trim() === '') throw new TypeError('agentId is required')
    if (!['main', 'cron', 'workflow'].includes(kind)) throw new TypeError('unsupported session kind')
    const id = sessionId ?? (kind === 'main' ? 'main' : this.idFactory())
    const session = { agentId, sessionId: id, kind, tokens: 0, compressed: false, rotated: false, createdAt: this.now() }
    this.sessions.set(`${agentId}:${id}`, session)
    return session
  }

  account(session, tokens) {
    if (!session || !Number.isFinite(tokens) || tokens < 0) throw new TypeError('valid session and token count required')
    if (session.rotated) throw new BudgetExceededError('session_context', session.tokens + tokens, this.limits.hardRotateAt, { agentId: session.agentId, sessionId: session.sessionId })
    const next = session.tokens + tokens
    if (session.kind === 'main' && next > this.limits.hardRotateAt) {
      throw new BudgetExceededError('session_context', next, this.limits.hardRotateAt, { agentId: session.agentId, sessionId: session.sessionId })
    }
    session.tokens = next
    if (session.kind === 'main' && session.tokens >= this.limits.hardRotateAt) {
      session.rotated = true
      this.events.push({ type: 'session.rotate', timestamp: this.now(), agentId: session.agentId, sessionId: session.sessionId, reason: 'hard_limit', tokens: session.tokens })
    } else if (session.kind === 'main' && session.tokens >= this.limits.compactAt && !session.compressed) {
      session.compressed = true
      this.events.push({ type: 'session.compact', timestamp: this.now(), agentId: session.agentId, sessionId: session.sessionId, tokens: session.tokens })
    }
    return { compact: session.compressed, rotate: session.rotated }
  }

  workflowSession(agentId) { return this.open({ agentId, kind: 'workflow' }) }
}

/** Read-only aggregation used by wf-observer dashboards. */
export function observeTokenUsage(events, { now = Date.now(), topLimit = 20 } = {}) {
  const windows = { '24h': 86_400_000, '7d': 604_800_000 }
  const source = Array.isArray(events) ? events : []
  const out = {}
  for (const [window, duration] of Object.entries(windows)) {
    const from = now - duration
    const agents = {}
    const sessions = new Map()
    for (const event of source) {
      const timestamp = Number(event?.timestamp)
      if (!Number.isFinite(timestamp) || timestamp < from || timestamp > now || !event?.agentId) continue
      const row = agents[event.agentId] ??= { tokens: 0, byKind: { main: 0, cron: 0, workflow: 0 }, sessionsOver60k: 0 }
      const tokens = Number(event.tokens ?? 0)
      if (Number.isFinite(tokens) && tokens >= 0) {
        row.tokens += tokens
        if (row.byKind[event.kind] !== undefined) row.byKind[event.kind] += tokens
      }
      if (event.sessionId && Number(event.sessionTokens) > LIMITS.hardRotateAt) sessions.set(`${event.agentId}:${event.sessionId}`, { ...event, sessionTokens: Number(event.sessionTokens) })
    }
    for (const item of sessions.values()) agents[item.agentId].sessionsOver60k++
    out[window] = { agents, topSessionsOver60k: [...sessions.values()].sort((a, b) => b.sessionTokens - a.sessionTokens || String(a.sessionId).localeCompare(String(b.sessionId))).slice(0, topLimit) }
  }
  return out
}
