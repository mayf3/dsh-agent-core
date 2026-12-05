import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const FIRST_DELAY = 30_000
const MAX_DELAY = 15 * 60_000
const POLICY = 'workflow-due-assignee-machine-client-v1'
const reasons = new Set(['credential_absent', 'credential_state_unknown', 'principal_resolution_unavailable'])
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function readOptional(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

function publish(dir, file, value) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    const fd = openSync(tmp, 'wx', 0o600)
    try { writeFileSync(fd, JSON.stringify(value) + '\n'); fsyncSync(fd) }
    finally { closeSync(fd) }
    renameSync(tmp, file)
    const dirFd = openSync(dir, 'r')
    try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
  } finally { rmSync(tmp, { force: true }) }
}

async function probe({ ownerPrincipalId, resolvePrincipalToAgent, readCredentialMetadata }) {
  let resolved
  try { resolved = await resolvePrincipalToAgent(ownerPrincipalId) }
  catch { return { reason: 'principal_resolution_unavailable' } }
  if (resolved?.ok !== true || typeof resolved.agentId !== 'string' || resolved.agentId === '') {
    return { reason: 'principal_resolution_unavailable' }
  }
  try {
    const metadata = readCredentialMetadata(resolved.agentId)
    if (metadata?.entry === 'PRESENT') return { agentId: resolved.agentId }
    if (metadata?.entry === 'ABSENT') return { reason: 'credential_absent' }
  } catch { /* Invalid or unreadable source cannot assert absence. */ }
  return { reason: 'credential_state_unknown' }
}

/**
 * Metadata-only readiness gate; called under the ExecutionLedger OwnerLock,
 * after existing attempt and re-entry fences and before the first append.
 * These files carry technical timing only. The original intent and outcome
 * still live in Svc and the ledger. No credentials, actors, or effects are
 * minted by a wait. If metadata is present, Router/auth independently gate
 * their effects as before.
 */
export function createDependencyBackoff({ dir, callerAgentId, readCredentialMetadata, clock = Date.now }) {
  return async ({ intent, resolvePrincipalToAgent }) => {
    const dependencyId = hash([POLICY, callerAgentId, intent.ownerPrincipalId])
    const dependencyFile = join(dir, 'dependency-' + dependencyId + '.json')
    const obligation = {
      workflowInstanceId: intent.workflowInstanceId,
      nodeVisitId: intent.nodeVisitId,
      dispatchIntentId: intent.dispatchIntentId,
      ownerPrincipalId: intent.ownerPrincipalId,
      dependencyId,
    }
    const waitFile = join(dir, 'wait-' + hash(Object.values(obligation)) + '.json')
    const previous = readOptional(dependencyFile)
    if (previous !== undefined && (previous?.policy !== POLICY || previous.dependencyId !== dependencyId
      || !Number.isSafeInteger(previous.checkedAt) || !Number.isSafeInteger(previous.nextCheckAt)
      || !Number.isInteger(previous.failures) || previous.failures < 1 || previous.failures > 6
      || !reasons.has(previous.reason))) {
      throw new Error('workflow-execution: invalid dependency wait')
    }
    let next = previous
    if (next === undefined || next.nextCheckAt <= clock()) {
      const decision = await probe({ ownerPrincipalId: intent.ownerPrincipalId, resolvePrincipalToAgent, readCredentialMetadata })
      if (decision.agentId !== undefined) {
        if (previous !== undefined) rmSync(dependencyFile, { force: true })
        rmSync(waitFile, { force: true })
        return { ready: true, agentId: decision.agentId }
      }
      const checkedAt = clock()
      const failures = Math.min((previous?.failures ?? 0) + 1, 6)
      const nextCheckAt = checkedAt + Math.min(FIRST_DELAY * 2 ** (failures - 1), MAX_DELAY)
      next = { policy: POLICY, dependencyId, checkedAt, nextCheckAt, failures, reason: decision.reason }
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      publish(dir, dependencyFile, next)
    }
    // Normal polling does not rewrite a wait if its check has not moved.
    const oldWait = readOptional(waitFile)
    if (oldWait?.nextCheckAt !== next.nextCheckAt || oldWait?.reason !== next.reason) {
      publish(dir, waitFile, { ...obligation, ...next })
    }
    return { ready: false, reason: next.reason, nextCheckAt: next.nextCheckAt }
  }
}
