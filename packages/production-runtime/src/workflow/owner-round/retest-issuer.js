// Inspector-side adapter. Outside Core the appointed verifier measures the
// original read-only probe and collects all dispatch and effect receipts.
// An agent cannot choose a command, provide credentials or mint a result.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { attemptIdFor } from '../../../../workflow-execution/src/attempt-identity.js'
import { isCanonicalUuid, isRfc3339 } from '../owner-assistance-followup-contract.js'
import { verifyRetestRecord } from './retest-record.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const auditFields = 'generation attemptRef operation worker termination coverage outcome unresolved recordHash measuredAt'.split(' ').sort()
function requireSource(valid) {
  if (!valid) throw new Error('independent original records not established')
}

// The scheduler projection supplies the exact generation count. Never infer
// no effect from the last attempt or the absence of tool records.
function allAttempts(facts, count, audit) {
  const { attempt, coordinates, worker } = facts
  requireSource(Number.isSafeInteger(count) && count > 0 && Array.isArray(audit)
    && audit.length === count && attemptIdFor(coordinates.nodeVisitId, count) === attempt.attemptRef)
  const receipts = new Set()
  for (let i = 0; i < count; i++) {
    const a = audit[i]
    requireSource(same(Object.keys(a).sort(), auditFields) && isRfc3339(a.measuredAt)
      && a.generation === i + 1 && a.attemptRef === attemptIdFor(coordinates.nodeVisitId, i + 1)
      && a.operation === attempt.originalOperationRef && a.worker === worker
      && a.termination === 'TERMINATED' && a.coverage === 'INCLUDING_CHILDREN_AND_EXTERNAL_TARGETS'
      && a.outcome === 'NO_EFFECT' && a.unresolved === 0 && hash(a.recordHash) && !receipts.has(a.recordHash))
    receipts.add(a.recordHash)
  }
  return digest(audit)
}

// Supply the original protected measurements, never a caller's clearance
// flag. The registrar must verify ownership and provenance before publication.
export function issueRetestRecord(approval, projection, originals) {
  const { facts, attemptCount, definitionVersionId } = projection
  const { failure, retest, audit, checkedAt, verifier, coordinates, bindingId } = originals
  requireSource(same(projection, { facts, attemptCount, definitionVersionId })
    && same(originals, { failure, retest, audit, checkedAt, verifier, coordinates, bindingId, definitionVersionId })
    && isRfc3339(checkedAt) && isRfc3339(retest.measuredAt)
    && same(coordinates, facts.coordinates) && same(verifier, approval.verifier)
    && bindingId === approval.binding.bindingId && facts.custodyAccepted === true)
  const { scope } = approval
  requireSource(isCanonicalUuid(definitionVersionId)
    && definitionVersionId === scope.definitionVersionId && originals.definitionVersionId === definitionVersionId
    && hash(scope.probeHash) && failure.probeHash === scope.probeHash && retest.probeHash === scope.probeHash)
  const recordHash = allAttempts(facts, attemptCount, audit)
  requireSource(audit.every(a => a.recordHash !== scope.probeHash && a.recordHash !== failure.recordHash && a.recordHash !== retest.recordHash
    && Date.parse(a.measuredAt) >= Date.parse(retest.measuredAt) && Date.parse(a.measuredAt) <= Date.parse(checkedAt)))
  const observation = {
    definitionVersionId, bindingId, verifier, coordinates, originalExecution: { ...facts.attempt, termination: 'TERMINATED' },
    checkedAt, failure, retest,
    effects: {
      attemptRef: facts.attempt.attemptRef, operation: facts.attempt.originalOperationRef, worker: facts.worker,
      measuredAt: checkedAt, recordHash, coverage: 'ALL_ATTEMPTS_AND_EXTERNAL_EFFECTS', outcome: 'NO_EFFECT', unresolved: 0,
    },
  }
  const receipt = verifyRetestRecord(approval, facts, observation, Date.now())
  return structuredClone({ facts, observation, receipt })
}
