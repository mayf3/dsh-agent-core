/**
 * WPB-B2（阶段 1.3）JS 侧失败责任链纯决策核——与 Lean
 * `LowerBound.WpbResponsibility` 及 Rust
 * `responsibility_decision.rs` 签名与语义 1:1 对齐、零 I/O。
 *
 * 契约（lower-bound-v1/contracts/wpb-cross-stack-data-contract-v1.json）：
 *   - Rec{state, claimEpoch, acSatisfied, responsible} + Evidence → Action；
 *   - 租约仲裁 claimOn / ack(claimEpoch) / takeOverOnTimeout；
 *   - CP1 登记意图字段与契约列逐项一致（toResponsibilityRegistration）。
 */

export const EFFECT_EVIDENCE = Object.freeze([
  'trusted_not_executed',
  'effect_observed',
  'effect_unknown',
  'missing_precondition_or_auth',
])

export const R_STATE = Object.freeze([
  'pending', 'claimed', 'acked', 'waitingExternal', 'reconciling', 'closed',
])

export const ACTIONS = Object.freeze([
  'redispatch_original_key',
  'fetch_original_result_zero_new_prompt',
  'open_durable_reconciliation_no_redispatch',
  'save_wait_responsibility',
  'close_original_ac',
])

/** 证据分级动作选择（1:1 decide）。 */
export function decide(rec, evidence) {
  if (!EFFECT_EVIDENCE.includes(evidence)) {
    throw new TypeError(`workflow-execution: unknown effect evidence ${JSON.stringify(evidence)}`)
  }
  if (!R_STATE.includes(rec?.state)) {
    throw new TypeError(`workflow-execution: unknown record state ${JSON.stringify(rec?.state)}`)
  }
  switch (evidence) {
    case 'trusted_not_executed': return 'redispatch_original_key'
    case 'effect_observed': return rec.acSatisfied ? 'close_original_ac' : 'fetch_original_result_zero_new_prompt'
    case 'effect_unknown': return 'open_durable_reconciliation_no_redispatch'
    case 'missing_precondition_or_auth': return 'save_wait_responsibility'
  }
}

/** 认领前提化（1:1 claimOn）：仅 pending 可认领 → claimEpoch+1；否则 null。 */
export function claimOn(rec) {
  if (rec?.state !== 'pending') return null
  return { ...rec, state: 'claimed', claimEpoch: rec.claimEpoch + 1 }
}

/** ACK 版本仲裁（1:1 ack）：仅当前 epoch 生效；旧 epoch → null（迟到拒绝）。 */
export function ack(rec, ackEpoch) {
  if (!Number.isSafeInteger(ackEpoch)) {
    throw new TypeError('workflow-execution: ackEpoch must be a safe integer')
  }
  if (ackEpoch !== rec?.claimEpoch) return null
  return { ...rec, state: 'acked' }
}

/** 租约超时（1:1 takeOverOnTimeout）：仅 claimed 可接管，epoch+1、状态不变。 */
export function takeOverOnTimeout(rec) {
  if (rec?.state !== 'claimed') return null
  return { ...rec, claimEpoch: rec.claimEpoch + 1 }
}

/**
 * CP1 失败登记意图（纯映射）：从 B-1 发现面/决策输出构造契约字段集合
 * （与 svc 侧 workflow_responsibility_records 列逐项一致；跨栈同一 JSON 契约）。
 * 不含任何 I/O；持久化由 svc 侧 responsibility_chain::register_failure 执行。
 */
export function toResponsibilityRegistration(attempt, decision) {
  if (!attempt || typeof attempt !== 'object') {
    throw new TypeError('workflow-execution: attempt projection is required')
  }
  if (decision?.action !== 'open_durable_reconciliation_no_redispatch') {
    throw new TypeError(`workflow-execution: registration only for durable reconciliation (got ${decision?.action})`)
  }
  return {
    workflowInstanceId: attempt.workflowInstanceId,
    nodeVisitId: attempt.nodeVisitId ?? null,
    dispatchIntentId: attempt.dispatchIntentId ?? null,
    attemptId: attempt.attemptId ?? null,
    generation: attempt.generation ?? 1,
    recoveryOwnerRole: 'domain_owner',
    waitReason: `delivery_failed:${attempt.reason ?? 'unknown'}`,
    effectEvidence: decision.evidence, // 恒 effect_unknown（契约分级）
    wakeEventId: null,
    wakeCondition: null,
    originalOpKey: `op:${attempt.nodeVisitId}:${attempt.dispatchIntentId}`, // 原任务键：严禁换键
    nextEligibleAt: null,
    detail: {
      registerResponsibility: true,
      eligibilityRollbackVia: 'original_dispatch_intent_id',
      keyConstraint: 'original_op_key_only',
      zeroNewPrompt: true,
    },
  }
}
