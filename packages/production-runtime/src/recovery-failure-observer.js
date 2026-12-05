import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fsyncSync, fstatSync, linkSync, openSync,
  readFileSync, realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { matchesRecoveryObservation } from '../../workflow-execution/src/recovery-observation.js'

export const RECOVERY_FAILURE_EXPORT_ENV = 'RECOVERY_FAILURE_EXPORT_ENABLED'
export function recoveryFailureExportConfig(options, env = process.env) {
  const enabled = options?.enabled ?? env[RECOVERY_FAILURE_EXPORT_ENV] === '1'
  if (!enabled) return { enabled: false }
  return {
    enabled,
    backfillEnabled: options?.backfillEnabled ?? env.RECOVERY_FAILURE_BACKFILL_ENABLED !== '0',
    scope: options?.scope ?? JSON.parse(env.RECOVERY_FAILURE_EXPORT_SCOPE_JSON ?? 'null'),
    snapshotPath: options?.snapshotPath ?? env.RECOVERY_FAILURE_EXPORT_SNAPSHOT_PATH,
  }
}

const SCHEMA = 'gate5b-redacted-facts/v1'
const IDENTITY = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,159}$/
const SCOPE_FIELDS = ['domain', 'instance', 'visit', 'fact', 'generation']
const FACT_FIELDS = [...SCOPE_FIELDS, 'operationKey', 'payloadHash', 'sourceRef', 'observedAtMs', 'effect', 'failureClass']
const MAX_SNAPSHOT_BYTES = 4096

function isIdentity(value) {
  return typeof value === 'string' && IDENTITY.test(value)
}

function validateScope(scope) {
  return scope !== null && typeof scope === 'object'
    && Object.keys(scope).length === SCOPE_FIELDS.length
    && SCOPE_FIELDS.every((key) => Object.hasOwn(scope, key))
    && SCOPE_FIELDS.slice(0, -1).every((key) => isIdentity(scope[key]))
    && Number.isSafeInteger(scope.generation) && scope.generation > 0
}

function readExistingSnapshot(snapshotPath, fact) {
  // Inspect the inode before reading. An unexpected FIFO must not block
  // the startup sweep while the workflow ledger's OwnerLock is held.
  const fd = openSync(snapshotPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const state = fstatSync(fd)
    if (!state.isFile() || state.size > MAX_SNAPSHOT_BYTES || (state.mode & 0o777) !== 0o600) {
      throw new Error('invalid existing recovery snapshot')
    }
    const envelope = JSON.parse(readFileSync(fd, 'utf8'))
    const [prior] = Array.isArray(envelope?.facts) ? envelope.facts : []
    if (envelope?.schema !== SCHEMA || Object.keys(envelope).length !== 2
        || !Array.isArray(envelope.facts) || envelope.facts.length !== 1 || prior === null || typeof prior !== 'object'
        || Object.keys(prior).length !== FACT_FIELDS.length
        || !Object.hasOwn(prior, 'observedAtMs')
        || !Number.isSafeInteger(prior.observedAtMs)
        || prior.observedAtMs < 0 || prior.observedAtMs > Date.now()
        || !FACT_FIELDS.every((key) => key === 'observedAtMs' || prior[key] === fact[key])) {
      throw new Error('conflicting recovery snapshot')
    }
  } finally {
    closeSync(fd)
  }
}

