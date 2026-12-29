// CTR-OF-005/008. Only a trusted parent may pre-register these functions.
// Never discover a writer, verifier or delegation from disk, argv or a packet.
import { boundIntake, boundDeadlineReads } from './provider.js'
import { custodyWriter } from './custody.js'
import { scopedReads } from './provider-routing.js'
import { isDeepStrictEqual } from 'node:util'
import { isRfc3339 } from '../owner-assistance-followup-contract.js'
import { resolveOwnerIntent } from '../../../../broker/src/transport/http.js'
import { resolveTrustedWorkflowServiceConfig } from '../owner-assistance-followup.js'
import {
  createOwnerFollowupIndependentRetestGate, normalizeRetestInstallerBinding,
  normalizeRetestCoordinates,
} from '../owner-assistance-followup-retest.js'

const denied = () => ({ ok: false, error: { code: 'owner_operation_not_installed' } })

// Only a definite refusal releases the cross-round write barrier.
const refusals = new Set(['invalid_arguments', 'not_domain_owner',
  'assistance_case_not_found_or_not_visible', 'assistance_status_conflict', 'workflow_state_version_conflict'])

function verifiedResponse(response, args, coordinates) {
  if (response?.ok === false && refusals.has(response.error?.code)) return response
  const result = response?.result
  if (response?.ok === true && result?.status === 'RESOLVED'
    && !Object.hasOwn(result, 'error') && !Object.hasOwn(result, 'ok')
    && result.assistanceCaseId === args.assistanceCaseId
    && result.workflowInstanceId === coordinates.workflowInstanceId
    && result.nodeVisitId === coordinates.nodeVisitId
    && result.workflowStateVersion === args.expectedWorkflowStateVersion + 1
    && Number.isSafeInteger(result.eventSequence) && result.eventSequence > 0
    && isRfc3339(result.createdAt)) return response
  // The runner persists UNKNOWN for transport failures and opaque bodies.
  return undefined
}

function register(channel, gateway, current) {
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
  const original = structuredClone(binding)
  const authorized = () => current() && channel.binding === binding && binding.enabled === true
    && isDeepStrictEqual(original, binding) && channel.ready === ready
    && channel.obtainReceipt === obtainReceipt && channel.trustedOriginalExecution === trustedOriginalExecution
    && channel.nextSuggestion === nextSuggestion && channel.reconcile === reconcile
    && isDeepStrictEqual(normalizeRetestInstallerBinding({ ...channel.verifier, proposerId: agentId }).binding, installerBinding)
  const readIntake = boundIntake(channel)
  const audit = boundDeadlineReads(channel)
  const prepareCustody = readIntake
    ? custodyWriter({ gateway, agentId, readIntake, authorized }) : undefined
  const read = operation => ({ assistanceCaseId }) => gateway.execute({
    capabilityId: 'workflow_assistance_read', operation, args: { assistanceCaseId },
  }, { agentId })
  return Object.freeze({
    agentId, ownerPrincipalId, bindingId, authorized, prepareCustody,
    deadlineReadOnly: Boolean(audit),
    stopAfterResolve: channel.stopAfterResolve === true,
    ready, get resumeOnReady() { return resumeOnReady === true && channel.resumeOnReady === true },
    nextSuggestion,
    async retestGate(context, reason) {
      if (audit) return denied()
      const bound = normalizeRetestCoordinates(context)
      if (!bound.ok || bound.coordinates.ownerPrincipalId !== ownerPrincipalId) return denied()
      // Bind both original-execution reads to this round, even if another
      // Owner case arrives while the independent receipt is being obtained.
      const coordinates = Object.freeze(bound.coordinates)
      const gate = createOwnerFollowupIndependentRetestGate({
        installerBinding, obtainReceipt,
        trustedOriginalExecution: () => trustedOriginalExecution(coordinates, reason),
      })
      const result = await gate.verify(context)
      if (!result.ok) return result
      // Kept only by the current consumer invocation. Never issued to the proposer.
      const { evidence } = result
      return { ...result, async prepareResolve(stillActive) {
        if (!authorized() || !(await gate.revalidate(context, evidence)).ok) return
        const maySend = () => stillActive() && authorized() && Date.now() >= Date.parse(evidence.checkedAt)
          && Date.now() < Date.parse(evidence.expiresAt)
        if (!maySend()) return
        return async (args, intent) => {
          if (!maySend() || args.assistanceCaseId !== coordinates.assistanceCaseId
            || args.expectedWorkflowStateVersion !== coordinates.expectedWorkflowStateVersion) return
          const reply = await resolveOwnerIntent(gateway, agentId, args, intent, maySend)
          return verifiedResponse(reply, args, coordinates)
        }
      } }
    },
    io: Object.freeze({
      ...(audit ? { readDetail: audit.readDetail, readDecisionRouting: denied } : channel.stopAfterResolve === true
        ? scopedReads(read('detail'), read('decision_routing'), authorized, prepareCustody && ownerPrincipalId)
        : { readDetail: read('detail'), readDecisionRouting: read('decision_routing') }),
      resolve: denied,
      reconcile,
      // The optional custody writer is available only through the durable
      // dispatch above, never through the ordinary I/O surface.
      readOwnerInbox: audit?.readOwnerInbox ?? denied, classify: denied, custody: denied, escalateToHuman: denied,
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
    consumers: Object.freeze(channels.map((channel, index) => register(channel, gateway,
      () => installation.channels === channels && channels[index] === channel
        && isDeepStrictEqual(resolveTrustedWorkflowServiceConfig(installation.service).config, trusted.config)))),
  })
}
