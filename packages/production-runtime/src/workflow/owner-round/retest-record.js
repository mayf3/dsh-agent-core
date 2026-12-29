// CTR-OF-008. Check a protected observation from the appointed inspector.
// A digest gives a stable reference. It cannot authenticate the issuer.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { ATTEMPT_ID_RE } from '../../../../workflow-execution/src/attempt-identity.js'
import { isCanonicalUuid, isRfc3339 } from '../owner-assistance-followup-contract.js'

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const exact = (obj, keys) => obj && same(Object.keys(obj).sort(), keys.split(' ').sort())
const requireFact = ok => {
  if (!ok) throw new Error('independent observation incomplete or stale')
}
function instant(value) {
  requireFact(typeof value === 'string' && isRfc3339(value))
  return Date.parse(value)
}

function checkFacts({ binding, scope, verifier, service }, facts, now) {
  requireFact(exact(facts, 'origin coordinates attempt domainId definitionKey nodeKey worker createdAt deadlineAt observedAt custodyAccepted'))
  const { origin: o, coordinates: c, attempt: a } = facts
  requireFact(exact(o, 'commandType systemCommandId requestCommandId assistanceCaseId requestedByPrincipalId')
    && exact(c, 'workflowInstanceId nodeVisitId assistanceCaseId ownerPrincipalId round requestCommandId decisionCohort expectedWorkflowStateVersion decisionRevision decisionRevisionAbsent')
    && exact(a, 'originalOperationRef attemptRef'))
  const created = instant(facts.createdAt)
  const observed = instant(facts.observedAt)
  const deadline = instant(facts.deadlineAt)
  requireFact(created >= scope.validFromMs && created <= observed && observed <= now && now - observed < 60_000
    && now < deadline && deadline - created <= 3_600_000 && now < scope.expiresAtMs)
  requireFact(facts.domainId === scope.domainId && facts.definitionKey === scope.definitionKey
    && facts.nodeKey === scope.nodeKey && facts.custodyAccepted === true && c.decisionCohort === 'MANAGED'
    && c.decisionRevisionAbsent === false && Number.isSafeInteger(c.decisionRevision) && c.decisionRevision >= 1
    && Number.isSafeInteger(c.expectedWorkflowStateVersion) && c.expectedWorkflowStateVersion >= 2
    && [1, 2].includes(c.round) && c.ownerPrincipalId === binding.ownerPrincipalId
    && c.assistanceCaseId === o.assistanceCaseId && c.requestCommandId === o.requestCommandId
    && o.commandType === 'SYSTEM_EXECUTION_ESCALATION' && o.requestedByPrincipalId === scope.escalationPrincipalId
    && new Set([o.requestCommandId, o.systemCommandId, a.originalOperationRef]).size === 3)
  requireFact([c.workflowInstanceId, c.nodeVisitId, c.assistanceCaseId, c.ownerPrincipalId, c.requestCommandId,
    o.systemCommandId, o.requestedByPrincipalId, a.originalOperationRef, facts.worker, facts.domainId].every(isCanonicalUuid)
    && typeof a.attemptRef === 'string' && ATTEMPT_ID_RE.test(a.attemptRef)
    && facts.worker !== c.ownerPrincipalId && facts.worker !== o.requestedByPrincipalId)
  const participants = [binding.agentId, binding.ownerPrincipalId, scope.escalationPrincipalId,
    facts.worker, service.servicePrincipalId].map(id => id.toLowerCase())
  requireFact(!participants.includes(verifier.verifierId.toLowerCase()))
  return { created, observed, deadline }
}

// This is deliberately narrower than the general retest gate: only measured
// clearance with complete no-effect coverage can resume a technical review.
export function verifyRetestRecord(approval, facts, observation, now) {
  const { created, observed, deadline } = checkFacts(approval, facts, now)
  const { scope, binding, verifier } = approval
  requireFact(exact(observation, 'definitionVersionId bindingId verifier coordinates originalExecution checkedAt failure retest effects'))
  const { coordinates, originalExecution, failure, retest, effects, checkedAt } = observation
  requireFact(observation.definitionVersionId === scope.definitionVersionId && observation.bindingId === binding.bindingId && same(observation.verifier, verifier)
    && same(coordinates, facts.coordinates) && same(originalExecution, { ...facts.attempt, termination: 'TERMINATED' }))
  for (const r of [failure, retest, effects]) {
    requireFact(r.operation === facts.attempt.originalOperationRef && r.worker === facts.worker
      && r.attemptRef === facts.attempt.attemptRef && hash(r.recordHash))
  }
  for (const p of [failure, retest]) {
    requireFact(exact(p, 'attemptRef operation worker measuredAt recordHash probeHash result readOnly')
      && p.readOnly === true && hash(p.probeHash))
  }
  requireFact(failure.result === 'BLOCKED' && retest.result === 'CLEARED'
    && failure.probeHash === scope.probeHash && failure.probeHash === retest.probeHash
    && new Set([failure.recordHash, retest.recordHash, effects.recordHash, retest.probeHash]).size === 4)
  requireFact(exact(effects, 'attemptRef operation worker measuredAt recordHash coverage outcome unresolved')
    && effects.coverage === 'ALL_ATTEMPTS_AND_EXTERNAL_EFFECTS' && effects.unresolved === 0 && effects.outcome === 'NO_EFFECT')
  const before = instant(failure.measuredAt)
  const after = instant(retest.measuredAt)
  const accounted = instant(effects.measuredAt)
  const checked = instant(checkedAt)
  requireFact(before >= scope.validFromMs && before <= created && created <= after && before < after
    && after <= accounted && accounted <= checked && checked <= observed)
  const expiry = Math.min(observed + 60_000, after + 90_000, deadline, scope.expiresAtMs)
  requireFact(now < expiry)
  return {
    kind: 'owner-followup-independent-retest-receipt', version: 1, origin: facts.origin, verifier, coordinates,
    originalExecution, receiptRef: 'independent:' + digest({ facts, observation }),
    effectFact: { kind: 'NO_EFFECT', independent: true, evidenceRef: 'sha256:' + effects.recordHash },
    businessEffectReplayed: false, blockerCleared: true,
    checkedAt: new Date(checked).toISOString(), expiresAt: new Date(expiry).toISOString(),
  }
}
