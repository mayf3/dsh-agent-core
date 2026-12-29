// Only the controlled installer supplies the independent read capability.
import { setTimeout as wait } from 'node:timers/promises'
import { isDeepStrictEqual as same } from 'node:util'
import { isCanonicalUuid } from '../owner-assistance-followup-contract.js'
import { issueRetestRecord } from './retest-issuer.js'
import { verifyRetestRecord } from './retest-record.js'

const PUBLICATION_WAIT_MS = 2_000
function createIndependentReceiptReader({ approval, readDelegation, readEvidence }) {
  if (typeof readDelegation !== 'function' || typeof readEvidence !== 'function' || readDelegation === readEvidence) {
    throw new TypeError('independent evidence read capability required')
  }
  const pin = structuredClone(approval)
  let revoked = false
  function current() {
    if (revoked) return false
    try {
      const { validFromMs, expiresAtMs } = pin.scope
      if (same(approval, pin) && same(readDelegation(), pin)
        && Number.isSafeInteger(validFromMs) && Number.isSafeInteger(expiresAtMs)
        && Date.now() >= validFromMs && Date.now() < expiresAtMs) return true
    } catch { /* loss of authority stops this registration */ }
    revoked = true
    return false
  }
  if (!current()) throw new Error('independent retest delegation unavailable')
  return async function readReceipt({ assistanceCaseId, round }) {
    if (!isCanonicalUuid(assistanceCaseId) || ![1, 2].includes(round) || !current()) return
    const locator = Object.freeze({ assistanceCaseId, round })
    let envelope = await readEvidence(locator)
    // Only absence may race the issuer. Never retry a denial or read error.
    if (envelope === undefined) {
      if (!current() || pin.scope.expiresAtMs - Date.now() <= PUBLICATION_WAIT_MS) return
      await wait(PUBLICATION_WAIT_MS)
      if (!current()) return
      envelope = await readEvidence(locator)
    }
    if (!current() || !envelope) return
    const { facts, observation, receipt } = structuredClone(envelope)
    if (!same(envelope, { facts, observation, receipt }) || facts?.coordinates?.round !== round
      || facts?.coordinates?.assistanceCaseId !== assistanceCaseId) return
    const checked = verifyRetestRecord(pin, facts, observation, Date.now())
    if (same(checked, receipt) && current()) return structuredClone(checked)
  }
}

// Production entry point for a pre-bound independent issuer. Only the
// immutable facts and signed-off measurements leave that issuer. The host
// verifies the per-attempt originals before accepting the derived digest.
export function independentOwnerInputs({ approval, readDelegation, readPublished }) {
  if (typeof readPublished !== 'function' || readPublished === readDelegation) {
    throw new TypeError('a separate protected publication reader is required')
  }
  const { scope } = approval
  if (!isCanonicalUuid(scope.definitionVersionId) || !isCanonicalUuid(scope.nodeId)
    || typeof scope.probeHash !== 'string' || !/^[a-f0-9]{64}$/.test(scope.probeHash)) {
    throw new TypeError('unbound version or probe')
  }
  const readReceipt = createIndependentReceiptReader({
    approval, readDelegation,
    async readEvidence(key) {
      const value = await readPublished(key)
      if (value === undefined) return
      const { projection, originals, receipt } = structuredClone(value)
      if (!same(value, { projection, originals, receipt })) return null
      const candidate = issueRetestRecord(approval, projection, originals)
      return same(candidate.receipt, receipt) ? candidate : null
    },
  })
  return Object.freeze({ approval, readDelegation, readReceipt })
}
