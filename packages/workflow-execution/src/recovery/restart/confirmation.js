import { UUID_RE } from '../../attempt-identity.js'
import { bindCaseConfirmation } from '../case-confirmation.js'
import { isTarget } from '../admission-evidence.js'
import { hasAdmission } from './admission.js'

const uuid = x => typeof x === 'string' && x === x.toLowerCase() && UUID_RE.test(x)
const opening = ['workflowInstanceId', 'nodeVisitId', 'dispatchIntentId', 'attemptCount', 'lastAttemptId', 'reason']
const projection = [...opening, 'idempotencyKey', 'assistanceCaseId', 'requestedByPrincipalId',
  'ownerPrincipalId', 'workflowStateVersion', 'eventSequence']

// Key equality with the credential-bound slot is enforced inside Broker.
// Recheck the closed projection before combining it with local policy.
function matches(e, payload, version) {
  return !!e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length === projection.length
    && projection.every(k => Object.hasOwn(e, k)) && opening.every(k => e[k] === payload[k])
    && e.reason === 'ATTEMPTS_EXHAUSTED' && typeof e.idempotencyKey === 'string'
    && /^[0-9a-f]{64}$/.test(e.idempotencyKey) && uuid(e.assistanceCaseId)
    && uuid(e.requestedByPrincipalId) && uuid(e.ownerPrincipalId)
    && Number.isSafeInteger(version) && version > 0
    && e.workflowStateVersion === version && e.eventSequence === version
}

// This path has no command or send port. An eligible source is only
// permission to look, never permission to replay a lost command.
export function createReceiptRecovery({ poller, read, resolve, lookup, router, initialWakeDigest }) {
  if (!isTarget(poller) || typeof lookup !== 'function') return
  return async (payload, version, ready) => {
    if (!ready()) return
    const result = await lookup(poller, payload)
    if (!ready() || result?.ok !== true || !matches(result.evidence, payload, version)) return
    const receipt = Object.freeze({ ...result.evidence })
    const { assistanceCaseId, ownerPrincipalId } = receipt
    let owner
    const sameOwner = async () => {
      if (!ready()) return false
      const binding = await resolve(ownerPrincipalId)
      if (!ready() || binding?.ok !== true || binding.result?.principalId !== ownerPrincipalId
        || !isTarget(binding.result.agentId)) return false
      owner ??= binding.result.agentId
      return owner === binding.result.agentId
    }
    const confirmation = bindCaseConfirmation({
      payload, receipt, poller, resolve: id => ready() ? resolve(id) : undefined,
      read: async (agent, id) => {
        if (owner !== agent || id !== assistanceCaseId || !await sameOwner() || !ready()) return
        const view = await read(agent, id)
        const d = view?.result
        if (!ready() || d?.requestedByPrincipalId !== receipt.requestedByPrincipalId || !uuid(d.requestCommandId)
          || Object.keys(d.request?.supportingPayload ?? {}).length !== 5) return
        return view
      },
      notify: async verify => {
        const expected = handle => initialWakeDigest({ handle, agentId: owner, poller, assistanceCaseId, payload })
        if (!await sameOwner() || !await verify(owner)
          || !await hasAdmission(router, assistanceCaseId, owner, expected, ready)) return
        return { ok: true, assistanceCaseId, ownerPrincipalId, ownerAgentId: owner,
          requestId: 'wfassist-' + assistanceCaseId }
      },
    })
    return { receipt, confirmation }
  }
}
