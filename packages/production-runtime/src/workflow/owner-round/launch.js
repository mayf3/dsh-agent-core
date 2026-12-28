/**
 * CTR-OF-004/005. A trusted installer in this process registers before
 * handing control to the launcher. The launcher never imports a provider
 * named by argv, an environment variable, a packet or a writable file.
 * No registration survives a restart. Keep the original objects so that
 * the runtime can observe revocation, including at the final Broker send.
 */
import { resolveTrustedWorkflowServiceConfig } from '../owner-assistance-followup.js'
import { canonicalUuid } from '../owner-assistance-followup-contract.js'
import { OWNER_FOLLOWUP_REQUIRED_CAPABILITIES } from '../owner-assistance-followup-acceptance.js'

let pending
let consumed = false

export function registerOwnerFollowupInstallation(installation) {
  if (consumed || pending !== undefined || !installation) throw new TypeError('Owner registration unavailable')
  pending = installation
}

export function takeOwnerFollowupInstallation() {
  if (consumed) throw new TypeError('Owner registration already consumed')
  consumed = true
  const installation = pending
  pending = undefined
  const env = process.env
  if (env.WORKFLOW_OWNER_FOLLOWUP_ENABLED?.trim().toLowerCase() !== 'true') return
  const service = resolveTrustedWorkflowServiceConfig(installation?.service)
  const principal = env.WORKFLOW_SERVICE_PRINCIPAL_ID ?? env.WORKFLOW_OWNER_FOLLOWUP_SERVICE_PRINCIPAL_ID
  const client = env.WORKFLOW_SERVICE_CLIENT_ID ?? env.WORKFLOW_OWNER_FOLLOWUP_SERVICE_CLIENT_ID
  if (!service.ok || service.config.servicePrincipalId !== principal?.trim()
    || service.config.serviceClientId !== client?.trim()) return
  const { channels } = installation
  if (!Array.isArray(channels) || channels.length === 0) return
  const owners = new Set()
  const agents = new Set()
  const ids = new Set()
  for (const channel of channels) {
    const binding = channel?.binding
    const owner = canonicalUuid(binding?.ownerPrincipalId)
    if (!owner || binding.enabled !== true || typeof binding.bindingId !== 'string'
      || !binding.bindingId || !binding.agentId
      || (binding.channelId !== undefined && binding.channelId !== binding.bindingId)
      || owners.has(owner) || agents.has(binding.agentId) || ids.has(binding.bindingId)
      || !Array.isArray(binding.capabilities)
      || !OWNER_FOLLOWUP_REQUIRED_CAPABILITIES.every(c => binding.capabilities.includes(c))) return
    owners.add(owner)
    agents.add(binding.agentId)
    ids.add(binding.bindingId)
  }
  // Installation and independent verifier checks run against the real
  // Broker in mountWorkflowCapabilityRuntime, never against a supplied IO.
  return installation
}
