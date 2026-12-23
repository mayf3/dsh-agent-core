import test from 'node:test'
import assert from 'node:assert/strict'
import { BudgetExceededError, LIMITS, SessionBoundRuntime, TokenBudgetGate, observeTokenUsage } from '../src/index.js'

test('hard per-turn, context, run and step gates reject without retry', () => {
  const gate = new TokenBudgetGate()
  for (const input of [
    { turnTokens: LIMITS.turn + 1 },
    { contextTokens: LIMITS.context + 1 },
    { runTokens: LIMITS.run + 1 },
    { runSteps: LIMITS.runSteps + 1 },
  ]) {
    assert.throws(() => gate.admit({ agentId: 'a', ...input }), (error) => {
      assert.ok(error instanceof BudgetExceededError)
      assert.equal(error.code, 'budget_exceeded')
      assert.equal(error.retryable, false)
      return true
    })
  }
})

test('agent, global, reserve and cron limits reject atomically', () => {
  const gate = new TokenBudgetGate({ limits: { dailyRegular: 100_000_000 } })
  assert.equal(gate.admit({ agentId: 'a', tokens: LIMITS.dailyGlobal - LIMITS.coreReserve }).admitted, true)
  assert.throws(() => gate.admit({ agentId: 'b', tokens: 1 }), /global_daily/)
  assert.equal(gate.usage({ agentId: 'b' }).global, LIMITS.dailyGlobal - LIMITS.coreReserve)
  const cron = new TokenBudgetGate({ limits: { dailyRegular: 100_000_000, dailyGlobal: 100_000_000, coreReserve: 0 } })
  assert.equal(cron.admit({ agentId: 'a', isCron: true, tokens: LIMITS.dailyCron }).admitted, true)
  assert.throws(() => cron.admit({ agentId: 'b', isCron: true, tokens: 1 }), /cron_daily/)
})

test('main session compacts at 50k, rotates at 60k, then refuses more; workflow is isolated', () => {
  const runtime = new SessionBoundRuntime({ idFactory: () => 'wf-1', now: () => 1_000_000 })
  const main = runtime.open({ agentId: 'a' })
  assert.deepEqual(runtime.account(main, 50_000), { compact: true, rotate: false })
  assert.deepEqual(runtime.account(main, 10_000), { compact: true, rotate: true })
  assert.throws(() => runtime.account(main, 1), /session_context/)
  const workflow = runtime.workflowSession('a')
  assert.equal(workflow.kind, 'workflow')
  assert.notEqual(workflow.sessionId, 'main')
})

test('observer aggregates 24h and 7d views and ranks large sessions', () => {
  const now = 1_000_000
  const report = observeTokenUsage([
    { timestamp: now - 1_000, agentId: 'a', sessionId: 'main', kind: 'main', tokens: 5, sessionTokens: 61_000 },
    { timestamp: now - 90_000_000, agentId: 'a', sessionId: 'cron-1', kind: 'cron', tokens: 9, sessionTokens: 70_000 },
  ], { now })
  assert.equal(report['24h'].agents.a.tokens, 5)
  assert.equal(report['24h'].topSessionsOver60k[0].sessionTokens, 61_000)
  assert.equal(report['7d'].agents.a.tokens, 14)
})
