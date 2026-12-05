// The parent passes a private directory inside a temporary archive of B.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [repo, data, window] = process.argv.slice(2)
const src = join(repo, 'packages/notification-ingress/src')
const { NotificationIdempotencyStore } = await import(pathToFileURL(join(src, 'idempotency.js')))
const { createDeliverHandler } = await import(pathToFileURL(join(src, 'deliver-handler.js')))
const caller = 'fixture'
const authorization = 'Basic ' + Buffer.from('fixture:test-only').toString('base64')
const payload = { requestId: 'req_fixture', agentId: 'agt_fixture', sessionMode: 'main', message: 'fixture' }
let clock = Date.UTC(2026, 0, 1)
const stores = (dir) => new NotificationIdempotencyStore({
  storeFile: join(dir, 'store.json'), now: () => new Date(clock).toISOString(), clockMs: () => clock,
  retentionMs: 1000, sweepIntervalMs: 0,
})
const record = (store) => store.lookup(caller, payload.requestId)?.state ?? 'absent'
const ledger = (dir) => join(dir, 'router.jsonl')
const calls = (dir) => existsSync(ledger(dir)) ? readFileSync(ledger(dir), 'utf8').trimEnd().split('\n').length : 0
const halt = (dir, phase) => {
  writeFileSync(join(dir, 'stop-point'), phase)
  process.kill(process.pid, 'SIGKILL')
}

function handler(store, dir, onEntry = () => ({ accepted: true, sessionId: 'main' })) {
  return createDeliverHandler({
    store, verifier: { verify: async () => ({ ok: true, callerPrincipalId: caller, callerName: caller }) },
    loadAuth: () => ({ ok: true, config: { routerDeadlineMs: 5000 } }), deliverReady: true,
    router: { deliver: async (received) => {
      assert.equal(JSON.parse(readFileSync(join(dir, 'store.json'))).records[caller][received.requestId].state, 'reserved')
      appendFileSync(ledger(dir), JSON.stringify(received) + '\n')
      return onEntry()
    } },
  })
}

async function crashChild(dir, target) {
  const store = stores(dir)
  if (target === 'W1') halt(dir, target)
  if (target === 'W2') {
    const reserve = store.reserve.bind(store)
    store.reserve = async (request) => {
      assert.equal((await reserve(request)).outcome, 'new')
      halt(dir, target)
    }
  }
  if (target === 'W4') {
    store.settle = async (request) => {
      assert.equal(request.state, 'delivered')
      halt(dir, target)
    }
  }
  const send = handler(store, dir, () => {
    if (target === 'W3') halt(dir, target)
    return { accepted: true, sessionId: 'main' }
  })
  assert.equal((await send(authorization, payload)).body.outcome, 'delivered')
  assert.equal(target, 'W5')
  halt(dir, target)
}

async function observe() {
  const rows = {}
  for (const name of ['W1', 'W2', 'W3', 'W4', 'W5']) {
    const dir = join(data, name)
    mkdirSync(dir, { recursive: true })
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), repo, dir, name], {
      timeout: 60000, encoding: 'utf8',
    })
    assert.ifError(child.error)
    assert.equal(child.signal, 'SIGKILL', child.stderr)
    assert.equal(readFileSync(join(dir, 'stop-point'), 'utf8'), name)
    const store = stores(dir)
    rows[name] = record(store) + '/' + calls(dir)
    store.stop()
  }
  for (const name of ['delivered', 'refused', 'unknown', 'expiry']) {
    const dir = join(data, name)
    mkdirSync(dir, { recursive: true })
    let store = stores(dir)
    const send = handler(store, dir, () => {
      if (name === 'refused') throw Object.assign(new Error('fixture'), { code: 'AGENT_NOT_FOUND' })
      if (name === 'unknown') throw new Error('fixture')
      return { accepted: true, sessionId: 'main' }
    })
    const first = await send(authorization, payload)
    assert.equal(first.status, name === 'refused' ? 404 : 200)
    if (name === 'expiry') {
      clock += 1001
      await store.sweepNow()
      assert.equal(record(store), 'absent')
      await send(authorization, payload)
      rows.expiry = record(store) + '/' + calls(dir)
    } else {
      assert.equal((await send(authorization, payload)).status, first.status)
      const conflict = await send(authorization, { ...payload, message: 'different' })
      assert.equal(conflict.status, 409)
      store.stop()
      store = stores(dir)
      const replay = handler(store, dir)
      assert.equal((await replay(authorization, payload)).status, first.status)
      rows['replay/' + name] = record(store) + '/' + calls(dir)
    }
    store.stop()
  }
  const dir = join(data, 'concurrency')
  mkdirSync(dir, { recursive: true })
  const store = stores(dir)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const send = handler(store, dir, async () => {
    entered.resolve()
    await release.promise
    return { accepted: true, sessionId: 'main' }
  })
  const first = send(authorization, payload)
  await entered.promise
  const joiners = Array.from({ length: 7 }, () => send(authorization, payload))
  // Each immediate verifier promise runs its continuation before this turn ends.
  await new Promise((resolve) => setImmediate(resolve))
  release.resolve()
  const batch = await Promise.all([first, ...joiners])
  for (const result of batch) assert.deepEqual(result, batch[0])
  const late = await send(authorization, payload)
  assert.equal(late.body.duplicate, true)
  assert.equal(late.body.outcome, 'delivered')
  assert.equal(calls(dir), 1)
  assert.equal(record(store), 'delivered')
  store.stop()
  return { rows, event_gated_concurrency: { requests_in_flight: batch.length, distinct_in_flight_responses: 1,
    later_replay_duplicate: late.body.duplicate, calls_including_replay: calls(dir) } }
}

if (window) await crashChild(data, window)
else console.log(JSON.stringify(await observe()))
