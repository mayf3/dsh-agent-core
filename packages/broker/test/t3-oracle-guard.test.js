/**
 * WPBC-T7：客户端 t3-oracle-guard 真实二进制契约测试。
 * 直接运行真实 certified_preflight 二进制（T7_TEST_ORACLE_BIN 或
 * mayf3/primitives 已重链产物），验证：
 *   - outline_review/rounds<5  -> blocked（t3_escalation_locked，零 HTTP 语义 = guard 本地决策）
 *   - outline_review/rounds>=5 -> passthrough（oracle allow）
 *   - publishing / purchase_confirm rounds=0 -> passthrough（irreversibleExternal 放行）
 *   - nodeKey 缺失 -> passthrough（node_key_unresolvable，服务端权威裁判兜底）
 *   - oracle 路径坏 -> passthrough_degraded（确定性异常降级）
 */
import { homedir } from 'node:os'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, statSync } from 'node:fs'
import { createT3OracleGuard } from '../src/capabilities/workflow/t3-oracle-guard.js'

const ORACLE = process.env.T7_TEST_ORACLE_BIN
  ?? `${homedir()}/mayf3/primitives/.lake/build/bin/certified_preflight`
const oracleReady = existsSync(ORACLE)
  && (statSync(ORACLE).mode & 0o111) !== 0

function argsFor(nodeKey, attemptCount) {
  return {
    assistanceCaseId: '11111111-1111-4111-8111-111111111111',
    expectedWorkflowStateVersion: 3,
    escalation: {
      reason: 'owner handling insufficient',
      attemptCount,
      supportingPayload: { nodeKey },
    },
  }
}

test('T7 client guard: pure-internal node below kMax is BLOCKED with structured refusal', async () => {
  if (!oracleReady) return // 环境无二进制时跳过（契约测试在部署机执行）
  const guard = createT3OracleGuard({ oracleBin: ORACLE })
  const verdict = await guard.escalateToHuman(argsFor('outline_review', 1))
  assert.equal(verdict.decision, 'blocked')
  assert.equal(verdict.refusal.code, 't3_escalation_locked')
  assert.equal(verdict.refusal.effect, 'pureInternal')
  assert.equal(verdict.refusal.rounds, 1)
  assert.equal(verdict.refusal.kMax, 5)
  assert.match(verdict.refusal.hint, /合理假设/)
})

test('T7 client guard: rounds exhausted passes through with oracle allow', async () => {
  if (!oracleReady) return
  const guard = createT3OracleGuard({ oracleBin: ORACLE })
  const verdict = await guard.escalateToHuman(argsFor('outline_review', 5))
  assert.equal(verdict.decision, 'passthrough')
  assert.equal(verdict.reason, 'oracle_allow')
})

test('T7 client guard: irreversible-external nodes always pass (publishing/purchase)', async () => {
  if (!oracleReady) return
  const guard = createT3OracleGuard({ oracleBin: ORACLE })
  for (const key of ['publishing', 'purchase_confirm']) {
    const verdict = await guard.escalateToHuman(argsFor(key, 0))
    assert.equal(verdict.decision, 'passthrough')
    assert.equal(verdict.effect, 'irreversibleExternal', `${key} must classify irreversibleExternal`)
  }
})

test('T7 client guard: unresolvable nodeKey passes through for authoritative server guard', async () => {
  if (!oracleReady) return
  const guard = createT3OracleGuard({ oracleBin: ORACLE })
  const args = argsFor('anything', 1)
  delete args.escalation.supportingPayload
  const verdict = await guard.escalateToHuman(args)
  assert.equal(verdict.decision, 'passthrough')
  assert.equal(verdict.reason, 'node_key_unresolvable_client_side')
})

test('T7 client guard: broken oracle path degrades deterministically (never blocks external gates)', async () => {
  const guard = createT3OracleGuard({ oracleBin: '/nonexistent/t7-oracle-missing' })
  const verdict = await guard.escalateToHuman(argsFor('outline_review', 1))
  assert.equal(verdict.decision, 'passthrough_degraded')
  assert.match(verdict.reason, /spawn failed|missing|timed out|unexpected/)
})
