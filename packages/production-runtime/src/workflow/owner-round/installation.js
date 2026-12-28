// CTR-OF-005/008. Only a trusted parent may pre-register these functions.
// Never discover a writer, verifier or delegation from disk, argv or a packet.
import { resolveOwnerIntent } from '../../../../broker/src/transport/http.js'
import { resolveTrustedWorkflowServiceConfig } from '../owner-assistance-followup.js'
import {
  createOwnerFollowupIndependentRetestGate, normalizeRetestInstallerBinding,
  normalizeRetestCoordinates,
} from '../owner-assistance-followup-retest.js'

const denied = () => ({ ok: false, error: { code: 'owner_operation_not_installed' } })

function register(channel, gateway) {
  const { binding, ready, nextSuggestion, verifier, trustedOriginalExecution,
    obtainReceipt, reconcile, resumeOnReady } = channel
  const { agentId, ownerPrincipalId, bindingId } = binding
  if (!bindingId || ![ready, nextSuggestion, trustedOriginalExecution, obtainReceipt, reconcile]
    .every(fn => typeof fn === 'function')) throw new TypeError('incomplete Owner installation')
  const check = normalizeRetestInstallerBinding({ ...verifier, proposerId: agentId })
  if (!check.ok || check.binding.verifierId.toLowerCase() === ownerPrincipalId.toLowerCase()
    || trustedOriginalExecution === obtainReceipt || nextSuggestion === obtainReceipt) {
    throw new TypeError('independent Owner verifier required')
  }
  const installerBinding = Object.freeze(check.binding)
  const read = operation => ({ assistanceCaseId }) => gateway.execute({
    capabilityId: 'workflow_assistance_read', operation, args: { assistanceCaseId },
  }, { agentId })
  return Object.freeze({
    agentId, ownerPrincipalId, bindingId, ready, resumeOnReady: resumeOnReady === true,
    nextSuggestion,
    async retestGate(context) {
      const bound = normalizeRetestCoordinates(context)
      if (!bound.ok || bound.coordinates.ownerPrincipalId !== ownerPrincipalId) return denied()
      // Bind both original-execution reads to this round, even if another
      // Owner case arrives while the independent receipt is being obtained.
      const coordinates = Object.freeze(bound.coordinates)
      return createOwnerFollowupIndependentRetestGate({
        installerBinding, obtainReceipt,
        trustedOriginalExecution: () => trustedOriginalExecution(coordinates),
      }).verify(context)
    },
    io: Object.freeze({
      readDetail: read('detail'), readDecisionRouting: read('decision_routing'),
      resolve: (args, intent) => resolveOwnerIntent(gateway, agentId, args, intent),
      reconcile,
      // The minimal ordinary path has no classification, custody, inbox
      // scan, personal escalation or business-execution capability.
      readOwnerInbox: denied, classify: denied, custody: denied, escalateToHuman: denied,
    }),
  })
}

export function installOrdinaryOwnerFollowup(installation, gateway) {
  const { service, channels } = installation
  const trusted = resolveTrustedWorkflowServiceConfig(service)
  if (!trusted.ok || typeof gateway?.execute !== 'function'
    || !Array.isArray(channels) || channels.length === 0) {
    throw new TypeError('incomplete Owner installation')
  }
  return Object.freeze({
    ...trusted.config,
    // Enabling the channel still requires the existing explicit host flag.
    ownerChannels: Object.freeze(channels.map(channel => channel.binding)),
    consumers: Object.freeze(channels.map(channel => register(channel, gateway))),
  })
}
