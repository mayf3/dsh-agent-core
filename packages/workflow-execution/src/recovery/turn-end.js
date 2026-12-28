// Router settlement wakes an observation of THAT delivery. It cannot grant
// admission, fetch the due list, send a prompt, or substitute for a fresh read.
import { originalTurn } from './original-evidence.js'

function key(request, handle, agentId, sessionId) {
  if (typeof request !== 'string' || !/^wfeat-[0-9a-f]{24}$/.test(request)
    || [handle, agentId, sessionId].some(x => typeof x !== 'string' || x === '')) return undefined
  return JSON.stringify([request, handle, agentId, sessionId])
}

function notification(snapshot) {
  if (snapshot?.state !== 'settled' || snapshot.handle !== snapshot.turnExecutionId) return undefined
  const c = snapshot.callerCorrelation
  if (!c || c.occurrenceId !== undefined || c.runId !== undefined) return undefined
  return key(c.requestId, snapshot.handle, snapshot.agentId, snapshot.sessionId)
}

export function createTurnEndObserver({ subscribe, ledger, readbacks, clock, log, query, observe }) {
  if (typeof subscribe !== 'function') return undefined
  let detach, running, arm
  const waiting = new Set()
  let scheduled = false, inspect = false, restore = false
  const delayed = new Map()
  const { delayMs, maxDelayMs, budget } = readbacks

  // The WAL stays authoritative. These hints only cover a transient failure
  // while opening the WAL, validating a Router receipt or recording a verdict.
  // On restart the normal fresh startup replay rediscovers the attempt.
  function defer(id) {
    const delay = Math.min(maxDelayMs, 2 * (delayed.get(id)?.delay ?? delayMs / 2))
    delayed.set(id, { delay, at: clock() + delay })
  }

  async function read(attempts, hints) {
    for (const a of attempts) {
      const d = a.delivered
      if (a.state !== 'ACTIVE' || a.phase !== 'run_delivered' || !d || d.requestId !== a.attemptId) continue
      const id = key(d.requestId, d.reconciliationHandle, d.agentId, d.sessionId)
      if (!id || !hints.has(id)) continue
      hints.delete(id)
      try {
        const fact = query(a)
        if (fact === undefined) {
          defer(id)
          continue
        }
        if (fact.state === 'settled' && notification(fact.snapshot) === id && originalTurn(a, fact)) {
          await observe(a, fact)
        }
        delayed.delete(id)
      } catch {
        defer(id)
        log.error?.('workflow-execution: terminal observation unavailable; retained for readback')
      }
    }
    for (const id of hints) delayed.delete(id)
  }

  async function pass(batch, due) {
    const now = clock()
    let retry = false
    try {
      if (restore) {
        // Callbacks fired during downtime are lost by design. Reconstruct
        // their lookup keys once under the replay lock. An unavailable scan
        // keeps this obligation until a later bounded read, never a new poll.
        const active = await ledger.snapshotFresh()
        for (const a of active) {
          const d = a.delivered
          if (a.state !== 'ACTIVE' || a.phase !== 'run_delivered' || !d || d.requestId !== a.attemptId) continue
          const id = key(d.requestId, d.reconciliationHandle, d.agentId, d.sessionId)
          if (id && !delayed.has(id)) waiting.add(id)
        }
        restore = false
      }
      if (due) {
        // Only existing B1/B4 reads. Never call admission, stale re-entry,
        // blocked recovery, fetchDuePage or the general poll from this path.
        const checked = await readbacks.reconcile()
        retry = checked.some(r => r?.isolated)
        if (retry) log.error?.('workflow-execution: isolated readback retained')
      }
      if (batch.size) {
        // Same admission lock. A completion inside Router.deliver cannot
        // observe a half-written delivery. Recheck identity at ledger CAS.
        await read(await ledger.snapshotFresh(), batch)
      }
      if (!arm) return
      const next = await ledger.inspectFresh(attempts => {
        let at = Infinity
        for (const a of attempts) {
          if (readbacks.owns(a)) at = Math.min(at, a.readback?.nextCheckAtMs ?? now)
        }
        return at
      })
      // Throttle overdue backlogs as well as isolated rows. No idle scans.
      if (Number.isFinite(next)) arm?.(Math.max(delayMs, next - clock()))
    } catch {
      for (const id of batch) defer(id)
      retry = true
      log.error?.('workflow-execution: terminal ledger unavailable; retained for readback')
    }
    if (retry) arm?.(delayMs)
    let earliest = Infinity
    for (const { at } of delayed.values()) earliest = Math.min(earliest, at)
    if (Number.isFinite(earliest)) arm?.(Math.max(1, earliest - clock()))
  }

  async function drain() {
    try {
      while (waiting.size || inspect || scheduled) {
        const batch = new Set()
        const due = scheduled
        scheduled = inspect = false
        if (due) {
          for (const [id, record] of delayed) {
            if (batch.size === budget) break
            if (record.at <= clock()) batch.add(id)
          }
        }
        for (const id of waiting) {
          if (batch.size === budget) break
          waiting.delete(id)
          batch.add(id)
        }
        await pass(batch, due)
      }
    } finally {
      // No yield between the empty check and releasing the drain.
      running = undefined
    }
  }

  function dispatch() {
    running ??= Promise.resolve().then(drain)
    return running
  }

  function start(schedule) {
    if (detach) return
    arm = schedule
    const off = subscribe(snapshot => {
      const id = notification(snapshot)
      if (id === undefined || delayed.has(id)) return
      waiting.add(id)
      dispatch()
    })
    if (typeof off !== 'function') throw new TypeError('workflow-execution: turn unsubscribe required')
    detach = off
  }

  function refresh(due = false, startup = false) {
    if (!detach) return
    if (startup) restore = true
    if (due) scheduled = true
    inspect = true
    return dispatch()
  }

  function stop() {
    const off = detach
    detach = arm = undefined
    off?.()
    // A new catch-up reconstructs keys from the authoritative WAL.
    delayed.clear()
    return running
  }

  return { start, stop, refresh }
}
