/**
 * CTR-OF-005/006. One installation-private processor owns recovery and new
 * deliveries. The durable record is the queue. Only the installer supplies
 * the per-Owner operations, suggestion provider and independent retest gate.
 * No authority, credentials or business actions are derived from a packet.
 */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { runOwnerFollowupRound, DEFAULT_IO_TIMEOUT_MS } from './owner-assistance-followup-runner.js'
import { resolveOwnerFollowupTrustedConfig } from './owner-assistance-followup.js'
import { WRITER_METHODS } from './owner-round/dispatch.js'

const unavailable = Object.freeze({ ok: false, status: 503, code: 'owner_consumer_unavailable' })
const reads = ['readDetail', 'readDecisionRouting', 'readOwnerInbox']
const methods = [...reads, ...Object.values(WRITER_METHODS), 'reconcile']

// This brand guards the production HTTP seam against accidentally mounting
// a bare store or an unguarded callback. Durable deduplication lives on disk.
const installed = new WeakSet()
export function isOwnerFollowupConsumer(value) {
  return installed.has(value)
}

function matches(target, channel) {
  return target.ownerPrincipalId === channel?.ownerPrincipalId
    && target.agentId === channel.agentId && target.bindingId === channel.bindingId
}

function select(consumers, target) {
  if (!Array.isArray(consumers)) return null
  const matchesOwner = consumers.filter(item => matches(target, item))
  if (matchesOwner.length !== 1) return null
  const [host] = matchesOwner
  if (typeof host.ready !== 'function' || typeof host.nextSuggestion !== 'function'
    || (typeof host.retestGate !== 'function' && typeof host.retestGate?.verify !== 'function')
    || !methods.every(name => typeof host.io?.[name] === 'function')) return null
  return host
}

