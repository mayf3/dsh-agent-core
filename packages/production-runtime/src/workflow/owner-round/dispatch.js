/** CTR-OF-006. The Owner's write authority expires at the first of two
 * independent boundaries. A successful preflight cannot extend either. */
export const WRITER_METHODS = Object.freeze({
  classify: 'classify',
  custody: 'custody',
  resolve: 'resolve',
  escalate_to_human: 'escalateToHuman',
})

function stopped(clock, caseEnd, roundEnd) {
  const now = clock()
  if (!Number.isFinite(now)) return 'clock_invalid_not_sent'
  if (!(now < caseEnd)) return 'case_deadline_not_sent'
  if (!(now < roundEnd)) return 'round_deadline_not_sent'
  return null
}

// Each dispatch belongs to a single durable intent. The installed consumer
// provides the real writer only after its final asynchronous authority check.
// A timer winning the I/O race cannot cancel a pending host lookup by itself.
export async function dispatchWrite({
  prepared, basis, bounded, clock, caseEnd, roundEnd, withWriteAccess,
}) {
  let reason = stopped(clock, caseEnd, roundEnd)
  if (reason) return { sent: false, code: reason }
  const context = { idempotencyKey: prepared.key }
  let armed = true
  let sent = false
  function start(writer) {
    if (!armed) return
    armed = false
    if (typeof writer !== 'function') return
    reason = stopped(clock, caseEnd, roundEnd)
    if (reason) return
    // No async boundary between this check and entering the actual writer.
    // A synchronous throw from the writer is also an uncertain submission.
    sent = true
    return writer(prepared.args, context)
  }
  let call
  let active = true
  const permitted = () => active && stopped(clock, caseEnd, roundEnd) === null
  try {
    call = await bounded(() => withWriteAccess(WRITER_METHODS[prepared.operation], start, permitted, basis))
  } finally {
    active = false
    armed = false
  }
  if (sent) return { sent: true, call }
  return { sent: false, code: reason ?? stopped(clock, caseEnd, roundEnd) ?? 'write_access_not_sent' }
}
