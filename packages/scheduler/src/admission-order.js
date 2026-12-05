/**
 * Prefer jobs least recently admitted, derived from the existing durable ledger.
 * A successful reserve appends its occurrence, so it cannot repeatedly overtake
 * a continuously eligible waiting job in a finite competing set. Array order
 * survives restart and distinguishes admissions with equal wall-clock times.
 *
 * This is only candidate ordering. The existing locked reserve remains the
 * authority for due/revision/fence checks; no old slot is restored or replayed.
 */
export function orderJobsByLastAdmission(jobs, occurrences) {
  const lastAdmission = new Map()
  for (const [index, occurrence] of occurrences.entries()) {
    lastAdmission.set(occurrence.jobId, index)
  }
  return jobs
    .map((job, order) => ({ job, order, last: lastAdmission.get(job.id) ?? -1 }))
    .sort((a, b) => a.last - b.last || a.order - b.order)
    .map(({ job }) => job)
}
