import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { inquiryWindow } from '../../../../agent-router/src/reconciliation/inquiry.js'
import { resolveTrustedNativeToolPolicy } from '../../../../agent-provisioning/src/trusted-native-tool-policy.js'
import { mountOwnerInquiry } from '../../../../product-api/src/owner-inquiry/runtime.js'
import { validateProviderEnv } from '../../identity/provider-environment.js'
import { CHATGPT_SUBSCRIPTION_V1 as subscriptionProfile, canonicalOpenAICodexCredentialFileFor,
  deploymentRootOfAgentHome } from '../../../../agent-provisioning/src/shared-codex.js'
import { canLaunch, runRestricted } from './generation.js'

const refuse = () => { throw new Error('Owner inquiry prerequisites changed') }

export function composeInquiryWindow(layout, harness, log) {
  // An unverified process exit stays fenced even when new dispatch is disabled.
  return inquiryWindow(join(layout.controlDir, 'owner-inquiry-active'), !!harness, log)
}

export function inquiryExecutor({ ctx, workspaceBootstrap, resolveProcessConfig, harness, gate },
  launch = runRestricted, available = canLaunch) {
  async function principal({ agentId, principalId }) {
    const provider = ctx.get('agentPrincipalReverseResolutionAccess')
    const operation = provider?.handlers?.agent_resolve_principal_by_agent
    const reply = await operation?.resolve({ agentId }, { callerAgentId: agentId })
    if (!principalId || reply?.ok !== true || reply.result?.agentId !== agentId ||
      reply.result.principalId !== principalId) refuse()
  }

  function snapshot({ agentId, policyDigest }) {
    const policy = resolveTrustedNativeToolPolicy({
      version: 1, agentId, mode: 'native-allowlist', allowedCalls: [], policyDigest,
    }, agentId)
    const { provider, model, providerEnv, subscription } = resolveProcessConfig(agentId)
    if (provider !== 'openai-codex' || model !== 'gpt-5.6-luna' ||
        subscription?.plugin !== subscriptionProfile.plugin || subscription.pluginVersion !== subscriptionProfile.pluginVersion ||
        subscription.sourceCommit !== subscriptionProfile.sourceCommit || !/^[a-f0-9]{64}$/.test(subscription.artifactSha256) ||
        subscription.artifactSha256 !== (subscription.artifactBinding?.artifactSha256 ?? subscriptionProfile.artifactSha256)) refuse()
    const home = workspaceBootstrap.resolveDshHome(agentId)
    const workspace = workspaceBootstrap.resolveWorkspace(agentId)
    if (subscription.credentialFile !== canonicalOpenAICodexCredentialFileFor(deploymentRootOfAgentHome(home))) refuse()
    const target = { agentId, policy, home, workspace, harness, provider, model,
      artifactSha256: subscription.artifactSha256, packageArtifact: subscription.packageArtifact,
      providerEnv: providerEnv === undefined ? {} : validateProviderEnv(providerEnv) }
    if (!available(target)) refuse()
    return target
  }

  return {
    async ready(target) {
      try {
        if (!gate.idle(target.agentId)) return false
        snapshot(target)
        await principal(target)
        return gate.idle(target.agentId)
      } catch { return false }
    },
    async execute(target) {
      const { agentId, requestId, policyDigest, expiresAt, message } = target
      await principal(target)
      const initial = snapshot(target)
      const checkConfiguration = () => {
        if (JSON.stringify(snapshot(target)) !== JSON.stringify(initial)) refuse()
      }
      const result = await gate.exclusive(agentId, async (verify, restore) => {
        let uncertain = false
        try {
          verify()
          if (Date.now() >= expiresAt || target.claim() !== true) refuse()
          const sessionId = 'owner-inquiry-' + randomUUID().replaceAll('-', '')
          const receipt = await launch({ ...initial, expiresAt, sessionId, message }, async () => {
            await principal(target)
            verify()
            checkConfiguration()
            if (Date.now() >= expiresAt || target.assertAuthorized() !== true) refuse()
          })
          if (receipt.sessionId !== sessionId) refuse()
          return receipt
        } catch (error) {
          uncertain = error?.exitUnverified === true
          throw error
        } finally {
          if (!uncertain) {
            checkConfiguration()
            restore()
          }
        }
      })
      return { ...result, agentId, requestId, policyDigest, restored: true }
    },
  }
}

export function installOwnerInquiry(options) {
  const { ctx, layout, definition, harness } = options
  if (!harness) return
  mountOwnerInquiry(ctx, {
    configFile: join(layout.controlDir, 'owner-inquiry-auth', 'authorization.json'),
    storeDir: join(layout.controlDir, 'owner-inquiry-store'),
    executor: inquiryExecutor(options), definition,
  })
}
