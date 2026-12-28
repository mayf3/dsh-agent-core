import { handoffSource, observedReview, sameHandoff, sameIssuedAttempt } from '../review.js'

// A later read of the opening version overwrites the eligible, pre-opening
// sample. Recover the latter from the SAME ordered ledger replay. This is
// a private projection keyed by the exact live revision, never a write,
// mutable retry permit or substitute for a successful current read.
const observed = new WeakMap()

export function projectSample(attempt, previous, event) {
  const r = attempt.readback
  if (r.status !== 'pending') return
  if (r.category === 'settlement' && event.observationBaseline !== undefined && observedReview(attempt)) {
    observed.set(r, structuredClone(attempt))
  } else if (observed.has(previous)) {
    observed.set(r, observed.get(previous))
  } else if (r.category === 'version' && attempt.judgment === 'run_ended_no_submission') {
    const prior = { ...attempt, readback: previous }
    if (handoffSource(prior) === 'ended') observed.set(r, structuredClone(prior))
  }
}

export function restartOrigin(a) {
  if (a?.readback?.status !== 'pending') return handoffSource(a) ? a : undefined
  const prior = observed.get(a.readback)
  if (prior && sameIssuedAttempt(a, prior)) return prior
}

// Repeat under the original append lock. A changed WAL prefix cannot rely
// on an observation held over from an earlier pass.
export function replaysOrigin(a, origin) {
  const prior = restartOrigin(a)
  return prior !== undefined && sameHandoff(prior, origin)
}
