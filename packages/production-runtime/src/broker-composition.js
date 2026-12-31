/**
 * @agent-core/production-runtime/src/broker-composition.js — the gateway
 * broker mount (DSH_AGENT_CORE_MODULARITY_PHASE_A_V1): composition owns the
 * LOCAL capability provider enumeration; the broker stays generic and
 * learns no business service names. The resolver is consultED at EXECUTE
 * time (sibling composition rows load concurrently; reading them here at
 * APPLY time would race), so the returned map is rebuilt per call.
 */

import { statSync } from 'node:fs'
import { createT3OracleGuard } from '../../broker/src/capabilities/workflow/t3-oracle-guard.js'
import { apply as applyBroker } from '../../broker/src/index.js'
import { mountWorkflowDelegation } from './workflow/delegation-runtime.js'

/**
 * Mount the trusted gateway broker and inject every composition-provided
 * LOCAL provider through the broker's generic `resolveLocalHandlers` seam.
 *
 * @param {object} deps
 * @param {object} deps.ctx - cordis context (provider services are read at
 *   execute time through ctx.get).
 * @param {string} deps.credentialsFile - 505-private credential store path.
 * @param {string} deps.authServiceOrigin - auth-service token endpoint.
 * @param {({capabilityId:string, operation:string, agentId:string, code:string}) => void} [deps.auditDenial]
 *   optional L0 denial evidence hook (agent-session messaging R12).
 * @returns {object} the broker plugin apply() result ({ mode, gateway }).
 */
function buildT3GuardFromEnv() {
  const bin = process.env.T7_ORACLE_BIN
  if (!bin || bin.trim() === '') {
    console.log('[t3-guard] T7_ORACLE_BIN not configured — client-side T7 guard not mounted (server-side guard remains authoritative)')
    return undefined
  }
  try {
    const stat = statSync(bin)
    if (!stat.isFile() || !(stat.mode & 0o111)) {
      console.warn(`[t3-guard] T7_ORACLE_BIN is not an executable file (${bin}) — client-side T7 guard not mounted`)
      return undefined
    }
  } catch {
    console.warn(`[t3-guard] T7_ORACLE_BIN missing (${bin}) — client-side T7 guard not mounted`)
    return undefined
  }
  const kMax = Number(process.env.T7_K_MAX ?? 5)
  const timeoutMs = Number(process.env.T7_ORACLE_TIMEOUT_MS ?? 5000)
  console.log(`[t3-guard] client-side T7 guard mounted (bin=${bin}, kMax=${kMax}, timeoutMs=${timeoutMs})`)
  return createT3OracleGuard({
    oracleBin: bin, kMax, timeoutMs,
    log: (msg) => console.log(`[broker-gateway] ${msg}`),
  })
}

export function mountBrokerGateway({ ctx, credentialsFile, authServiceOrigin, auditDenial, workflowDelegation }) {
  // WPBC-T7：Lean oracle 双端硬锁的客户端守卫（T7_ORACLE_BIN 注入；
  // 未配置时守卫不挂载 —— svc-workflow 的权威 T7 裁判仍然兜底）。
  const t3Guard = buildT3GuardFromEnv()
  return applyBroker(ctx, {
    mode: 'gateway',
    credentialsFile,
    authServiceOrigin,
    t3Guard,
    workflowReadGuard: mountWorkflowDelegation(ctx, workflowDelegation),
    resolveWorkflowCommand: input => ctx.get('workflowExecutionAccess')?.commandPosition(input),
    resolveWorkflowProvenance: (trustedContext) => ctx.get('workflowExecutionContextAccess')?.resolveWorkflowProvenance(trustedContext),
    ...(auditDenial === undefined ? {} : { auditDenial }),
    resolveLocalHandlers: () => ({
      ...(ctx.get('agentDefinitionAccess')?.handlers ?? {}),
      ...(ctx.get('agentOnboardingAccess')?.handlers ?? {}),
      ...(ctx.get('selfServiceSchedulerAccess')?.handlers ?? {}),
      ...(ctx.get('selfOpsAccess')?.handlers ?? {}),
      ...(ctx.get('agentSessionMessagingAccess')?.handlers ?? {}),
      ...(ctx.get('agentPrincipalResolutionAccess')?.handlers ?? {}),
      ...(ctx.get('agentPrincipalReverseResolutionAccess')?.handlers ?? {}),
      ...(ctx.get('agentDirectoryAccess')?.handlers ?? {}),
      ...(ctx.get('workflowHumanPrincipalProjectionAccess')?.handlers ?? {}),
      ...(ctx.get('executionHistoryAccess')?.handlers ?? {}),
      // FIXED_OPERATION_V1: deterministic, registry-pinned LOCAL operations.
      // Resolved at EXECUTE time like every other composition-owned provider.
      ...(ctx.get('fixedOperationAccess')?.handlers ?? {}),
      ...(ctx.get('workflowProgressAccess')?.handlers ?? {}),
      // DEVELOPMENT_EXECUTION_SURFACE_V1: the shared local coding-executor
      // capability (system-owned state; backend-abstracted). Composition-
      // owned enumeration per Phase A — resolved at EXECUTE time like every
      // other LOCAL provider here.
      ...(ctx.get('developmentExecutionAccess')?.handlers ?? {}),
    }),
  })
}