async function timed(call, ms) {
  let timer
  try {
    return await Promise.race([
      Promise.resolve().then(call),
      new Promise(resolve => { timer = setTimeout(() => resolve(undefined), ms) }),
    ])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

function failure(code) {
  return { ok: false, error: { code } }
}

// Read only. There is deliberately no reconstructed payload or write method
// in this path, even when the process died between intent and submission.
async function readOriginal(record, host) {
  const { writeIntent: intent, packet, requestId, requestDigest } = record
  if (!intent?.key || !intent.ref?.digest || intent.ref.kind !== 'write') return undefined
  const expected = {
    requestId, requestDigest, operation: intent.operation, key: intent.key,
    payloadDigest: intent.ref.digest, assistanceCaseId: packet.assistanceCaseId,
    workflowInstanceId: packet.workflowInstanceId, nodeVisitId: packet.nodeVisitId,
    ownerPrincipalId: packet.ownerPrincipalId,
  }
  const response = await host.io.reconcile(Object.freeze(expected), { idempotencyKey: intent.key, readOnly: true })
  const proof = response?.result
  if (response?.ok !== true || proof?.verified !== true || proof.committed !== true
    || typeof proof.receiptRef !== 'string' || !proof.receiptRef.trim()
    || !Object.entries(expected).every(([key, value]) => proof[key] === value)) return undefined
  return {
    assistanceCaseId: packet.assistanceCaseId,
    receiptDigest: createHash('sha256').update(proof.receiptRef).digest('hex'),
  }
}

export function createOwnerFollowupConsumer({
  acceptance, service, consumers, log = {}, ioTimeoutMs = DEFAULT_IO_TIMEOUT_MS,
}) {
  const trusted = resolveOwnerFollowupTrustedConfig(service)
  const { store } = acceptance
  const timeoutMs = Number.isSafeInteger(ioTimeoutMs) && ioTimeoutMs > 0
    ? Math.min(ioTimeoutMs, DEFAULT_IO_TIMEOUT_MS) : DEFAULT_IO_TIMEOUT_MS
  const admissionMs = Math.min(timeoutMs, 2_000)
  let lease, starting, stopping
  let open = false
  let queue = Promise.resolve()
  const admissions = new Set()
  // Transient scheduling only. These are accepted records that could not
  // enter the runner at startup. On restart the store rebuilds this state.
  const deferred = new Set()
  // Only accepted, never-written packets for which a paired host explicitly
  // reported a temporary outage. Do not infer that from denial or timeout.
  const waiting = new Map()
  let checking = false

  function paired(identity) {
    return trusted.ok && identity?.principalId === trusted.config.servicePrincipalId
      && identity.principalType === trusted.config.servicePrincipalType
      && identity.clientId === trusted.config.serviceClientId
  }

  async function access(record, onWait) {
    if (!paired(record.service)) return unavailable
    const checked = await timed(() => acceptance.verifyAuthority({ packet: record.packet }), admissionMs)
    if (!checked?.ok) return checked ?? unavailable
    const target = checked.target
    if (record.target && !isDeepStrictEqual(record.target, target)) return unavailable
    const host = select(consumers, target)
    if (!host) return unavailable
    const packet = Object.freeze({ ...record.packet })
    const ready = await timed(() => host.ready({ packet, target }), admissionMs)
    if (select(consumers, target) !== host || (host.authorized && !host.authorized())) return unavailable
    if (ready !== true) {
      if (ready === false && host.resumeOnReady === true) onWait?.(host)
      return unavailable
    }
    return { ok: true, host, target }
  }

  async function note(requestId, step, code) {
    const safe = /^[a-z][a-z0-9_]{0,63}$/.test(code ?? '') ? code : 'owner_consumer_unavailable'
    const result = await store.recordFailure(requestId, { step, code: safe })
    if (!result.ok && result.code !== 'not_found') log.warn?.('owner-followup: failure record unavailable')
  }

  async function reconcile(record, host) {
    const proof = await timed(() => readOriginal(record, host), timeoutMs)
    const outcome = proof
      ? { outcome: 'COMMITTED', ref: { kind: 'readback', ref: 'verified', digest: proof.receiptDigest } }
      : { outcome: 'UNKNOWN', code: 'reconciliation_inconclusive' }
    const saved = await store.recordReconciliation(record.requestId, outcome)
    if (!saved.ok) await note(record.requestId, 'RECONCILE', 'reconciliation_record_failed')
  }

  async function run(record, host, stillReady) {
    // The runner bounds each step. Recheck the installer binding before any
    // capability use, including the actual write after intent persistence.
    let active = true
    async function guarded(call) {
      const until = Date.now() + timeoutMs
      const checked = await access(record)
      if (!active || (stillReady && !stillReady()) || Date.now() >= until || !checked.ok || checked.host !== host) {
        throw new Error('owner channel unavailable')
      }
      return call(() => active && Date.now() < until && (!stillReady || stillReady()))
    }
    const io = {}
    for (const name of reads) {
      io[name] = (...args) => guarded(() => host.io[name](...args))
    }
    io.reconcile = async ({ key }) => {
      const current = await store.readRecord(record.requestId)
      if (!current.ok || current.record.writeIntent?.key !== key) return failure('readback_mismatch')
      const result = await guarded(() => readOriginal(current.record, host))
      return result ? { ok: true, result } : failure('reconciliation_inconclusive')
    }
    const gate = host.retestGate
    let prepareResolve
    try {
      const outcome = await runOwnerFollowupRound({
        store, io, packet: record.packet, ioTimeoutMs: timeoutMs, enforceDisposition: true,
        deadlineReadOnly: host.deadlineReadOnly === true,
        // The single-use start check runs inside guarded, after access()
        // and host.ready(), not when the runner first schedules the write.
        withWriteAccess: (name, start, permitted, basis) => guarded(async stillActive => {
          if (name === 'custody' && host.prepareCustody) {
            const writer = await host.prepareCustody(record.packet, basis, () => stillActive() && permitted())
            if (writer && stillActive()) return start(writer)
            return
          }
          if (name !== 'resolve' || !prepareResolve) return start(host.io[name].bind(host.io))
          const writer = await prepareResolve(() => stillActive() && permitted())
          if (writer && stillActive()) return start(writer)
        }),
        // A single-action channel is done even when the write reply was
        // lost. A closed case can no longer prove readiness. Never retry it.
        nextSuggestion: context => host.stopAfterResolve && context.writeTypesUsed.includes('resolve')
          ? { kind: 'stop' } : guarded(() => host.nextSuggestion(context)),
        retestGate: context => guarded(async () => {
          const result = await (typeof gate === 'function' ? gate(context, record.packet.reason) : gate.verify(context))
          prepareResolve = result?.ok === true ? result.prepareResolve : undefined
          return result
        }),
      })
      if (!outcome.ok) {
        await note(record.requestId, 'OWNER_ROUND', outcome.code)
        if (outcome.handoffRequired) {
          const action = outcome.handoff?.nextAction
          const code = outcome.unclosed || !action ? 'owner_followup_handoff_unclosed'
            : 'owner_check_' + action.toLowerCase()
          await note(record.requestId, 'OWNER_RETURN', code)
        }
      }
    } finally {
      active = false
    }
  }

  function eligible(record, host) {
    const age = Date.now() - record.acceptedAtMs
    return open && !stopping && age >= 0 && age < 60 * 60_000
      && record.state === 'ACCEPTED' && record.writeIntent === null
      && record.packet.reason !== 'DEADLINE' && host?.resumeOnReady === true
      && select(consumers, record.target) === host
  }
  async function processRecord(requestId, freshHost, resumed) {
    let read = await store.readRecord(requestId)
    // A probe has already taken its one scheduling ticket. Retry a transient
    // store read once, never a missing/corrupt record or any business I/O.
    if (resumed && !read.ok && read.code === 'storage_error' && open && !stopping) {
      read = await store.readRecord(requestId)
      if (!read.ok && read.code === 'storage_error') deferred.add(requestId)
    }
    if (!read.ok) throw new Error('accepted record unavailable')
    const record = read.record
    if (record.state === 'COMPLETED' || record.state === 'FAILED') return
    // CTR-OF-007. A durable return ends this deadline check. It does
    // not close the original Case or suppress unresolved write recovery.
    if (record.packet.reason === 'DEADLINE' && record.state === 'ACCEPTED' && record.writeIntent === null
      && record.failures.some(f => f.step === 'OWNER_RETURN')) return
    // After restart ACCEPTED alone is not proof that no suggestion ran.
    // Keep the existing recovery protocol, never arm an extra local probe.
    if (resumed && !eligible(record, freshHost)) return note(requestId, 'AUTHORITY_CHECK', 'owner_readiness_stopped')
    let paused = false
    const checked = await access(record, host => { paused = host === freshHost })
    if (paused && eligible(record, freshHost)) {
      waiting.set(requestId, freshHost)
      if (resumed) { deferred.add(requestId); return }
    }
    if (!checked.ok) {
      if (record.state === 'ACCEPTED') deferred.add(requestId)
      return note(requestId, 'AUTHORITY_CHECK', checked.code)
    }
    if (record.state === 'WRITE_INTENT' || record.state === 'UNKNOWN') {
      return reconcile(record, checked.host)
    }
    const pending = await store.findUnresolvedCaseIntents(record.packet.assistanceCaseId)
    if (!pending.ok || pending.corrupt.length || pending.intents.length) {
      return note(requestId, 'OWNER_ROUND', 'unresolved_prior_write')
    }
    if (resumed && (checked.host !== freshHost || !eligible(record, freshHost))) {
      return note(requestId, 'AUTHORITY_CHECK', 'owner_readiness_stopped')
    }
    return run(record, checked.host, resumed ? () => eligible(record, freshHost) : undefined)
  }

  function schedule(requestId, freshHost, resumed = false) {
    // Drain only a running job on shutdown. Undispatched records stay
    // durable for the next owner of the processor lock.
    queue = queue.then(() => stopping ? undefined : processRecord(requestId, freshHost, resumed)).catch(async () => {
      log.warn?.('owner-followup: retained record requires review')
      await note(requestId, 'OWNER_ROUND', 'consumer_error').catch(() => {})
    })
  }

  async function recover() {
    if (!trusted.ok) return unavailable
    const acquired = await acceptance.acquireProcessor({ timeoutMs: 0 })
    if (!acquired.ok) return unavailable
    lease = acquired
    const scan = await store.scanRecovery()
    if (!scan.ok || scan.corrupt.length || stopping) return unavailable
    for (const record of [...scan.unresolvedWriteIntents, ...scan.acceptedUnwritten]) {
      schedule(record.requestId)
    }
    open = true
    return { ok: true }
  }

  async function admit(input) {
    if (!open || !paired(input?.service) || !Array.isArray(consumers) || !consumers.length) return unavailable
    const checked = await access(input)
    if (!checked.ok) {
      await note(input.requestId, 'AUTHORITY_CHECK', checked.code)
      return checked
    }
    if (!open) return unavailable
    const ack = await store.accept({ ...input, target: checked.target })
    if (ack.ok && ack.accepted && (!ack.reused || deferred.delete(ack.requestId))) {
      waiting.delete(ack.requestId)
      schedule(ack.requestId, ack.reused ? undefined : checked.host)
    }
    return ack
  }

  const consumer = Object.freeze({
    store,
    scanRecovery: () => store.scanRecovery(),
    // At most one pre-run probe per existing sweep. No new timer, no
    // second registration. A concurrent replay consumes the same ticket.
    checkWaitingHost() {
      if (!open || stopping || checking || !waiting.size) return
      const [id, host] = waiting.entries().next().value
      waiting.delete(id)
      if (!deferred.delete(id)) return
      checking = true
      schedule(id, host, true)
      void queue.finally(() => { checking = false })
    },
    start() {
      if (stopping) return Promise.resolve(unavailable)
      starting ??= recover().catch(() => unavailable).then(async result => {
        if (!result.ok && lease) {
          await lease.release()
          lease = null
        }
        if (!result.ok) log.warn?.('owner-followup: consumer unavailable, ingress disabled')
        return result
      })
      return starting
    },
    accept(input) {
      if (!open || stopping) return Promise.resolve(unavailable)
      const job = admit(input).catch(() => unavailable)
      admissions.add(job)
      return job.finally(() => admissions.delete(job))
    },
    async drain() {
      await starting
      await Promise.all([...admissions])
      await queue
    },
    stop() {
      open = false
      stopping ??= (async () => {
        await starting
        await consumer.drain()
        if (lease) await lease.release()
      })()
      return stopping
    },
  })
  installed.add(consumer)
  return consumer
}
