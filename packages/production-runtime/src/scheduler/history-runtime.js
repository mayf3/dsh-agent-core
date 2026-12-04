import { HistoryStore } from '../../../scheduler/src/index.js'
import { createJwksTokenVerifier } from '../../../product-api/src/scheduler-auth.js'

/**
 * Wire the Scheduler history store and inbound token verifier into the shared
 * runtime context. Both services are provided before Scheduler construction;
 * product-api resolves them at request time because it mounts earlier.
 */
export async function mountSchedulerHistoryRuntime({ ctx, layout, schedulerAuth, env = process.env, log }) {
  const history = new HistoryStore({
    dir: layout.historyDir,
    log: { warn: (...args) => log.warn('[scheduler-history]', ...args) },
  })
  await history.ensureLoaded()
  ctx.provide('schedulerHistory', history)

  // AGENT_CORE_SCHEDULER_RUN_HISTORY_V1 R8 gate seam, live WEC parity: the
  // verifier exists only when the full auth triple is configured. Partial
  // config stays unconfigured (null = the product-api gate 401s every
  // scheduler request, fail-closed) instead of throwing here at mount.
  const jwksUrl = schedulerAuth?.jwksUrl ?? env.SCHEDULER_AUTH_JWKS_URL
  const issuer = schedulerAuth?.issuer ?? env.SCHEDULER_AUTH_ISSUER
  const audience = schedulerAuth?.audience ?? env.SCHEDULER_AUTH_AUDIENCE
  ctx.provide('schedulerTokenVerifier', jwksUrl && issuer && audience
    ? createJwksTokenVerifier({
        jwksUrl,
        issuer,
        audience,
        log: { warn: (...args) => log.warn('[scheduler-auth]', ...args) },
      })
    : null)
  // WPBC-L3A T4 通道对齐：workflow-execution 路由（kicks/traces/owner-assistance-
  // wakes/attention）使用独立可配置观众——现网机读身份（svc-workflow 的 wake/
  // kick 客户端）只能铸造 aud=svc-workflow 的 workflow.execute JWT；该 seam
  // 让这组路由按 WORKFLOW_EXECUTION_AUTH_AUDIENCE 校验（未配置时回退 scheduler
  // 观众，保持既有行为）。/scheduler/* 契约路由不受影响。
  const weAudience = env.WORKFLOW_EXECUTION_AUTH_AUDIENCE ?? audience
  ctx.provide('workflowExecutionTokenVerifier', jwksUrl && issuer && weAudience
    ? createJwksTokenVerifier({
        jwksUrl,
        issuer,
        audience: weAudience,
        log: { warn: (...args) => log.warn('[workflow-execution-auth]', ...args) },
      })
    : null)
  // WPBC-UNFENCE ①A：admin turn-abandonment 入口的独立可配置观众
  // （ADMIN_TURN_ABANDONMENT_AUTH_AUDIENCE；现网部署为 svc-workflow——该观众
  // 的 RS256 token 是今天即可铸造的现网机读身份，authsvc 本身零改动）。
  // 未配置 → null → product-api 挂载点回退 schedulerTokenVerifier，保持
  // AGENT_PROCESS_ADMIN_TURN_ABANDONMENT_V1 既有行为不变。
  const adminAudience = typeof env.ADMIN_TURN_ABANDONMENT_AUTH_AUDIENCE === 'string'
    ? env.ADMIN_TURN_ABANDONMENT_AUTH_AUDIENCE.trim()
    : undefined
  ctx.provide('adminTurnAbandonmentTokenVerifier', adminAudience && jwksUrl && issuer
    ? createJwksTokenVerifier({
        jwksUrl,
        issuer,
        audience: adminAudience,
        log: { warn: (...args) => log.warn('[admin-abandonment-auth]', ...args) },
      })
    : null)
  return history
}
