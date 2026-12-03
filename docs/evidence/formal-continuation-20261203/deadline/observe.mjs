// Inputs are private directories under run.py's temporary B archive.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [work, cases] = process.argv.slice(2)
const load = (name) => import(pathToFileURL(join(work, 'packages/notification-ingress/src', name)))
const { loadAuthConfig, NOTIFICATION_RESOURCE } = await load('auth.js')
const { NotificationIdempotencyStore } = await load('idempotency.js')
const { createDeliverHandler } = await load('deliver-handler.js')
const bounds = [1, 300000, 2147483647, 2147483648]
const nativeSet = globalThis.setTimeout
const nativeClear = globalThis.clearTimeout
const warnings = []
process.on('warning', (w) => warnings.push([w.name, w.message]))
const native = {}
for (const n of bounds) {
  const timer = nativeSet(() => {}, n)
  // In v25.6.1 timers.setTimeout passes this exact field to insert().
  native[n] = timer._idleTimeout
  nativeClear(timer)
}
await new Promise((ready) => setImmediate(ready))

const caller = 'fixture-forum'
const header = 'Basic ' + Buffer.from(caller + ':synthetic').toString('base64')
const body = { agentId: 'agt_a', requestId: 'req_fixture', sessionMode: 'main', message: 'test' }

async function scenario(n, reply, deadlineFirst) {
  const dir = join(cases, String(n), reply, deadlineFirst ? 'deadline-first' : 'router-first')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'auth.json')
  writeFileSync(file, JSON.stringify({
    authServiceOrigin: 'https://auth.invalid', audience: NOTIFICATION_RESOURCE,
    allowlist: { 'svc-forum': caller, 'svc-workflow': 'fixture-workflow' },
    ...(n === 300000 ? {} : { routerDeadlineMs: n }),
  }), { mode: 0o600 })
  const loadAuth = () => loadAuthConfig(file)
  assert.equal(loadAuth().config.routerDeadlineMs, n)
  const storeFile = join(dir, 'store.json')
  const store = new NotificationIdempotencyStore({ storeFile, sweepIntervalMs: 0 })
  const disk = () => JSON.parse(readFileSync(storeFile)).records[caller][body.requestId]
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let calls = 0
  const send = createDeliverHandler({
    loadAuth, store, deliverReady: true, verifier: { verify: async () => ({ ok: true, callerPrincipalId: caller }) },
    router: { deliver: () => { calls++; entered.resolve(); return gate.promise } },
  })
  // Separate normalization (native test above) from deterministic callback order.
  // The only timer on this isolated path is the attempt's deadline.
  const handle = { unref() {} }
  let callback, forwarded, cancelled = false
  globalThis.setTimeout = (cb, ms) => {
    assert.equal(callback, undefined)
    callback = cb
    forwarded = ms
    return handle
  }
  globalThis.clearTimeout = (timer) => {
    assert.equal(timer, handle)
    cancelled = true
  }
  try {
    const pending = send(header, body)
    await entered.promise
    assert.equal(disk().state, 'reserved')
    if (deadlineFirst) callback()
    if (reply === 'accepted') gate.resolve({ accepted: true, sessionId: 'main' })
    else if (reply === 'refused') gate.reject(Object.assign(new Error('fixture'), { code: 'AGENT_NOT_FOUND' }))
    else gate.reject(new Error('fixture'))
    const response = await pending
    // A router win cancels this timer. The callback is no longer eligible.
    if (!deadlineFirst) assert.equal(cancelled, true)
    await new Promise((ready) => setImmediate(ready))
    await store.queue
    const late = store.evidenceLines().filter((event) => event.kind === 'late_settled')
    if (late.length) assert.equal(late[0].settled, reply === 'accepted' ? 'resolved' : 'rejected')
    const record = disk()
    const projected = response.body.outcome ?? (response.body.error?.code === 'AGENT_NOT_FOUND' ? 'failed_no_admission' : null)
    assert.equal(projected, record.state)
    const retry = await send(header, body)
    assert.equal(response.status, retry.status)
    assert.equal(calls, 1)
    assert.deepEqual(record, disk())
    store.stop()
    const reopened = new NotificationIdempotencyStore({ storeFile, sweepIntervalMs: 0 })
    try { assert.deepEqual(reopened.lookup(caller, body.requestId), record) }
    finally { reopened.stop() }
    return { actual: [record.state, record.outcomeUnknown?.source ?? '-', response.status, late.length].join('/'), forwarded }
  } finally {
    globalThis.setTimeout = nativeSet
    globalThis.clearTimeout = nativeClear
    store.stop()
  }
}

const races = {}, forwarded = {}
for (const n of bounds) for (const reply of ['accepted', 'refused', 'ambiguous']) {
  for (const order of ['deadline-first', 'router-first']) {
    const key = [n, reply, order].join('/')
    const observation = await scenario(n, reply, order === 'deadline-first')
    races[key] = observation.actual
    forwarded[key] = observation.forwarded
  }
}
const embedded = process.binding('natives') // Version-pinned diagnostic boundary.
const sha = (s) => createHash('sha256').update(s).digest('hex')
console.log(JSON.stringify({ native, warnings, races, forwarded, embedded_sources: {
  timers: sha(embedded.timers), internal_timers: sha(embedded['internal/timers']),
} }))
