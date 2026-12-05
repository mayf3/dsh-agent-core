/**
 * WPB-B1（阶段 1.2）纯决策核：delivery_failed 重入发现与分类。
 *
 * 合同锚定（lower-bound-v1/contracts/wpb-cross-stack-data-contract-v1.json）：
 *   - delivered 字段边界规则 1：delivered 仅 run_delivered 持有；delivery_failed 恒 None；
 *   - 规则 3：缺 delivered 的 NEEDS_REVIEW 不得进入 stale-settle 探测路径——只允许
 *     责任登记 + eligibility 回卷（经原 dispatch_intent_id 与原 operation_key）；
 *   - effect_evidence 分级：delivery_failed 未经「未执行」证明 → effect_unknown
 *     → open_durable_reconciliation_no_redispatch（严禁换键重发）；
 *     WPBC-L3A T1 起：截点前拒单（TURN_FENCED / RECOVERY_STARTUP_BLOCKED /
 *     credential_unavailable）经白名单证明 → trusted_not_executed，引擎在
 *     admission 路径完成有界回卷重派（同一 attempt、同一 op-key、至多 N 次），
 *     额度耗尽后停车且不登记 B-2 责任行。
 * Lean 镜像（LowerBound/WpbResponsibility.lean）：I3/N1 镜像——除上述封闭白名单外，
 * 本模块对任何输入永不产出 redispatch（`redispatch_only_proven` 的 B-1 镜像守卫）。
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
 * WPBC-L3A T1：截点前拒单的「确定未执行」分级（trusted_not_executed）。
 *
 * 仅当拒绝发生在 turn 启动的因果截点之前、由构造函数证明「未写任何 prompt、
 * 未进入 Router 执行」时才可倒推为未执行。封闭白名单（其余一律 effect_unknown）：
 *   - AGENT_PROCESS_TURN_FENCED：admission fence / outcome_unknown 围栏拒绝排队 turn，
 *     在 turn-execution 启动前 rejectQueuedTurns（零副作用）；
 *   - AGENT_PROCESS_RECOVERY_STARTUP_BLOCKED：恢复启动封锁，未进入执行；
 *   - credential_unavailable：机读凭据缺失，capability 层在调用前抛出。
 * 一切写后失联（deadline/timeout/transport/prompt-write 失败）保持 effect_unknown。
 */
const TRUSTED_NOT_EXECUTED_REJECTIONS = new Set([
  'AGENT_PROCESS_TURN_FENCED',
  'AGENT_PROCESS_RECOVERY_STARTUP_BLOCKED',
  'credential_unavailable',
])

const REJECTION_PREFIX = 'delivery_rejected:'

/** 纯函数：attempt 投影 → 'trusted_not_executed' | 'effect_unknown'。 */
export function classifyDeliveryFailure(attempt) {
  if (attempt === null || typeof attempt !== 'object' || Array.isArray(attempt)) return 'effect_unknown'
  if (attempt.phase !== 'delivery_failed' || typeof attempt.reason !== 'string') return 'effect_unknown'
  if (!attempt.reason.startsWith(REJECTION_PREFIX)) return 'effect_unknown'
  const code = attempt.reason.slice(REJECTION_PREFIX.length).split(':', 1)[0]
  return TRUSTED_NOT_EXECUTED_REJECTIONS.has(code) ? 'trusted_not_executed' : 'effect_unknown'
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
  // WPBC-L3A T1：截点前拒单（trusted_not_executed）已在引擎 admission 路径
  // 完成有界回卷重派；走到这里 = 回卷额度耗尽，不得污染 B-2 责任表
  // （registerResponsibility:false），也不得再倒推重发。
  if (classifyDeliveryFailure(attempt) === 'trusted_not_executed') {
    return {
      action: 'trusted_not_executed_rewind_exhausted',
      evidence: 'trusted_not_executed',
      detail: {
        registerResponsibility: false,
        eligibilityRollbackVia: null,
        keyConstraint: 'original_op_key_only',
        zeroNewPrompt: true,
        boundedRewindExhausted: true,
      },
    }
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
