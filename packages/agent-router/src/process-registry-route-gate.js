import { hasAssignment } from './assignment-profile.js'
/**
 * @agent-core/agent-router/src/process-registry-route-gate.js — the
 * route-aware process reuse gate of the ordered route chain
 * (AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_IMPL_V1 DEC-IMPL-004, closing parent
 * Spec Q-4 inside the CTR-007 "next turn restarts at primary" policy).
 *
 * ROUTE_RECONCILIATION = REUSE_ONLY_IF_ROUTE_IDENTITY_MATCHES:
 *
 *   READY slot, identity matches  -> reuse (zero new generations)
 *   READY slot, mismatch, idle    -> existing controlled shutdown
 *                                     (graceful-then-kill, real-exit awaited,
 *                                     REAP fence semantics), then a fresh
 *                                     generation spawns under the wanted route
 *   READY slot, mismatch, busy    -> NEVER killed — the chain attempt waits
 *                                     (bounded by the executor's single
 *                                     deadline) for its own lifecycle to
 *                                     converge; no cross-turn route stickiness
 *                                     is introduced either way
 *   STARTUP                       -> share the in-flight startup result, then
 *                                     re-evaluate the identity gate
 *   REAP                          -> report 'reaping'; the executor waits
 *   EMPTY                         -> CAS(EMPTY -> STARTUP) with the wanted
 *                                     route's spawn config frozen onto the slot
 *
 * The route of an AgentProcess stays immutable for its lifetime (parent Spec
 * OBS-008 unchanged): a route switch is always a NEW process attempt (new
 * generation), never a re-configure of a live process.
 */

import { randomUUID } from 'node:crypto'

import { hasExactDeathEvidence } from './process-registry-death-evidence.js'

// AGENT_CORE_CHAT_AVAILABILITY_V1 permits expiring ordinary wedged slots.
// Main rollover requires real exit before either startup path admits a writer.
export function releaseTimedOutReap(slots, agentId, slot, maxReapWaitMs, auditStaleSlot) {
  if (hasAssignment(slot.processRef)) return false
  if (slot.cause === 'main_session_reset' || !Number.isFinite(maxReapWaitMs) || maxReapWaitMs < 0) return false
  const age = Date.now() - (slot.reapStartedAt ?? Date.now())
  if (!(age >= maxReapWaitMs) || slots.get(agentId) !== slot) return false
  slots.delete(agentId)
  slot.resolveReap?.()
  auditStaleSlot?.(`reap timeout (${age}ms >= ${maxReapWaitMs}ms) force-released wedged REAP slot for agent ${agentId} generation ${slot.generation}`)
  return true
}

/**
 * CAS(EMPTY -> STARTUP) — synchronous, before any further async work.
 *
 * `generationFloor` (durable generation restart safety): optional () => int
 * seam consulted at EVERY allocation. The minted generation is strictly above
 * the floor so a runtime restart can never reissue a generation id that the
 * agent's durable issuance history already records — such a reuse extends an
 * old generation's seq range past a newer one (overlapping ranges => the
 * store is rejected at its next load, admission fail-closed). A floor that is
 * not a safe non-negative integer throws BEFORE any slot state changes: an
 * unprovable allocator state never falls back to in-memory generation 1.
 */
export function installStartupSlot(lifecycleSlots, agentGenerations, agentId, generationFloor) {
  const inMemoryGeneration = agentGenerations.get(agentId) ?? 0
  let floor = 0
  if (generationFloor !== undefined) {
    floor = generationFloor(agentId)
    if (!Number.isSafeInteger(floor) || floor < 0) {
      throw Object.assign(
        new Error(`process-registry: durable generation floor for ${agentId} is not provable (${String(floor)}) — refusing to mint a process generation`),
        { code: 'AGENT_PROCESS_GENERATION_FLOOR_UNAVAILABLE' },
      )
    }
  }
  const generationBase = Math.max(inMemoryGeneration, floor)
  if (generationBase >= Number.MAX_SAFE_INTEGER) {
    throw Object.assign(
      new Error(`process-registry: process generation exhausted for ${agentId} at ${generationBase} — refusing to mint an unsafe generation`),
      { code: 'AGENT_PROCESS_GENERATION_EXHAUSTED' },
    )
  }
  const generation = generationBase + 1
  agentGenerations.set(agentId, generation)
  let resolveResult
  let rejectResult
  const resultPromise = new Promise((resolvePromise, rejectPromise) => {
    resolveResult = resolvePromise
    rejectResult = rejectPromise
  })
  // Single-caller failures reject this promise with no other awaiter —
  // mark it handled up front (shared awaiters still observe rejections).
  resultPromise.catch(() => {})
  const entry = {
    state: 'STARTUP',
    generation,
    entryId: randomUUID(),
    resultPromise,
    resolveResult,
    rejectResult,
    processRef: null,
    ownershipToken: null,
    startupSettled: false,
    spawnConfig: null,
    routeIdentity: null,
  }
  lifecycleSlots.set(agentId, entry)
  return entry
}

function busyProcess(proc) {
  return proc.turnInFlight === true
    || (Array.isArray(proc.turnQueueEntries) && proc.turnQueueEntries.length > 0)
}

