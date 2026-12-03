/**
 * WPB-B1（阶段 1.2）：delivery_failed 断链修复的先红后绿回归 + Lean 差分对拍。
 *
 * 差分基准（阶段 0B 导出，本目录 fixtures/ 逐字节固化 + SHA256 钉扎）：
 *   - wpb-decision-table-v1.json（16 行决策真值表 + 7 行租约仲裁；
 *     源 sha256 前 16 = 073aeac1e29981bb）
 *   - wpb-traces-v1.json（6 条对抗轨迹；源 sha256 前 16 = 0e53579ec2cde9fb；
 *     本文件驱动其中轨迹 #6 `delivery_failed_missing_delivered_rollback`）
 * 任一对拍行不匹配即红灯（硬门禁）。
 *
 * 全部使用真实生产模块：真实 ExecutionLedger（tmp 目录 append+fsync 真实账本）
 * + 真实 createWorkflowExecutionEngine（fake I/O seam 注入）——零逻辑 Mock。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { completeCurrentActivationDetail } from '../test-support/current-activation-detail.js'
import { expectedIdentity } from '../test-support/observation-identity.js'
import { ExecutionLedger, createWorkflowExecutionEngine, deliveryFailedReentryCandidates, decideDeliveryReentry, classifyDeliveryFailure } from '../src/index.js'
import { staleCandidates, runEndedCandidates } from '../src/terminal-attempt-operations.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, 'fixtures')
const TABLE_SHA16 = '073aeac1e29981bb'
const TRACES_SHA16 = '0e53579ec2cde9fb'

const table = JSON.parse(readFileSync(join(FIXTURES, 'wpb-decision-table-v1.json'), 'utf8'))
const traces = JSON.parse(readFileSync(join(FIXTURES, 'wpb-traces-v1.json'), 'utf8'))

// 基准完整性：固化副本必须与阶段 0B 导出源逐字节同源（SHA 钉扎）。
test('WPB-B1 fixture integrity: vendored differential basis matches stage-0B exports', () => {
  assert.equal(createHash('sha256').update(readFileSync(join(FIXTURES, 'wpb-decision-table-v1.json'))).digest('hex').slice(0, 16), TABLE_SHA16)
  assert.equal(createHash('sha256').update(readFileSync(join(FIXTURES, 'wpb-traces-v1.json'))).digest('hex').slice(0, 16), TRACES_SHA16)
  assert.equal(table.decisionTable.length, 16)
  assert.equal(traces.adversarialTraces.length, 6)
})

// 真实账本夹具：经 beginAttemptIfAbsent 的真实 completion 通道产出
// delivery_failed 投影（NEEDS_REVIEW / phase=delivery_failed / delivered 缺席）。
function makeFixture({ deliver = () => ({ ok: false, code: 'AGENT_PROCESS_PROMPT_WRITE_FAILED' }) } = {}) {
  let now = 1_000_000
  const dir = mkdtempSync(join(tmpdir(), 'wfe-b1-'))
  const ledger = new ExecutionLedger({ dir, clock: () => now })
  const calls = { delivers: [] }
  const engine = createWorkflowExecutionEngine({
    ledger,
    clock: () => now,
    config: { retryDelayMs: 100 },
    log: { log: () => {}, warn: () => {}, error: () => {} },
    fetchDuePage: async () => ({ ok: true, items: [{
      dispatchIntentId: '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33',
      nodeVisitId: '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11',
      workflowInstanceId: '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55',
      ownerPrincipalId: '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66',
      nextEligibleAt: '2026-09-09T01:00:00Z',
      createdAt: '2026-09-09T00:00:00Z',
      updatedAt: '2026-09-09T00:30:00Z',
    }] }),
    resolvePrincipalToAgent: async () => ({ ok: true, agentId: 'agt_target-agent' }),
    deliverRun: async (req) => {
      calls.delivers.push(req)
      return deliver(req)
    },
    getTurnReconciliation: () => ({ state: 'never_existed' }),
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    readInstanceDetail: async (req) => ({ ok: true, body: completeCurrentActivationDetail({
      visibility: 'full',
      detail: { instance: { workflow_state_version: 1 }, current_node_visit_id: '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11' },
    }, { workflowInstanceId: req.workflowInstanceId, ownerPrincipalId: '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66' }) }),
    buildInstruction: (input) => `instruction:${input.attemptId}`,
  })
  return {
    engine, ledger, calls, dir,
    advanceClock: (delta) => { now += delta },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

const REAL_REASON = 'delivery_rejected:AGENT_PROCESS_PROMPT_WRITE_FAILED'

async function seededDeliveryFailedAttempt(fixture) {
  const outcome = await fixture.engine.pollOnce()
  assert.equal(outcome.admissions.length, 1, 'one admission attempted')
  const [attempt] = fixture.ledger.snapshot()
  assert.equal(attempt.state, 'NEEDS_REVIEW', 'real ledger projected NEEDS_REVIEW')
  assert.equal(attempt.phase, 'delivery_failed', 'real ledger projected delivery_failed phase')
  assert.equal(attempt.delivered, undefined, 'boundary rule1: delivered absent on delivery_failed')
  assert.equal(attempt.reason, REAL_REASON)
  return attempt
}

// ── 轨迹 #6 第 1 步（boundary rule1）：delivered 字段边界 ──────────────
test('WPB-B1 trace6 step1: real ledger delivery_failed carries no delivered (boundary rule1)', async () => {
  const fixture = makeFixture()
  try {
    const attempt = await seededDeliveryFailedAttempt(fixture)
    const trace6 = traces.adversarialTraces.find(s => s.scenario === 'delivery_failed_missing_delivered_rollback')
    assert.ok(trace6, 'trace #6 present in stage-0B export')
    const admitStep = trace6.steps.find(s => s.op === 'admit')
    assert.equal(admitStep.result, 'delivery_failed')
    assert.equal(admitStep.attemptDelivered, null, 'trace asserts delivered=null boundary')
    assert.equal(attempt.delivered ?? null, admitStep.attemptDelivered, 'real attempt matches trace boundary')
  } finally { fixture.cleanup() }
})

// ── 轨迹 #6 第 2 步（现网跳过形态）+ 四环排除（候选基线上的 N1 静默机制）──
test('WPB-B1 trace6 step2: production skip shape reproduced -- all four legacy loops exclude the attempt', async () => {
  const fixture = makeFixture()
  try {
    const attempt = await seededDeliveryFailedAttempt(fixture)
    const now = attempt.createdAtMs + 10_000
    // 环 1/2：纯过滤器级（真实导入的 staleCandidates / runEndedCandidates）
    assert.equal(staleCandidates([attempt], 1000, now).length, 0, 'stale loop excludes (filter requires delivered)')
    assert.equal(runEndedCandidates([attempt], 1000, now).length, 0, 'run-ended loop excludes (filter requires run_ended_no_submission)')
    // 环 3：ACTIVE 探测环——真实 engine.reconcileOnce 的 examined 计数（NEEDS_REVIEW 不入）
    // 环 4：reconcileDeliveries 环——真实 engine.reconcileOnce 的 deliveryReconciliation 输出（无该 visit）
    fixture.advanceClock(10_000)
    const summary = await fixture.engine.reconcileOnce()
    assert.equal(summary.examined, 0, 'ACTIVE probe loop examines zero attempts (NEEDS_REVIEW excluded)')
    assert.equal((summary.deliveryReconciliation ?? []).filter(item => item.nodeVisitId === attempt.nodeVisitId).length, 0,
      'reconcileDeliveries loop produces no evidence entry for the delivery_failed attempt')
    assert.equal(deliveryFailedReentryCandidates([attempt], 1000, now).length, 1, 'B-1 discovery surface is the ONLY legal discovery path')
  } finally { fixture.cleanup() }
})

// ── 轨迹 #6 第 3 步（requiredFixPath）：纯决策核 = 契约动作，零换键重发 ──
test('WPB-B1 trace6 step3: decision core = open_durable_reconciliation_no_redispatch with original-key rollback constraints', () => {
  const attempt = { state: 'NEEDS_REVIEW', phase: 'delivery_failed', delivered: undefined, claimEpoch: 3, createdAtMs: 1 }
  const decision = decideDeliveryReentry(attempt)
  const trace6 = traces.adversarialTraces.find(s => s.scenario === 'delivery_failed_missing_delivered_rollback')
  const fix = trace6.steps.find(s => s.op === 'requiredFixPath')
  assert.equal(fix.action, 'register responsibility + rollback next_eligible_at via ORIGINAL dispatch_intent_id and operation_key')
  assert.equal(decision.action, 'open_durable_reconciliation_no_redispatch')
  assert.equal(decision.evidence, 'effect_unknown', 'unproven delivery failure is effect_unknown (never trusted_not_executed)')
  assert.equal(decision.detail.eligibilityRollbackVia, 'original_dispatch_intent_id')
  assert.equal(decision.detail.keyConstraint, 'original_op_key_only')
  assert.equal(decision.detail.zeroNewPrompt, true)
  assert.notEqual(decision.action, 'redispatch_original_key', 'N1 mirror: never redispatch')
})

// ── 真值表对拍：effect_unknown 行 × 决策核（1 条对不上即红灯） ──────────
test('WPB-B1 decision-table differential: every effect_unknown row binds to the kernel action', () => {
  const rows = table.decisionTable.filter(r => r.evidence === 'effect_unknown')
  assert.ok(rows.length >= 1, 'effect_unknown rows present')
  const attempt = { state: 'NEEDS_REVIEW', phase: 'delivery_failed', delivered: undefined, claimEpoch: 1, createdAtMs: 1 }
  for (const row of rows) {
    const decision = decideDeliveryReentry(attempt)
    assert.equal(decision.action, row.action, `row mismatch: ${JSON.stringify(row)}`)
  }
  const redispatchRows = table.decisionTable.filter(r => r.action === 'redispatch_original_key')
  assert.ok(redispatchRows.length >= 1 && redispatchRows.every(r => r.evidence === 'trusted_not_executed'),
    'fixture-level I3a guard: redispatch exists only for proven evidence')
  for (const _ of redispatchRows) {
    assert.notEqual(decideDeliveryReentry(attempt).action, 'redispatch_original_key',
      'B-1 kernel never redispatches (delivery_failed is never proven_not_executed)')
  }
})

// ── 真实引擎发现面：reconcileOnce 汇总（修复前：静默丢弃 = 红） ─────────
test('WPB-B1 engine discovery: reconcileOnce surfaces delivery_failed candidates (zero new prompt)', async () => {
  const fixture = makeFixture()
  try {
    await seededDeliveryFailedAttempt(fixture)
    const deliversAfterAdmission = fixture.calls.delivers.length
    fixture.advanceClock(10_000)
    const summary = await fixture.engine.reconcileOnce()
    assert.ok(Array.isArray(summary.deliveryFailedReentry), 'discovery surface present (absent on pre-fix base = red)')
    assert.equal(summary.deliveryFailedReentry.length, 1, 'the stuck attempt is discovered exactly once')
    assert.equal(summary.deliveryFailedReentry[0].action, 'open_durable_reconciliation_no_redispatch')
    assert.equal(fixture.calls.delivers.length, deliversAfterAdmission, 'zero new prompt (no redispatch side effect)')
    const [attempt] = fixture.ledger.snapshot()
    assert.equal(attempt.state, 'NEEDS_REVIEW', 'no fabricated business settlement')
    assert.equal(attempt.phase, 'delivery_failed', 'state preserved for the B-2 responsibility chain')
    assert.equal(summary.settled.length, 0, 'no fabricated stale settlement')
  } finally { fixture.cleanup() }
})

// ── BLK-B1 回归：owner_assistance_resolved 来源的 delivery_failed 同样被发现 ──
test('WPB-B1 owner-resume delivery failure: retryReason=owner_assistance_resolved is discovered (no contract exception)', async () => {
  const VISIT2 = 'ad5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77'
  let now = 1_000_000
  const dir = mkdtempSync(join(tmpdir(), 'wfe-b1-owner-'))
  const ledger = new ExecutionLedger({ dir, clock: () => now })
  const calls = { delivers: 0 }
  const engine = createWorkflowExecutionEngine({
    ledger,
    clock: () => now,
    config: { retryDelayMs: 100 },
    log: { log: () => {}, warn: () => {}, error: () => {} },
    fetchDuePage: async () => ({ ok: true, items: [{
      dispatchIntentId: '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33',
      nodeVisitId: VISIT2,
      workflowInstanceId: '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55',
      ownerPrincipalId: '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66',
      nextEligibleAt: '2026-09-09T01:00:00Z',
      createdAt: '2026-09-09T00:00:00Z',
      updatedAt: '2026-09-09T00:30:00Z',
    }] }),
    resolvePrincipalToAgent: async () => ({ ok: true, agentId: 'agt_target-agent' }),
    deliverRun: async () => { calls.delivers += 1; return { ok: false, code: 'AGENT_PROCESS_PROMPT_WRITE_FAILED' } },
    getTurnReconciliation: () => ({ state: 'settled' }),
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    readInstanceDetail: async (req) => ({ ok: true, body: completeCurrentActivationDetail({
      visibility: 'full',
      detail: { instance: { workflow_state_version: 12 }, current_node_visit_id: VISIT2 },
    }, { workflowInstanceId: req.workflowInstanceId, ownerPrincipalId: '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66' }) }),
    buildInstruction: (input) => `instruction:${input.attemptId}`,
    readOwnerAssistanceResumeEvidence: async () => ({ ok: true, evidence: {
      dispatchIntentId: '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33', workflowInstanceId: '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55',
      nodeVisitId: VISIT2, ownerPrincipalId: '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66',
      activationState: 'ACTIVE', workflowStateVersion: 12,
      assistanceCaseId: '6d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77',
      requestEventSequence: 10, resolutionEventSequence: 11,
      requesterPrincipalId: '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66', resolverPrincipalId: '7d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e88',
      ingress: 'assignee', reason: null, lastAttemptId: null,
    } }),
  })
  try {
    // gen1：run 结束无提交（NEEDS_REVIEW / run_ended_no_submission）
    await ledger.beginAttemptIfAbsent({
      dispatchIntentId: '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33', nodeVisitId: VISIT2,
      workflowInstanceId: '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55', ownerPrincipalId: '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66',
    }, async (planned, { recordDeliveryStarted }) => {
      recordDeliveryStarted()
      return { kind: 'run_delivered', agentId: 'agt_target-agent', requestId: planned.attemptId, sessionId: 'main', reconciliationHandle: 'turn:g1' }
    }, undefined, async () => ({ preDeliveryWorkflowStateVersion: 1 }))
    const gen1 = ledger.snapshot()[0]
    await ledger.recordReconciled({ ...expectedIdentity(ledger.get(VISIT2)), nodeVisitId: VISIT2, expectedPhase: 'run_delivered', verdict: 'NEEDS_REVIEW',
      judgment: 'run_ended_no_submission', reason: 'run ended without submission' })
    ledger.maxAttemptsPerVisit = 1
    // gen2：owner-resume 派发，写失败 → delivery_failed + retryReason owner_assistance_resolved
    const poll = await engine.pollOnce()
    assert.equal(poll.admissions[0]?.action, 'needs_review', 'owner resume admitted gen2 and its delivery failed (delivery_failed admission outcome)')
    const gen2 = ledger.snapshot()[0]
    assert.equal(gen2.retryReason, 'owner_assistance_resolved')
    assert.equal(gen2.state, 'NEEDS_REVIEW')
    assert.equal(gen2.phase, 'delivery_failed')
    assert.equal(gen2.delivered, undefined)
    // 发现面：BLK-B1 修复后必须包含它
    now += 10_000
    const summary = await engine.reconcileOnce()
    const surfaced = summary.deliveryFailedReentry.filter(item => item.nodeVisitId === VISIT2)
    assert.equal(surfaced.length, 1, 'owner-resume delivery_failed is discovered (no contract exception)')
    assert.equal(surfaced[0].action, 'open_durable_reconciliation_no_redispatch')
    assert.equal(calls.delivers, 1, 'no extra dispatch: exactly the gen2 failed attempt, zero new prompt after discovery')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ── ledger 枚举面（修复前 undefined = 红） ─────────────────────────────
test('WPB-B1 ledger enumeration: listDeliveryFailedCandidatesFresh discovers the stuck attempt', async () => {
  const fixture = makeFixture()
  try {
    const attempt = await seededDeliveryFailedAttempt(fixture)
    const found = await fixture.ledger.listDeliveryFailedCandidatesFresh(1000, attempt.createdAtMs + 2000)
    assert.equal(found.length, 1)
    assert.equal(found[0].nodeVisitId, attempt.nodeVisitId)
  } finally { fixture.cleanup() }
})

// ── 正向守卫：resolution_blocked 合法恢复边界零破坏（CTR-WAE-011 历史例外） ──
test('WPB-B1 guard: resolution_blocked historical reclassification is untouched', async () => {
  const fixture = makeFixture()
  try {
    const dir = fixture.dir
    const ledger = fixture.ledger
    await ledger.beginAttemptIfAbsent({
      dispatchIntentId: '9d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e99',
      nodeVisitId: '9d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e98',
      workflowInstanceId: '9d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e97',
      ownerPrincipalId: '9d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e96',
    }, async () => ({ kind: 'resolution_blocked', code: 'PRINCIPAL_RESOLUTION_UNAVAILABLE' }))
    const [attempt] = ledger.snapshot()
    assert.equal(attempt.state, 'ACTIVE', 'CTR-WAE-011: historical resolve_failed reprojects to blocked live phase')
    assert.equal(attempt.phase, 'resolution_blocked')
    assert.equal(deliveryFailedReentryCandidates([attempt], 0, Number.MAX_SAFE_INTEGER).length, 0,
      'resolution_blocked is NOT a delivery_failed reentry candidate (existing recovery boundary preserved)')
  } finally { fixture.cleanup() }
})

// ── WPBC-L3A T1：截点前拒单 trusted_not_executed 分级 + 有界回卷重派 ─────

test('L3A T1 classification: pre-exec rejection allowlist is closed and precise', () => {
  const attempt = (reason) => ({ state: 'NEEDS_REVIEW', phase: 'delivery_failed', delivered: undefined, reason, createdAtMs: 1 })
  for (const code of ['AGENT_PROCESS_TURN_FENCED', 'AGENT_PROCESS_RECOVERY_STARTUP_BLOCKED', 'credential_unavailable']) {
    assert.equal(classifyDeliveryFailure(attempt(`delivery_rejected:${code}`)), 'trusted_not_executed', `${code} must be trusted_not_executed`)
  }
  for (const reason of [
    'delivery_rejected:AGENT_PROCESS_PROMPT_WRITE_FAILED',
    'delivery_rejected:AGENT_PROCESS_EXITED',
    'delivery_rejected:turn_deadline_exceeded',
    'delivery_rejected:transport_failure',
    'engine_error:TypeError:boom',
    'delivery_unverified: owner-resume continuation failed',
    undefined,
  ]) {
    assert.equal(classifyDeliveryFailure(attempt(reason)), 'effect_unknown', `must stay effect_unknown: ${String(reason)}`)
  }
  assert.equal(classifyDeliveryFailure(null), 'effect_unknown')
})

test('L3A T1 decision: trusted pre-exec attempt parks without B-2 responsibility pollution', () => {
  const attempt = { state: 'NEEDS_REVIEW', phase: 'delivery_failed', delivered: undefined, reason: 'delivery_rejected:AGENT_PROCESS_TURN_FENCED', createdAtMs: 1 }
  const decision = decideDeliveryReentry(attempt)
  assert.equal(decision.action, 'trusted_not_executed_rewind_exhausted')
  assert.equal(decision.evidence, 'trusted_not_executed')
  assert.equal(decision.detail.registerResponsibility, false, '不得污染 B-2 责任表')
  assert.equal(decision.detail.zeroNewPrompt, true, '停车后零新 prompt')
  assert.equal(decision.detail.boundedRewindExhausted, true)
})

test('L3A T1 engine: TURN_FENCED is rewound in place then admitted (single attempt, ≤1 exec)', async () => {
  let deliverCalls = 0
  const fixture = makeFixture({
    deliver: () => {
      deliverCalls += 1
      return deliverCalls < 3 ? { ok: false, code: 'AGENT_PROCESS_TURN_FENCED' } : { ok: true, sessionId: 'main', messageId: 'msg-1' }
    },
  })
  try {
    const outcome = await fixture.engine.pollOnce()
    assert.equal(outcome.admissions.length, 1)
    assert.equal(outcome.admissions[0].action, 'admitted', JSON.stringify(outcome.admissions[0]))
    assert.equal(deliverCalls, 3, '两次有界回卷 + 一次成功投递')
    const attempts = fixture.ledger.snapshot()
    assert.equal(attempts.length, 1, '同一 attempt 原地回卷（execCount ≤ 1，不新开 attempt）')
    assert.equal(attempts[0].state, 'ACTIVE')
    assert.equal(attempts[0].phase, 'run_delivered')
    assert.equal(attempts[0].reason, undefined, '成功投递后不得留下 delivery_failed 痕迹')
    assert.equal(attempts[0].delivered.agentId, 'agt_target-agent')
  } finally { fixture.cleanup() }
})

test('L3A T1 engine: bounded rewind exhausts (2 extra tries) and parks as trusted without responsibility', async () => {
  const fixture = makeFixture({
    deliver: () => ({ ok: false, code: 'AGENT_PROCESS_TURN_FENCED' }),
  })
  try {
    const outcome = await fixture.engine.pollOnce()
    assert.equal(outcome.admissions.length, 1)
    assert.equal(outcome.admissions[0].action, 'needs_review')
    assert.equal(fixture.calls.delivers.length, 3, '至多 1 次初始 + 2 次有界回卷（防死循环）')
    const [attempt] = fixture.ledger.snapshot()
    assert.equal(attempt.state, 'NEEDS_REVIEW')
    assert.equal(attempt.phase, 'delivery_failed')
    assert.equal(attempt.reason, 'delivery_rejected:AGENT_PROCESS_TURN_FENCED')
    const decision = decideDeliveryReentry({ ...attempt, createdAtMs: attempt.createdAtMs ?? 0 })
    assert.equal(decision.action, 'trusted_not_executed_rewind_exhausted')
    assert.equal(decision.detail.registerResponsibility, false)
  } finally { fixture.cleanup() }
})

test('L3A T1 engine: post-cutover failures are never rewound or redispatched', async () => {
  const fixture = makeFixture() // 默认 deliver = PROMPT_WRITE_FAILED（写后失联形态）
  try {
    const outcome = await fixture.engine.pollOnce()
    assert.equal(outcome.admissions.length, 1)
    assert.equal(outcome.admissions[0].action, 'needs_review')
    assert.equal(fixture.calls.delivers.length, 1, '非白名单错误严禁重试（at-most-once）')
    const [attempt] = fixture.ledger.snapshot()
    assert.equal(attempt.reason, REAL_REASON)
    assert.equal(decideDeliveryReentry(attempt).action, 'open_durable_reconciliation_no_redispatch')
  } finally { fixture.cleanup() }
})
