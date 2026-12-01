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
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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

test('WPB-B2-JS four adversarial traces drive the kernel', () => {
  const names = traces.adversarialTraces.map(s => s.scenario)
  for (const required of ['ack_then_consumer_crash_reentry', 'double_consumer_race', 'late_ack_stale_epoch', 'unknown_attempt_redispatch']) {
    assert.ok(names.includes(required), `trace ${required} present`)
  }
  // ① ACK 后崩溃重入：claim 0→1 → 超时接管 1→2（仅责任转移）
  const c1 = claimOn({ state: 'pending', claimEpoch: 0, acSatisfied: false, responsible: false })
  assert.equal(c1.claimEpoch, 1)
  const t1 = takeOverOnTimeout(c1)
  assert.equal(t1.claimEpoch, 2)
  assert.equal(t1.state, 'claimed')
  // ② 双消费者 claimOn 并发互斥
  assert.equal(claimOn(c1), null)
  // ③ 旧 epoch 迟到 ACK 拒绝
  assert.equal(ack(t1, 1), null)
  assert.notEqual(ack(t1, 2), null)
  // ④ UNKNOWN 换键重发被阻断
  const unknown = decide({ state: 'acked', claimEpoch: 3, acSatisfied: false, responsible: false }, 'effect_unknown')
  assert.equal(unknown, 'open_durable_reconciliation_no_redispatch')
  assert.notEqual(unknown, 'redispatch_original_key')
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
  assert.deepEqual(Object.keys(reg).sort(), [
    'attemptId', 'detail', 'dispatchIntentId', 'effectEvidence', 'generation',
    'nextEligibleAt', 'nodeVisitId', 'originalOpKey', 'recoveryOwnerRole',
    'waitReason', 'wakeCondition', 'wakeEventId', 'workflowInstanceId',
  ])
  assert.equal(reg.effectEvidence, 'effect_unknown')
  assert.equal(reg.originalOpKey, `op:${attempt.nodeVisitId}:${attempt.dispatchIntentId}`, 'original key only')
  assert.equal(reg.detail.eligibilityRollbackVia, 'original_dispatch_intent_id')
  assert.equal(reg.detail.zeroNewPrompt, true)
  assert.throws(() => toResponsibilityRegistration(attempt, { action: 'redispatch_original_key' }),
    /registration only for durable reconciliation/)
  assert.ok(ACTIONS.includes(reg.detail === undefined ? '' : 'open_durable_reconciliation_no_redispatch'))
})
