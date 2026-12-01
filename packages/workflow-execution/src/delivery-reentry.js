/**
 * WPB-B1（阶段 1.2）纯决策核：delivery_failed 重入发现与分类。
 *
 * 合同锚定（lower-bound-v1/contracts/wpb-cross-stack-data-contract-v1.json）：
 *   - delivered 字段边界规则 1：delivered 仅 run_delivered 持有；delivery_failed 恒 None；
 *   - 规则 3：缺 delivered 的 NEEDS_REVIEW 不得进入 stale-settle 探测路径——只允许
 *     责任登记 + eligibility 回卷（经原 dispatch_intent_id 与原 operation_key）；
 *   - effect_evidence 分级：delivery_failed 未经「未执行」证明 → 一律 effect_unknown
 *     → 动作恒为 open_durable_reconciliation_no_redispatch（严禁换键重发）。
 * Lean 镜像（LowerBound/WpbResponsibility.lean）：I3/N1 镜像——本模块对任何输入
 * 永不产出 redispatch（`redispatch_only_proven` 的 B-1 镜像守卫）。
 *
 * 本模块零 I/O：输入纯 attempt 投影数组，输出纯决策；副作用（责任登记写回、
 * eligibility 回卷、审计）由 B-2 责任链消费方执行。
 */

/** delivery_failed 重入候选的纯过滤器（候选基线上四条恢复环的过滤器全部排除
 *  该形态——本过滤器是它们进入责任链的唯一合法发现面）。 */
export function deliveryFailedReentryCandidates(attempts, minAgeMs, nowMs) {
  if (!Number.isInteger(minAgeMs) || minAgeMs < 0) {
    throw new TypeError('workflow-execution: deliveryFailedReentryCandidates requires a non-negative integer minAgeMs')
  }
  if (!Number.isInteger(nowMs)) {
    throw new TypeError('workflow-execution: deliveryFailedReentryCandidates requires an integer nowMs')
  }
  // 注意：owner_assistance_resolved 重试来源的 delivery_failed 形态**不得排除**——
  // 契约 rule2 对此类无例外（复审 BLK-B1：该可达形态在既有四条环中同样静默滞留，
  // 本发现面是它进入责任链的唯一合法通道）。
  return attempts.filter(attempt => attempt.state === 'NEEDS_REVIEW'
    && attempt.phase === 'delivery_failed'
    && attempt.delivered === undefined
    && Number.isInteger(attempt.createdAtMs)
    && nowMs - attempt.createdAtMs >= minAgeMs)
}

/**
 * 纯决策：delivery_failed 重入候选的责任链动作。
 * 恒为 open_durable_reconciliation_no_redispatch（effect_unknown 分级——写调用
 * 已进入、回执不可证，绝不允许倒推为未执行而自动重发）；detail 携带 B-2 责任链
 * 消费所需的登记/回卷约束。形状不符（非 delivery_failed 重入候选）→ {action:'none'}。
 */
export function decideDeliveryReentry(attempt) {
  if (attempt === null || typeof attempt !== 'object' || Array.isArray(attempt)) {
    return { action: 'none' }
  }
  if (!(attempt.state === 'NEEDS_REVIEW' && attempt.phase === 'delivery_failed'
    && attempt.delivered === undefined)) {
    return { action: 'none' }
  }
  return {
    action: 'open_durable_reconciliation_no_redispatch',
    evidence: 'effect_unknown',
    detail: {
      registerResponsibility: true,
      eligibilityRollbackVia: 'original_dispatch_intent_id',
      keyConstraint: 'original_op_key_only',
      zeroNewPrompt: true,
    },
  }
}
