import { check, digest, hash, same, uuid } from '../../packages/broker/src/capabilities/workflow/trace-wire/wire.js'

/** An independent replay from the fsynced audit frames. Compare the physical
 * release history with the receipts returned by the machine reader. */
export function replayAudit(rows,receipts,reader) {
  const releases = new Map()
  const holds = new Set()
  const previous = new Map()
  const deliveries = new Set()
  const verified = []
  const finished = new Set()
  const counts = new Map()
  let hold
  const inc = key => counts.set(key,(counts.get(key) ?? 0)+1)
  for (const row of rows) {
    const { action,outcome } = row
    inc(action)
    if (outcome) inc(action+'_'+outcome)
    if (action === 'HELD') {
      check(!hold && !holds.has(uuid(row.holdId)))
      holds.add(row.holdId)
      hold = {id:row.holdId,rangeKey:hash([row.snapshotId,row.manifestDigest,row.range]),
        end:row.range.partition === 'finished'}
    } else if (action === 'RECEIVER') {
      const {releaseId,subject,policyDigest,rangeKey,viewer,replayOf} = row
      check(hold && hold.rangeKey === digest(rangeKey) && digest(subject) && digest(policyDigest) && digest(viewer))
      const binding = {subject,policyDigest,rangeKey,viewer,replayOf}
      const prior = releases.get(uuid(releaseId))
      if (!prior) {
        check(!hold.releaseId && (outcome === 'READY' || outcome === 'ABORTED'))
        check((previous.get(rangeKey) ?? null) === replayOf)
        hold.releaseId = releaseId
      } else {
        check(hold.releaseId === releaseId && same(prior.binding,binding))
        check(prior.outcome === 'READY' ? ['COMMITTED','ABORTED'].includes(outcome) :
          prior.outcome === 'COMMITTED' && ['UNKNOWN','DELIVERED'].includes(outcome))
      }
      if (outcome === 'COMMITTED') previous.set(rangeKey,releaseId)
      releases.set(releaseId,{binding,outcome})
    } else if (action === 'RELEASED' || action === 'UNKNOWN') {
      check(hold && hold.id === row.holdId)
      const last = releases.get(hold.releaseId)
      if (action === 'UNKNOWN') check(last?.outcome === 'UNKNOWN')
      else {
        check(last?.outcome === outcome && ['ABORTED','DELIVERED'].includes(outcome))
        if (hold.end && outcome === 'DELIVERED') {
          check(!finished.has(last.binding.subject))
          finished.add(last.binding.subject)
        }
      }
      hold = undefined
    } else if (action === 'VERIFIED') {
      check(!hold && !deliveries.has(uuid(row.deliveryId)) && !verified.includes(digest(row.receipt)))
      check(finished.size === verified.length+1 &&
        finished.has(hash([reader.authEpoch,reader.actorPrincipalId,row.deliveryId])))
      deliveries.add(row.deliveryId)
      verified.push(row.receipt)
    }
  }
  check(!hold && finished.size === verified.length && same(verified,receipts))
  return Object.fromEntries(counts)
}
