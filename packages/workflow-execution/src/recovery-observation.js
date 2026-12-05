import { workflowEffectId } from './effect-identity.js'

const SHA256 = /^[a-f0-9]{64}$/
const ID = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,159}$/
const OBSERVATION_FIELDS = [
  'domain', 'instance', 'visit', 'fact', 'generation', 'operationKey', 'payloadHash', 'sourceRef',
]

export function matchesRecoveryObservation(observation, attempt) {
  return attempt !== undefined
    && observation !== null && typeof observation === 'object'
    && Object.keys(observation).length === OBSERVATION_FIELDS.length
    && OBSERVATION_FIELDS.every((field) => Object.hasOwn(observation, field))
    && typeof observation.domain === 'string' && ID.test(observation.domain)
    && observation.instance === attempt.workflowInstanceId
    && observation.visit === attempt.nodeVisitId
    && observation.fact === attempt.attemptId
    && observation.generation === attempt.generation
    && observation.operationKey === workflowEffectId(attempt)
    && typeof observation.payloadHash === 'string' && SHA256.test(observation.payloadHash)
    && observation.sourceRef === `workflow-attempt:${attempt.dispatchIntentId}:${attempt.attemptId}`
}
