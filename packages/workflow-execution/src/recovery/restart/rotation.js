import { attemptPolicyFor } from '../admission-evidence.js'
import { sameIssuedAttempt } from '../review.js'
import { restartOrigin } from './origin.js'

// FIFO of READY attempts only. New arrivals and cooled failures enter
// behind a healthy waiting sibling. All hints can be lost on restart.
// The ledger and proof at use time alone decide who may confirm.
export function createConfirmationQueue({ ledger, transfers, pending, window, clock, readbacks, recover, inspect }) {
  const ready = new Set(), cooling = new Map()
  let busy = false
  function candidate(a) {
    const prior = transfers.get(a.attemptId)
    if (prior && sameIssuedAttempt(a, prior.origin)) return prior
    if (prior) transfers.delete(a.attemptId)
    if (!recover) return
    // Only candidate selection. The actual policy is read with a pinned
    // assignee even if its effective limit equals the local one.
    if (a.generation !== ledger.maxAttemptsPerVisit &&
      a.generation !== attemptPolicyFor(true, ledger.maxAttemptsPerVisit).limit) return
    const origin = restartOrigin(a)
    if (origin) return { cold: true, origin }
  }
  return async function resume(attempts) {
    if (busy || (!transfers.size && !recover)) return
    busy = true
    try {
      const now = clock()
      const rows = new Map()
      for (const a of attempts) {
        const id = a.attemptId
        if (pending.has(id)) continue
        const prior = candidate(a)
        if (!prior) continue
        rows.set(id, { a, prior })
        const wait = prior.cold ? cooling.get(id) : prior
        if ((wait?.next ?? -Infinity) <= now && window.ready(id)) ready.add(id)
        else ready.delete(id)
      }
      for (const set of [transfers, cooling, ready]) {
        for (const id of set.keys()) if (!rows.has(id) && !pending.has(id)) set.delete(id)
      }
      for (const id of [...ready].slice(0, readbacks.budget)) {
        ready.delete(id)
        const row = rows.get(id)
        if (!row || pending.has(id)) continue
        const { a, prior } = row
        const delay = prior.cold ? cooling.get(id)?.delay : prior.delay
        const backoff = Math.min(readbacks.maxDelayMs, delay ? delay * 2 : readbacks.delayMs)
        try {
          await inspect(a, prior)
        } finally {
          const pace = { delay: backoff, next: clock() + backoff }
          if (prior.cold) cooling.set(id, pace)
          else Object.assign(prior, pace)
        }
      }
    } finally { busy = false }
  }
}
