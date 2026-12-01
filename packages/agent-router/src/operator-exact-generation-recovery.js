/**
 * R22 operator-only exact-generation recovery.
 *
 * This is deliberately narrow: one canonical agentId + one generation, one
 * unresolved recovery record, and an explicit cleanup proof. It never accepts
 * "all", prefixes, a missing generation, or a fence handle supplied by the
 * operator. The reconciliation store remains the CAS authority.
 */

import { hasSettledTerminationProof } from './reconciliation/state-machine.js'

const AGENT_ID = /^agt_[a-z0-9-]+$/

function validateRequest(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw Object.assign(new TypeError('exact recovery request must be an object'), { code: 'INVALID_RECOVERY_REQUEST' })
  }
  const keys = Object.keys(request).sort().join(',')
  if (keys !== 'agentId,generation') {
    throw Object.assign(new TypeError('exact recovery requires exactly agentId and generation'), { code: 'INVALID_RECOVERY_REQUEST' })
  }
  if (typeof request.agentId !== 'string' || !AGENT_ID.test(request.agentId)) {
    throw Object.assign(new TypeError('agentId must be an exact canonical Agent id'), { code: 'INVALID_RECOVERY_REQUEST' })
  }
  if (!Number.isSafeInteger(request.generation) || request.generation <= 0) {
    throw Object.assign(new TypeError('generation must be a positive integer'), { code: 'INVALID_RECOVERY_REQUEST' })
  }
}

export async function operatorExactGenerationRecovery(request, {
  reconciliationStore,
  registrySnapshot,
  lifecycleSlotSnapshot,
  ensureRunning,
  audit = async () => {},
}) {
  validateRequest(request)
  const { agentId, generation } = request
  const matches = record => record?.agentId === agentId && record.processGeneration === generation
  const records = reconciliationStore.unresolvedRecoveryRecords().filter(matches)
  // A terminated record can still own a cleanup-pending fence. The unresolved
  // query intentionally omits settled records, so include that exact blocker.
  const activeFence = reconciliationStore.activeFenceForAgent(agentId)
  if (matches(activeFence) && !records.some(record => record.handle === activeFence.handle)) records.push(activeFence)
  if (records.length !== 1) {
    await audit({ type: 'operator.exact_generation_recovery', agentId, generation, result: 'rejected', reason: records.length === 0 ? 'RECOVERY_RECORD_NOT_FOUND' : 'RECOVERY_RECORD_AMBIGUOUS' })
    throw Object.assign(new Error('exact recovery record not found or ambiguous'), { code: 'RECOVERY_RECORD_NOT_FOUND' })
  }
  const record = records[0]
  const processes = registrySnapshot().filter(row => row.agentId === agentId)
  const slot = lifecycleSlotSnapshot(agentId)
  // Current ownership can block cleanup. Its absence cannot establish that
  // an old generation or its unknown execution actually terminated.
  const hasLiveOwnership = processes.some(row => row.alive === true
      && row.generation === generation)
    || ['READY', 'STARTUP', 'REAP'].includes(slot.state) && slot.generation === generation
  if (hasLiveOwnership) {
    await audit({ type: 'operator.exact_generation_recovery', agentId, generation, handle: record.handle, result: 'rejected', reason: 'LIVE_GENERATION_OWNERSHIP' })
    throw Object.assign(new Error('live ownership or REAP slot remains; refusing fence cleanup'), { code: 'LIVE_GENERATION_OWNERSHIP' })
  }
  const snapshot = reconciliationStore.getTurnReconciliation(record.handle)?.snapshot
  if (snapshot?.handle !== record.handle || !matches(snapshot) || !hasSettledTerminationProof(snapshot)) {
    await audit({ type: 'operator.exact_generation_recovery', agentId, generation, handle: record.handle, result: 'rejected', reason: 'TERMINATION_PROOF_UNAVAILABLE' })
    throw Object.assign(new Error('exact durable termination evidence unavailable; refusing fence cleanup'), { code: 'TERMINATION_PROOF_UNAVAILABLE' })
  }
  // No async gap separates the ownership/proof reads and the durable cleanup.
  // This records only registry cleanup of an already terminated execution.
  reconciliationStore.recordRecoveryAction(record.handle, {
    action: 'registry_cleanup', result: 'succeeded', reasonCode: 'operator_exact_generation_nonowning_slot',
  })
  const changed = reconciliationStore.markFenceCleared(record.handle)
  if (!changed) {
    await audit({ type: 'operator.exact_generation_recovery', agentId, generation, handle: record.handle, result: 'rejected', reason: 'FENCE_CAS_FAILED' })
    throw Object.assign(new Error('fence CAS did not clear the exact record'), { code: 'FENCE_CAS_FAILED' })
  }
  await audit({ type: 'operator.exact_generation_recovery', agentId, generation, handle: record.handle, result: 'fence_cleared' })
  const process = await ensureRunning(agentId)
  await audit({ type: 'operator.exact_generation_recovery', agentId, generation, handle: record.handle, result: 'spawned', pid: process?.pid ?? null })
  return { agentId, generation, handle: record.handle, result: 'recovered', process }
}
