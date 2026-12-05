// Run with Node v25.6.1: node --no-warnings replay.mjs /path/to/dsh-agent-core
// Uses a fixed local Git snapshot, synthetic OAuth reply, temp store, no network.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(process.version, 'v25.6.1')
const revision = '372d5896d130812ec265e7097b62c63f55d4c536'
const repo = resolve(process.argv[2] ?? '.')
const root = mkdtempSync(join(tmpdir(), 'deadline-readback-'))
const warnings = []
process.on('warning', (w) => warnings.push({ name: w.name, message: w.message }))
const guard = setTimeout(() => { throw new Error('Missing test event after 20 seconds') }, 20000)

try {
  const source = 'packages/notification-ingress'
  const archive = execFileSync('git', ['-C', repo, 'archive', revision, source])
  execFileSync('tar', ['-xf', '-', '-C', root], { input: archive })
  const module = (name) => import(pathToFileURL(join(root, source, 'src', name)))
  const { loadAuthConfig, createServiceAuthVerifier, NOTIFICATION_RESOURCE } = await module('auth.js')
  const { NotificationIdempotencyStore } = await module('idempotency.js')
  const { createDeliverHandler } = await module('deliver-handler.js')
  const payload = { agentId: 'agt_a', requestId: 'req_fixture', sessionMode: 'main', message: 'test' }
  const caller = 'fixture-forum'
  const credential = 'Basic ' + Buffer.from(caller + ':test-only').toString('base64')
  const fresh = (dir) => new NotificationIdempotencyStore({ storeFile: join(dir, 'store.json'), sweepIntervalMs: 0 })
  function scenario(name, override) {
    const dir = join(root, name)
    mkdirSync(dir, { mode: 0o700 })
    const configFile = join(dir, 'auth.json')
    writeFileSync(configFile, JSON.stringify({
      authServiceOrigin: 'https://auth.invalid', audience: NOTIFICATION_RESOURCE,
      allowlist: { 'svc-forum': caller, 'svc-workflow': 'fixture-workflow' },
      ...(override === undefined ? {} : { routerDeadlineMs: override }),
    }), { mode: 0o600 })
    const loadAuth = () => loadAuthConfig(configFile)
    const loaded = loadAuth()
    assert.equal(loaded.ok, true)
    const store = fresh(dir)
    const entered = Promise.withResolvers()
    const gate = Promise.withResolvers()
    let calls = 0
    const handle = createDeliverHandler({
      store, loadAuth, deliverReady: true,
      verifier: createServiceAuthVerifier({ fetchImpl: async () => ({
        ok: true, status: 200, json: async () => ({ access_token: 'synthetic-only' }),
      }) }),
      router: { deliver: async () => { calls++; entered.resolve(); return await gate.promise } },
    })
    const evidence = () => readFileSync(join(dir, 'evidence.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    const disk = () => JSON.parse(readFileSync(join(dir, 'store.json'))).records[caller][payload.requestId]
    return { dir, store, entered, gate, handle, disk, evidence, calls: () => calls, loaded,
             first: handle(credential, payload) }
  }

  const normal = scenario('default')
  await normal.entered.promise
  const overflow = scenario('overflow', 2 ** 31)
  await overflow.entered.promise
  const early = await overflow.first
  const beforeRelease = { default: normal.disk().state, overflow: overflow.disk().state }
  assert.deepEqual(beforeRelease, { default: 'reserved', overflow: 'outcome_unknown' })
  assert.equal(early.body.outcome, 'outcome_unknown')
  assert.equal(overflow.disk().outcomeUnknown.source, 'router_deadline')
  for (const x of [normal, overflow]) x.gate.resolve({ accepted: true, sessionId: 'main' })
  const onTime = await normal.first
  assert.equal(onTime.body.outcome, 'delivered')
  while (!overflow.evidence().some((e) => e.kind === 'late_settled')) await delay(1)
  const observations = {}
  for (const [name, x, response] of [['default', normal, onTime], ['overflow', overflow, early]]) {
    const result = await x.handle(credential, payload)
    const diskAfter = x.disk().state
    const late = x.evidence().filter((event) => event.kind === 'late_settled').length
    x.store.stop()
    const reopened = fresh(x.dir)
    const restored = reopened.lookup(caller, payload.requestId).state
    reopened.stop()
    assert.equal(response.status, 200)
    assert.equal(result.status, 200)
    assert.equal(x.calls(), 1)
    assert.equal(result.body.duplicate, true)
    assert.equal(result.body.outcome, response.body.outcome)
    assert.equal(diskAfter, response.body.outcome)
    assert.equal(restored, diskAfter)
    assert.equal(late, name === 'overflow' ? 1 : 0)
    observations[name] = {
      config_accepted: x.loaded.ok, configured_ms: x.loaded.config.routerDeadlineMs,
      disk_before_router_gate_release: beforeRelease[name], first_http_status: response.status,
      response: response.body.outcome, disk_after_release: diskAfter, reopened: restored,
      late_settled_events: late, duplicate_response: result.body.outcome, router_calls: x.calls(),
    }
  }
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].name, 'TimeoutOverflowWarning')
  assert.match(warnings[0].message, /set to 1/)
  console.log(JSON.stringify({ revision, node: process.version, observations, warnings }, null, 2))
} finally {
  clearTimeout(guard)
  rmSync(root, { force: true, recursive: true })
}