function syncDirectory(directory) {
  const fd = openSync(directory, constants.O_RDONLY)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Atomic, immutable publication for the single explicitly configured scope. */
function publishSnapshot(snapshotPath, fact) {
  const directory = dirname(snapshotPath)
  try {
    readExistingSnapshot(snapshotPath, fact)
    // Also covers an earlier crash after link but before directory fsync.
    syncDirectory(directory)
    return false
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const stagingPath = join(directory, `.r41-${randomUUID()}.tmp`)
  const fd = openSync(stagingPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
  let writeDescriptor = fd
  try {
    writeFileSync(fd, JSON.stringify({ schema: SCHEMA, facts: [fact] }) + '\n')
    fsyncSync(fd)
    closeSync(fd)
    writeDescriptor = undefined
    let created = true
    try {
      linkSync(stagingPath, snapshotPath)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      readExistingSnapshot(snapshotPath, fact)
      created = false
    }
    syncDirectory(directory)
    return created
  } finally {
    if (writeDescriptor !== undefined) closeSync(writeDescriptor)
    unlinkSync(stagingPath)
  }
}

/**
 * Observe mode exports one allowlisted, current workflow attempt using the
 * same projected ledger already held by admission. No caller-supplied
 * source selector becomes a fact. This producer has no recovery authority.
 */
export function createRecoveryFailureObserver({ config, getAttempt, log } = {}) {
  if (config?.enabled !== true) return undefined
  if (!validateScope(config.scope) || typeof config.snapshotPath !== 'string'
      || !isAbsolute(config.snapshotPath) || resolve(config.snapshotPath) !== config.snapshotPath
      || typeof getAttempt !== 'function') {
    throw new TypeError('recovery failure export requires an exact scope, absolute snapshot path and ledger reader')
  }
  const { snapshotPath } = config
  const scope = Object.freeze({ ...config.scope })
  const directory = dirname(snapshotPath)
  const directoryStat = statSync(directory)
  if (realpathSync(directory) !== directory || !directoryStat.isDirectory()
      || directoryStat.uid !== process.getuid() || (directoryStat.mode & 0o022) !== 0) {
    throw new TypeError('recovery failure snapshot directory must be an owned, non-writable-by-others real directory')
  }
  let lastStatus
  const report = (status) => {
    if (status === lastStatus) return
    lastStatus = status
    try {
      log?.warn?.(`r41 recovery snapshot: ${status}`)
    } catch {
      // Optional observation must not alter the original delivery outcome.
    }
  }

  function isConfiguredAttempt(attempt) {
    return attempt?.workflowInstanceId === scope.instance && attempt.nodeVisitId === scope.visit
      && attempt.attemptId === scope.fact && attempt.generation === scope.generation
  }

  function prepare(attempt, request) {
    if (!isConfiguredAttempt(attempt)) return undefined
    if (request.requestId !== attempt.attemptId || !isIdentity(request.agentId) || typeof request.message !== 'string') {
      throw new TypeError('recovery failure observer requires exact Workflow request')
    }
    const payloadHash = createHash('sha256').update(JSON.stringify([
      request.requestId, request.agentId, 'main', request.message,
    ])).digest('hex')
    const observation = {
      ...scope, operationKey: request.idempotencyKey, payloadHash,
      sourceRef: `workflow-attempt:${attempt.dispatchIntentId}:${attempt.attemptId}`,
    }
    if (!matchesRecoveryObservation(observation, attempt)) {
      throw new TypeError('recovery failure observer scope mismatch')
    }
    return observation
  }

  function persistedBinding(attempt) {
    const observation = attempt?.recoveryObservation
    return isConfiguredAttempt(attempt) && Number.isSafeInteger(attempt.deliveryStartedAtMs)
      && matchesRecoveryObservation(observation, attempt) && observation.domain === scope.domain
      ? observation
      : undefined
  }

  function publish(observation, atMs, status) {
    if (publishSnapshot(snapshotPath, {
      ...observation,
      observedAtMs: atMs,
      // Post-fence ambiguity cannot establish either presence or absence.
      effect: 'UNKNOWN',
      failureClass: 'OUTCOME_UNKNOWN',
    })) report(status)
  }

  function workflowFailure(req, control) {
    const origin = control?.messageOrigin
    if (origin?.kind !== 'workflow_execution') {
      report('UNKNOWN_SOURCE')
      return
    }
    if (origin.workflowInstanceId !== scope.instance || origin.nodeVisitId !== scope.visit
        || origin.attemptId !== scope.fact) return
    try {
      const attempt = getAttempt(origin.nodeVisitId)
      const observation = persistedBinding(attempt)
      if (!observation || attempt.state !== 'ACTIVE' || attempt.phase !== 'delivery_started'
          || req?.sessionMode !== 'main'
          || prepare(attempt, req).payloadHash !== observation.payloadHash) {
        report('UNKNOWN_SOURCE')
        return
      }
      publish(observation, attempt.deliveryStartedAtMs, 'PERSISTED')
    } catch {
      report('EXPORT_FAILED')
    }
  }

  async function reconcile(ledger) {
    try {
      // The same lock spans writer's Router await AND its final WAL append.
      // A live writer cannot be mistaken for an abandoned delivery_started
      // by any concurrent observer using the ledger's authority seam.
      await ledger.mutateWithRecord(scope.visit, (_record, getCurrent) => {
        const attempt = getCurrent()
        if (!isConfiguredAttempt(attempt)) return
        const possiblyFailed =
          (attempt.state === 'ACTIVE' && attempt.phase === 'delivery_started')
          || (attempt.state === 'NEEDS_REVIEW' && attempt.phase === 'delivery_failed')
          || (attempt.state === 'NEEDS_REVIEW' && attempt.judgment === 'delivery_unverified')
          || (attempt.state !== 'SETTLED' && attempt.delivered?.messageId === undefined
            && typeof attempt.delivered?.reconciliationHandle === 'string')
        if (!possiblyFailed) return
        const observation = persistedBinding(attempt)
        if (!observation) {
          report('UNKNOWN_SOURCE')
          return
        }
        publish(observation, attempt.deliveryStartedAtMs, 'BACKFILLED')
      })
    } catch {
      report('BACKFILL_FAILED')
    }
  }

  return Object.freeze({
    prepare,
    ...(config.backfillEnabled === false ? {} : { reconcile }),
    workflowFailure,
    // Native Feishu ingress has no persisted Workflow binding in this release.
    // Preserve the observation without manufacturing a known scope or key.
    unboundIngressFailure: () => report('UNKNOWN_SOURCE'),
  })
}
