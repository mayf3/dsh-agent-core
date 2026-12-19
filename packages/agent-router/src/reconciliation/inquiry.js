/** Trusted startup only. Never replace a resident, even idle, process. */
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const unavailable = () => Object.assign(new Error('owner inquiry lifecycle unavailable'), { code: 'INQUIRY_FENCED' })

function syncDirectory(path) {
  const fd = openSync(dirname(path), 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function existing(path) {
  let stat
  try { stat = lstatSync(path) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw unavailable()
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o600 || stat.size > 512) throw unavailable()
  const value = readFileSync(path, 'utf8')
  if (!/^agt_[A-Za-z0-9_-]{1,124}$/.test(value)) throw unavailable()
  return value
}

function mark(path, agentId) {
  const fd = openSync(path, 'wx', 0o600)
  try { writeFileSync(fd, agentId); fsyncSync(fd) } finally { closeSync(fd) }
  syncDirectory(path)
}

// Count pre-resolution work as busy until even the recipient is known.
function observe(target, methods, state) {
  for (const key of methods) {
    const handle = target[key]
    target[key] = function (...args) {
      state.pending++
      try { return Promise.resolve(handle.apply(this, args)).finally(() => { state.pending-- }) }
      catch (error) { state.pending--; throw error }
    }
  }
}

export function inquiryWindow(path, enabled, log) {
  let active, blocked = existing(path), authority
  if (!enabled && !blocked) return undefined
  const state = { pending: 0 }
  if (blocked) log.error('Owner inquiry exit unverified. Affected Agent remains fenced.')

  function install(registry, store, definition) {
    const ordinary = registry.ensureRunning
    const routed = registry.ensureRunningForRoute
    const dispose = registry.dispose
    registry.ensureRunning = (id, ...args) => {
      if (blocked === id || state.stopping) return Promise.reject(unavailable())
      if (active?.id === id) return active.done.then(() => registry.ensureRunning(id, ...args))
      return ordinary(id, ...args)
    }
    registry.ensureRunningForRoute = (id, ...args) => {
      if (blocked === id || state.stopping) return Promise.reject(unavailable())
      if (active?.id === id) return Promise.resolve({ status: 'busy_mismatch' })
      return routed(id, ...args)
    }
    registry.dispose = async () => {
      state.stopping = true
      await active?.done
      return dispose()
    }
    if (!enabled) return
    function eligible(id) {
      store.assertBusinessAdmissionReady()
      return !state.stopping && !blocked && definition.getAgent(id)?.disabled === false &&
        !store.activeFenceForAgent(id) && !store.unresolvedRecoveryRecords().some(r => r.agentId === id)
    }
    function idle(id) {
      return !active && !state.pending && !registry.lifecycleSlots.has(id) && eligible(id)
    }
    async function exclusive(id, work) {
      if (!idle(id) || existing(path) !== null) throw unavailable()
      const gate = Promise.withResolvers()
      const slot = { state: 'INQUIRY', entryId: randomUUID(), processRef: null }
      active = { id, done: gate.promise }
      registry.lifecycleSlots.set(id, slot)
      let restored = false
      try {
        mark(path, id)
        const verify = () => {
          if (!eligible(id) || registry.lifecycleSlots.get(id) !== slot || existing(path) !== id) throw unavailable()
        }
        const result = await work(verify, () => { restored = true })
        if (!restored) throw unavailable()
        return result
      } finally {
        try {
          if (!restored || registry.lifecycleSlots.get(id) !== slot || existing(path) !== id) throw unavailable()
          unlinkSync(path)
          syncDirectory(path)
          registry.lifecycleSlots.delete(id)
        } catch {
          blocked = id
          log.error('Owner inquiry restoration failed. Agent fenced until verified exit.')
          throw unavailable()
        } finally {
          active = undefined
          gate.resolve()
        }
      }
    }
    authority = { idle, exclusive }
  }
  return {
    install,
    track(chain, ingress) {
      observe(chain, ['runTurnWithRouteChain', 'admitWithRouteChain'], state)
      observe(ingress, ['onIngress', 'onAuthenticatedFeishuIngress', 'deliver'], state)
    },
    wait(id, remaining) {
      if (id === blocked) throw unavailable()
      if (active?.id !== id) return
      return new Promise(resolve => {
        const timer = setTimeout(resolve, Math.max(1, remaining))
        active.done.then(() => { clearTimeout(timer); resolve() })
      })
    },
    idle: id => authority?.idle(id) === true,
    exclusive: (id, work) => authority.exclusive(id, work),
  }
}
