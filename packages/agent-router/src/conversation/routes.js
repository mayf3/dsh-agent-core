import { dirname, join } from 'node:path'
import { createRouteChainExecutor } from '../route-chain.js'
import { createProductSurfaceConversation } from './surface.js'
import { createIngressDelivery } from '../ingress-delivery.js'
import { maybeRolloverStaleMain } from '../main-session-reset.js'
import { createWebsiteInquiryAdmission } from '../process/website-inquiry-admission.js'

// Assemble all routes before exposing any callback. The inquiry window
// observes ingress and the unified chain, including product surface work.
export function composeRoutes({
  cfg, log, registry, recoveryFile, storeFile, resolveCallerWaitMs, reconciliationStore,
  feishu, workspaceBootstrap, store, bindingResolution, agentDefinition, authenticatedIngressOpts,
  admitDelivery,
}) {
  // AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_IMPL_V2 CTR-I2-005. Ingress, Delivery
  // and scheduler share an immutable chain. Missing overrides preserve the
  // legacy single route. The CTR-I2-015 canary defaults off.
  const routeChain = createRouteChainExecutor({
    inquiryWindow: cfg.inquiryWindow,
    log,
    ensureRunningForRoute: registry.ensureRunningForRoute,
    deadLetterDirectory: join(dirname(recoveryFile ?? storeFile), 'delivery-dead-letters'),
    resolveRouteChain: typeof cfg.resolveRouteChain === 'function' ? cfg.resolveRouteChain : undefined,
    resolveTurnDeadlineMs: agentId => resolveCallerWaitMs(agentId),
    ...(typeof cfg.canaryRuntimeRoot === 'string' && cfg.canaryRuntimeRoot !== ''
      ? { canaryRuntimeRoot: cfg.canaryRuntimeRoot }
      : {}),
  })
  try { reconciliationStore.assertBusinessAdmissionReady() } catch (error) {
    routeChain.recordBlockedDelivery(error, { agentId: null,
      reason: reconciliationStore.businessAdmissionStatus().reason })
  }
  const ingressDelivery = createIngressDelivery({
    log,
    feishu,
    workspaceBootstrap,
    store,
    reconciliationStore,
    routeChain,
    resolveAgentRef: bindingResolution.resolveAgentRef,
    resolveAgentById: (agentId) => agentDefinition.getAgent(agentId),
    resolveChannelConversation: bindingResolution.resolveChannelConversation,
    resolveEffectiveWorkspace: bindingResolution.resolveEffectiveWorkspace,
    takeDeliveryWitness: cfg.takeDeliveryWitness,
    registerAuthenticatedIngress: (opts, correlation) => authenticatedIngressOpts.set(opts, correlation),
    reportRecoveryIngressFailure: cfg.reportRecoveryIngressFailure,
    resolveCallerWaitMs,
    maybeRolloverStaleMain: async agentId => {
      const agent = agentDefinition.getAgent(agentId)
      if (agent?.mainSessionReset?.mode !== 'daily') return
      // An empty slot after restart cannot prove the previous writer exited.
      if (reconciliationStore.stuckFenceWithoutDurableExitEvidenceForAgent(agentId)) return
      await maybeRolloverStaleMain({
        agent, registry, log, agentHomeDir: workspaceBootstrap.resolveDshHome(agentId),
      })
    },
    admitDelivery,
  })

  cfg.inquiryWindow?.track(routeChain, ingressDelivery)
  const product = createProductSurfaceConversation({
    sourceDirectory: cfg.conversationSourceDir, bindingResolution, definition: agentDefinition,
    reconciliationStore, routeChain, workspaceBootstrap,
  })
  const admitWebsiteInquiry = createWebsiteInquiryAdmission({
    routeChain, reconciliationStore, workspaceBootstrap, definition: agentDefinition, store,
  })
  return { routeChain, ingressDelivery, product, admitWebsiteInquiry }
}