/**
 * Create the route-aware ensureRunning variant bound to one registry's slot
 * machinery. All slot mutations stay inside the registry's identity-CAS
 * discipline; this gate only adds the route-identity comparison and the
 * mismatched-idle controlled shutdown. The READY reuse gate runs the shared
 * exact-death-evidence predicate (process-registry-death-evidence.js).
 */
export function createRouteGate({
  log, lifecycleSlots, installStartup, bootstrapStartup, assertRunnable, isDisposing, prepareWanted,
  maxReapWaitMs = 60_000, auditStaleSlot,
}) {
  /**
   * Bounded slot resolution: the same slot object may be re-entered only
   * through an actual state TRANSITION (STARTUP -> READY, READY -> REAP …).
   * A process that rejects startup without running its own convergence —
   * settled-STARTUP zombie — or a shutdown that resolves without a slot
   * transition would otherwise spin the re-entry recursion; those fail loud
   * instead. The busy/reaping CONVERGENCE WAITS live in the executor's
   * deadline-bounded retry loop, not here.
   */
  async function resolveSlot(agentId, wanted, seenStates) {
    const slot = lifecycleSlots.get(agentId)
    if (slot !== undefined) {
      const visited = seenStates.get(slot) ?? new Set()
      if (visited.has(slot.state)) {
        throw Object.assign(
          new Error(`agent-router: lifecycle slot for ${agentId} did not converge (state ${slot.state}, generation ${slot.generation ?? 'n/a'}) — route acquisition fails loud`),
          { code: 'AGENT_PROCESS_SLOT_STALLED' },
        )
      }
      visited.add(slot.state)
      seenStates.set(slot, visited)
    }
    if (slot?.state === 'READY') {
      const proc = slot.processRef
      if (hasExactDeathEvidence(proc)) {
        lifecycleSlots.delete(agentId)
        log.log(`process for ${agentId} is dead (exit ${proc?.exit?.code ?? 'unobserved'}, state ${proc?.state ?? 'n/a'}); will respawn`)
      } else if (!proc.deliveryTransportFailed && (wanted.routeIdentity === undefined || slot.routeIdentity === wanted.routeIdentity)) {
        return { status: 'ready', proc }
      } else {
        if (busyProcess(proc) || ((hasAssignment(proc) || hasAssignment(wanted.processConfig)) &&
            (proc.executions?.size || proc.activeUnknownFences?.size))) {
          // Busy mismatched process: never killed, never reused (DEC-IMPL-004).
          return { status: 'busy_mismatch', generation: slot.generation }
        }
        if (typeof proc.shutdown !== 'function') {
          throw Object.assign(
            new Error(`agent-router: mismatched idle process for ${agentId} exposes no controlled shutdown — refusing route switch`),
            { code: 'AGENT_PROCESS_SHUTDOWN_UNAVAILABLE' },
          )
        }
        // Idle mismatch: the EXISTING controlled shutdown path (graceful then
        // one exact SIGKILL, real exit awaited, REAP -> EMPTY via the exit
        // callbacks). Only after its convergence may a new generation spawn.
        log.log(`route mismatch for ${agentId} (generation ${slot.generation}): controlled shutdown before new-generation spawn`)
        await proc.shutdown()
        return resolveSlot(agentId, wanted, seenStates)
      }
    } else if (slot?.state === 'STARTUP') {
      await slot.resultPromise.catch(() => {})
      return resolveSlot(agentId, wanted, seenStates)
    } else if (slot?.state === 'REAP') {
      if (hasAssignment(wanted.processConfig) ||
          !releaseTimedOutReap(lifecycleSlots, agentId, slot, maxReapWaitMs, auditStaleSlot)) {
        return { status: 'reaping', generation: slot.generation }
      }
    }
    const entry = installStartup(agentId)
    if (wanted.routeIdentity !== undefined || wanted.processConfig !== undefined) {
      entry.spawnConfig = Object.freeze({
        routeIdentity: wanted.routeIdentity ?? null,
        processConfig: wanted.processConfig ?? null,
      })
    }
    void bootstrapStartup(agentId, entry)
    return entry.resultPromise.then((proc) => ({ status: 'ready', proc }))
  }

  /**
   * Route-aware find-or-start: same lifecycle-entry semantics as
   * ensureRunning, plus the DEC-IMPL-004 identity gate. Rejections carry the
   * unchanged structured startup errors (spawn_failed_without_child family).
   */
  function ensureRunningForRoute(agentId, wanted = {}) {
    if (isDisposing()) {
      return Promise.reject(Object.assign(new Error('agent-router: process registry is disposing'), { code: 'AGENT_PROCESS_DRAINING' }))
    }
    try {
      const admissionOpts = wanted?.plane === undefined ? undefined : { plane: wanted.plane }
      assertRunnable(agentId, admissionOpts)
      wanted = prepareWanted?.(agentId, wanted) ?? wanted
    } catch (error) {
      return Promise.reject(error)
    }
    return resolveSlot(agentId, wanted, new Map())
  }

  return { ensureRunningForRoute }
}
