import {
  SOURCES, check, uuid, same, hash, fields, ordinal, clone, PAGE_BYTES, encode,
} from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { receiptBody } from './recipient.js'

export function documentPage(partition, payload) {
  check(['manifest','finished'].includes(partition))
  return { payload, cursor:null, range:{partition, firstOrdinal:'0', itemCount:'1', pageDigest:hash(payload)} }
}

export function* contentPages({ cut }) {
  for (const id of SOURCES) {
    for (const {range,cursor,id:location} of cut.sources[id].pages) {
      yield {range, cursor, payload:cut.store.read(location)}
    }
  }
}

export function verifyReceipt(receipt, state, scope, trust, consumed) {
  const { manifest, manifestDigest } = state
  const value = trust.verify('receiver','RECEIPT',receipt)
  check(manifestDigest === hash(manifest) && manifest.snapshotId === state.snapshotId &&
    same(value,receiptBody(scope,manifest,manifestDigest,value.receiptId)), 'DIGEST_MISMATCH')
  check(!consumed.has(value.receiptId) && !consumed.has(scope.deliveryId))
  consumed.add(value.receiptId)
  consumed.add(scope.deliveryId)
  return clone(receipt)
}

/** The only irreversible hop is a synchronous write to a registered private
 * descriptor. The signed holds outlive it; an uncertain write permanently
 * fences this installation. No application-supplied callback gets a page. */
export async function deliver(state, grant, config, page, consumed) {
  const { snapshotId,manifestDigest,cut } = state
  const { trust,receiver,access } = config
  const { range,cursor,payload } = page
  const holds = []
  let attempted = false
  let outcome = 'ABORTED'
  let expiresAt = state.expiresAt
  check(encode(payload).length <= PAGE_BYTES && grant.active())
  const detail = { snapshotId,manifestDigest,range }
  let acquiring = false
  try {
    for (const id of SOURCES) {
      check(grant.active(),'INTERRUPTED')
      const {sourceSnapshotId,request} = cut.sources[id]
      acquiring = true
      const result = await request('hold',{sourceSnapshotId,...detail})
      const {holdId,expiresAt:until} = fields(result,'holdId expiresAt')
      holds.push({sourceSnapshotId,request,holdId:uuid(holdId)})
      expiresAt = Math.min(expiresAt,Number(ordinal(until,1)))
      acquiring = false
    }
    const reply = await grant.deliver({...detail,expiresAt}, (id,deadline,authorize) => {
      trust.assertCurrent()
      check(receiver.available() && grant.active() && cut.clock() < expiresAt,'INTERRUPTED')
      return receiver.accept({scope:grant.scope,releaseId:id,...detail,cursor,payload},deadline,() => {
        trust.assertCurrent()
        check(receiver.available() && grant.active() && cut.clock()+50 < deadline,'INTERRUPTED')
        authorize()
        attempted = true
      })
    },async (sent,releaseId) => {
      check(sent === releaseId)
      const answer = await receiver.confirm(releaseId)
      check(cut.clock() < expiresAt && receiver.available(),'INTERRUPTED')
      if (range.partition === 'finished') {
        const {receipt,counts} = fields(answer,'receipt counts')
        const verified = verifyReceipt(receipt,state,grant.scope,trust,consumed)
        for (const k of ['bytes','members','modelRequests','objects','toolCalls','toolTransports',
          'modelRetries','modelFailures','workflowAttempts','sessionRows','sessions']) {
          check(counts[k] === state.manifest.coverage[k],'DIGEST_MISMATCH')
        }
        check(counts.submissionTraces === String(config.witnesses.svcCheckpoint.submissionIds.length),'INDEX_LAG')
        check(counts.sessions === String(state.manifest.participants.length) &&
          BigInt(counts.sessionRows) >= BigInt(counts.sessions))
        return {receipt:verified,counts}
      }
      check(same(answer,{accepted:releaseId}),'INTERRUPTED')
      return answer
    })
    outcome = 'DELIVERED'
    return reply
  } catch (error) {
    if (attempted) outcome = 'UNKNOWN'
    throw error
  } finally {
    let failed = acquiring || outcome === 'UNKNOWN'
    for (const {sourceSnapshotId,request,holdId} of holds.reverse()) {
      try {
        const result = await request('release',{sourceSnapshotId,holdId,outcome})
        if (result.released !== true) failed = true
      } catch { failed = true }
    }
    if (failed) access.stop()
    check(!failed && grant.active(), 'INTERRUPTED')
  }
}
