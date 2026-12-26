import { randomUUID } from 'node:crypto'
import { check, hash, same, TraceError, clone } from '../../workflow-trace-source/src/wire.js'
import { openFinal } from './closure.js'
import { openPageStore } from './pages.js'
import { deliver, contentPages, documentPage, verifyReceipt } from './delivery.js'

/** Bound to a single installed machine client and managed receiver. Raw
 * source bytes only cross the receiver port. A returned handle grants no
 * access by itself and is valid for one read in this invocation domain. */
export function createReader(config) {
  const {access,audit,trust} = config
  const consumed = new Set()
  let current
  let busy = false
  let shutting = false
  const denied = 'NOT_FOUND_OR_DENIED'
  function clear() {
    if (current) {
      current.grant.finish()
      current.store.close()
      clearTimeout(current.expiry)
      current = undefined
    }
  }
  function stop() {
    shutting = true
    access.quiesce()
    if (!busy) clear()
  }
  async function serialized(task) {
    check(!shutting && !access.blocked() && !busy,denied)
    busy = true
    try { return await task() }
    catch (error) {
      // Indeterminate or invalid evidence is never a partially usable
      // package. A denied request cannot enumerate any hidden source.
      const interrupted = current && error.code !== denied
      if (interrupted) stop()
      if (current && !current.grant.active()) clear()
      throw new TraceError(interrupted ? 'INTERRUPTED' : denied)
    } finally {
      busy = false
      if (shutting || access.blocked()) {
        clear()
        access.stop()
      }
    }
  }
  async function read(input) {
    return serialized(async () => {
      check(!current,denied)
      const grant = await access.begin(input)
      try {
        const store = openPageStore(config.scratch,512 * 1024 * 1024)
        current = { grant,store,handle:randomUUID() }
        const state = await openFinal(config,grant,store)
        current.state = state
        current.expiry = setTimeout(stop,Math.max(0,state.expiresAt - Date.now()))
        current.expiry.unref()
        return current.handle
      } catch (error) {
        grant.finish()
        throw error
      }
    })
  }
  function bound(handle) {
    check(current && current.handle === handle && current.grant.active(),denied)
    return current
  }
  async function directory(slot) {
    const {state,grant} = slot
    check(hash(state.manifest) === state.manifestDigest)
    await deliver(state,grant,config,documentPage('manifest',state.manifest))
    slot.sent = true
  }
  async function inspect(handle) {
    return serialized(async () => {
      const slot = bound(handle)
      await directory(slot)
      return { snapshotId:slot.state.snapshotId, complete:false, delivery:'PENDING' }
    })
  }
  async function consume(handle) {
    return serialized(async () => {
      const slot = bound(handle)
      const { state,grant } = slot
      const { manifestDigest,snapshotId,manifest } = state
      if (!slot.sent) await directory(slot)
      let pages = 0
      for (const page of contentPages(state)) {
        await deliver(state,grant,config,page)
        pages++
      }
      const end = documentPage('finished',{manifestDigest,snapshotId,EOF:true})
      const result = await deliver(state,grant,config,end)
      const finished = verifyReceipt(result.receipt,state,grant.scope,trust,consumed)
      const {counts} = result
      check(same(['bytes','members','modelRequests','objects','toolCalls'].map(k => counts[k]),
        ['bytes','members','modelRequests','objects','toolCalls'].map(k => manifest.coverage[k])))
      check(grant.active() && state.expiresAt > Date.now() && config.receiver.alive())
      check(audit.writeAudit({action:'VERIFIED',receipt:hash(finished),deliveryId:grant.scope.deliveryId}) === true)
      grant.beforeSeal()
      check(Date.now() < state.expiresAt,'SNAPSHOT_EXPIRED')
      const coverage = { ...clone(manifest.coverage), sourceOK:true, viewOK:true, delivery:'VERIFIED',
        sessionRows:counts.sessionRows,sessions:counts.sessions,pages:String(pages),complete:true }
      clear()
      return {coverage,finished}
    })
  }
  return Object.freeze({read,inspect,consume,stop,busy:() => busy || access.inFlight() !== 0})
}
