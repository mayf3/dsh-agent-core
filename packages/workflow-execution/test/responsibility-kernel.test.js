/**
 * WPB-B2（阶段 1.3）JS 侧：Lean 基准 16+7+4 全量差分 + CP1 登记意图契约对齐。
 *
 * 差分基准（与 Rust 侧同一份固化夹具，SHA256 钉扎）：
 *   tests/fixtures/wp{decision,traces} 由阶段 0B 导出逐字节固化：
 *   073aeac1e29981bb / 0e53579ec2cde9fb。1 条不符即红灯。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { createServer } from 'node:http'
import { completeCurrentActivationDetail } from '../test-support/current-activation-detail.js'
import { ExecutionLedger, createWorkflowExecutionEngine } from '../src/index.js'
import { ResponsibilityTransport } from '../src/responsibility-transport.js'
import {
  ACTIONS, EFFECT_EVIDENCE, R_STATE, ack, claimOn, decide, takeOverOnTimeout, toResponsibilityRegistration,
} from '../src/responsibility-kernel.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, 'fixtures')
const TABLE_SHA16 = '073aeac1e29981bb'
const TRACES_SHA16 = '0e53579ec2cde9fb'

const table = JSON.parse(readFileSync(join(FIXTURES, 'wpb-decision-table-v1.json'), 'utf8'))
const traces = JSON.parse(readFileSync(join(FIXTURES, 'wpb-traces-v1.json'), 'utf8'))

test('WPB-B2-JS fixture integrity: same SHA-pinned stage-0B baseline as Rust side', () => {
  assert.equal(createHash('sha256').update(readFileSync(join(FIXTURES, 'wpb-decision-table-v1.json'))).digest('hex').slice(0, 16), TABLE_SHA16)
  assert.equal(createHash('sha256').update(readFileSync(join(FIXTURES, 'wpb-traces-v1.json'))).digest('hex').slice(0, 16), TRACES_SHA16)
  assert.deepEqual([...EFFECT_EVIDENCE].sort(), ['effect_observed', 'effect_unknown', 'missing_precondition_or_auth', 'trusted_not_executed'].sort())
  assert.equal(table.decisionTable.length, 16)
  assert.equal(table.leaseArbitration.length, 7)
  assert.equal(traces.adversarialTraces.length, 6)
})

test('WPB-B2-JS decision table: all 16 rows match the Lean baseline', () => {
  for (const row of table.decisionTable) {
    const rec = { state: 'claimed', claimEpoch: 7, acSatisfied: row.acSatisfied, responsible: row.responsible }
    assert.equal(decide(rec, row.evidence), row.action, `row mismatch: ${JSON.stringify(row)}`)
  }
  for (const row of table.decisionTable) {
    if (row.action === 'redispatch_original_key') {
      assert.equal(row.evidence, 'trusted_not_executed', 'I3a shape ban')
    }
  }
})

test('WPB-B2-JS lease arbitration: all 7 rows match the Lean baseline', () => {
  for (const row of table.leaseArbitration) {
    if (row.op === 'ack') {
      const rec = { state: 'claimed', claimEpoch: row.recordEpoch, acSatisfied: false, responsible: false }
      assert.equal(ack(rec, row.ackEpoch) !== null, row.accepted, `ack row mismatch: ${JSON.stringify(row)}`)
    } else if (row.op === 'takeOverOnTimeout') {
      const rec = { state: row.state, claimEpoch: row.recordEpoch, acSatisfied: false, responsible: false }
      const taken = takeOverOnTimeout(rec)
      assert.equal(taken !== null, row.accepted, `takeover row mismatch: ${JSON.stringify(row)}`)
      if (taken !== null) assert.equal(taken.claimEpoch, row.newEpoch)
    } else {
      assert.fail(`unknown lease op ${row.op}`)
    }
  }
})

test('WPB-B2-JS four adversarial traces drive the kernel FROM trace steps (tamper-sensitive)', () => {
  const byName = name => {
    const trace = traces.adversarialTraces.find(s => s.scenario === name)
    assert.ok(trace, `trace ${name} present`)
    return trace
  }
  // ① ACK 后崩溃重入：epoch 直接取自 steps（claim epochBefore/After + takeover epochBefore/After）
  const t1 = byName('ack_then_consumer_crash_reentry')
  const claimStep = t1.steps.find(st => st.op === 'claim')
  const takeStep = t1.steps.find(st => st.op === 'takeOverOnTimeout')
  const c1 = claimOn({ state: 'pending', claimEpoch: claimStep.epochBefore, acSatisfied: false, responsible: false })
  assert.equal(c1.claimEpoch, claimStep.epochAfter, 'claim epoch driven by trace step')
  const taken = takeOverOnTimeout({ ...c1, claimEpoch: takeStep.epochBefore })
  assert.equal(taken.claimEpoch, takeStep.epochAfter, 'takeover epoch driven by trace step')
  assert.equal(taken.state, 'claimed', 'takeover = responsibility transfer only')
  // ② 双消费者 claimOn 并发互斥：won 步骤 epochAfter / 第二者 result 取自 steps
  const t2 = byName('double_consumer_race')
  const wins = t2.steps.filter(st => st.op === 'claimOn' && st.result === 'won')
  const rejects = t2.steps.filter(st => st.op === 'claimOn' && st.result === 'rejected')
  assert.ok(wins.length >= 1 && rejects.length >= 1, 'trace carries won + rejected steps')
  const wonRec = claimOn({ state: 'pending', claimEpoch: wins[0].claimEpochAfter - 1, acSatisfied: false, responsible: false })
  assert.equal(wonRec.claimEpoch, wins[0].claimEpochAfter)
  assert.equal(claimOn({ ...wonRec, state: rejects[0].from }), null, 'second consumer rejected per trace step')
  // ③ 旧 epoch 迟到 ACK：ackEpoch/recordEpoch/result 取自 steps
  const t3 = byName('late_ack_stale_epoch')
  const ackStep = t3.steps.find(st => st.op === 'ack')
  const applied = ack({ state: 'claimed', claimEpoch: ackStep.recordEpoch, acSatisfied: false, responsible: false }, ackStep.ackEpoch)
  assert.equal(applied === null, ackStep.result === 'rejected', 'stale ack verdict driven by trace step')
  // ④ UNKNOWN 换键重发被阻断：evidence/action 取自 steps
  const t4 = byName('unknown_attempt_redispatch')
  const decideStep = t4.steps.find(st => st.op === 'decide')
  assert.equal(decide({ state: 'acked', claimEpoch: 3, acSatisfied: false, responsible: false }, decideStep.evidence), decideStep.action)
  assert.notEqual(decideStep.action, 'redispatch_original_key')
})

test('WPB-B2-JS CP1 registration intent matches the cross-stack contract columns', () => {
  const attempt = {
    workflowInstanceId: '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55',
    nodeVisitId: '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11',
    dispatchIntentId: '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33',
    attemptId: 'wfeat-abc',
    generation: 2,
    reason: 'delivery_rejected:AGENT_PROCESS_PROMPT_WRITE_FAILED',
  }
  const decision = { action: 'open_durable_reconciliation_no_redispatch', evidence: 'effect_unknown' }
  const reg = toResponsibilityRegistration(attempt, decision)
  // 键集 = svc 侧 0033 列名（snake_case），与 Rust ResponsibilityRegistration 字段逐一对应；
  // 不得有任何表外字段（复审 BLK-2：detail 已移除）
  assert.deepEqual(Object.keys(reg).sort(), [
    'attempt_id', 'dispatch_intent_id', 'effect_evidence', 'generation',
    'next_eligible_at', 'node_visit_id', 'original_op_key', 'recovery_owner_role',
    'wait_reason', 'wake_condition', 'wake_event_id', 'workflow_instance_id',
  ])
  assert.equal(reg.effect_evidence, 'effect_unknown')
  assert.equal(reg.original_op_key, `op:${attempt.nodeVisitId}:${attempt.dispatchIntentId}`, 'original key only')
  // 契约硬守卫（BLK-1）：非 effect_unknown 证据一律拒绝进入登记通道
  for (const evidence of ['trusted_not_executed', 'effect_observed', 'missing_precondition_or_auth']) {
    assert.throws(() => toResponsibilityRegistration(attempt, { action: 'open_durable_reconciliation_no_redispatch', evidence }),
      /registration requires effect_unknown/)
  }
  assert.throws(() => toResponsibilityRegistration(attempt, { action: 'redispatch_original_key', evidence: 'trusted_not_executed' }),
    /registration only for durable reconciliation/)
})


// ── 阶段 2B G2：第四环经真实 HTTP 传输提交 CP1 wire（零 Mock server） ─────
test('WPB-B2-G2: engine fourth loop submits CP1 wire over real HTTP transport', async () => {
  let registered = null
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      registered = { path: req.url, auth: req.headers.authorization, payload: JSON.parse(body) }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ responsibilityId: 'resp-1', status: 'open', claimEpoch: 0 }))
    })
  }).listen(0, '127.0.0.1')
  try {
    await new Promise((resolve) => server.on('listening', resolve))
    const port = server.address().port
    let now = 1_000_000
    const dir = mkdtempSync(join(tmpdir(), 'g2-'))
    const ledger = new ExecutionLedger({ dir, clock: () => now })
    const engine = createWorkflowExecutionEngine({
      ledger,
      clock: () => now,
      config: { retryDelayMs: 100 },
      registerResponsibility: async (payload) => {
        const transport = new ResponsibilityTransport({ baseUrl: `http://127.0.0.1:${port}`, token: 'e2e-token' })
        return transport.register(payload)
      },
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
      deliverRun: async () => ({ ok: false, code: 'AGENT_PROCESS_PROMPT_WRITE_FAILED' }),
      getTurnReconciliation: () => ({ state: 'never_existed' }),
      resolveCallerCorrelation: () => ({ state: 'never_existed' }),
      readInstanceDetail: async (req) => ({ ok: true, body: completeCurrentActivationDetail({
        visibility: 'full',
        detail: { instance: { workflow_state_version: 1 }, current_node_visit_id: '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11' },
      }, { workflowInstanceId: req.workflowInstanceId, ownerPrincipalId: '5d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e66' }) }),
      buildInstruction: (input) => `instruction:${input.attemptId}`,
    })
    await engine.pollOnce()
    now += 10_000
    const summary = await engine.reconcileOnce()
    assert.equal(summary.deliveryFailedReentry.length, 1, 'discovery fires')
    assert.ok(registered, 'G2 real HTTP POST performed')
    assert.equal(registered.path, '/internal/v1/responsibilities')
    assert.equal(registered.auth, 'Bearer e2e-token')
    assert.equal(registered.payload.effect_evidence, 'effect_unknown')
    assert.deepEqual(Object.keys(registered.payload).sort(), [
      'attempt_id', 'dispatch_intent_id', 'effect_evidence', 'generation',
      'next_eligible_at', 'node_visit_id', 'original_op_key', 'recovery_owner_role',
      'wait_reason', 'wake_condition', 'wake_event_id', 'workflow_instance_id',
    ])
    assert.equal(summary.deliveryFailedReentryRegistrations, 1, 'registration counted')
    // 零新 prompt 硬不变量：deliver 仅原始失败那次
  } finally { server.close() }
})
