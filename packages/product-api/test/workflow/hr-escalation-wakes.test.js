// CTR-WTE-001/002/007/008. Use the real Product API request listener and a
// private on-disk store. Only the listening socket and external Svc are fakes.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { Server } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { spawnSync } from 'node:child_process'
import {
  apply, createHrEscalationWakeAccess, createHrEscalationWakeStore,
  HR_ESCALATION_WAKE_PATH, hrEscalationRequestId, handleHrEscalationWakeRequest, runHrEscalationStartupRecovery,
} from '../../src/index.js'
import { createStubTokenVerifier } from '../../src/scheduler-auth.js'

const service = { principalId: 'svc-workflow', principalType: 'service', clientId: 'client-workflow' }
const principal = { ...service, scopes: new Set(['workflow.execute']) }
const verifier = createStubTokenVerifier({
  'test-credential': principal,
  wrongScope: { ...principal, scopes: ['workflow.read'] },
  wrongClient: { ...principal, clientId: 'other' },
  wrongId: { ...principal, principalId: 'other' },
  wrongType: { ...principal, principalType: 'human' },
})
const payload = {
  phase: 'HR_ESCALATION',
  workflowInstanceId: '62bb7035-bb70-4c7a-a391-607eac8910ab',
  nodeVisitId: 'f5a7cce4-1d71-47cd-9834-f8056db98fed',
  ownerPrincipalId: null, targetAgentId: 'agt_test',
  reason: 'AGENT_DISABLED', generation: 3, deadlineAt: '2026-12-17T15:42:17.000Z',
}
payload.requestId = hrEscalationRequestId(payload)
const enabled = { workflowTimerEscalationEnabled: true }

function privateDir(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'hr-wakes-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function request({ body = payload, method = 'POST', peer = '127.0.0.1', token = 'test-credential', query = '' } = {}) {
  return Object.assign(Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]), {
    url: HR_ESCALATION_WAKE_PATH + query, method, socket: { remoteAddress: peer },
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
}

function mount(t, config = {}, extra = {}) {
  const services = new Map(Object.entries({
    agentRouter: {}, agentDefinition: {}, workflowExecutionTokenVerifier: verifier,
    hrEscalationTrustedSvc: service, ...extra,
  }))
  const ctx = {
    get: name => services.get(name),
    provide: (name, value) => services.set(name, value),
    effect: fn => t.after(fn()),
  }
  let handler
  const listen = t.mock.method(Server.prototype, 'listen', function () {
    handler = this.listeners('request')[0]
    return this
  })
  const api = apply(ctx, config)
  listen.mock.restore()
  async function send(options, onResponse = () => {}) {
    let status, body
    await handler(request(options), {
      setHeader() {},
      writeHead(code) { status = code; onResponse(code) },
      end(data) { body = JSON.parse(data) },
    })
    return { status, body }
  }
  return { api, send }
}

test('default-off mount and explicit rollback refuse injected access and never open or resume the store', async t => {
  const original = process.env.WORKFLOW_TIMER_ESCALATION_ENABLED
  t.after(() => {
    if (original === undefined) delete process.env.WORKFLOW_TIMER_ESCALATION_ENABLED
    else process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = original
  })
  delete process.env.WORKFLOW_TIMER_ESCALATION_ENABLED
  const dir = join(privateDir(t), 'private')
  let calls = 0
  const hrEscalation = { dir, enabled: true, deliver: () => { calls++ } }
  const extra = { workflowExecutionAccess: { hrEscalationWake: () => { calls++ } } }
  const off = mount(t, { hrEscalation }, extra)
  assert.equal((await off.send()).status, 503)
  assert.equal(fs.existsSync(dir), false)
  process.env.WORKFLOW_TIMER_ESCALATION_ENABLED = 'true'
  const on = mount(t, { hrEscalation: { dir } })
  assert.equal((await on.send()).status, 200)
  const rollback = mount(t, { workflowTimerEscalationEnabled: false, hrEscalation }, extra)
  assert.equal(rollback.api.hrEscalationStartupRecovery, null)
  assert.equal((await rollback.send()).status, 503)
  assert.equal((await on.api.hrEscalationAccess.listUndispatched()).records.length, 1)
  const disabled = { dir, workflowTimerEscalationEnabled: false, deliver: hrEscalation.deliver }
  const access = createHrEscalationWakeAccess(disabled)
  assert.equal((await access.startupRecovery).status, 503)
  assert.equal((await access.recoverUndispatched(disabled)).status, 503)
  assert.equal((await runHrEscalationStartupRecovery({ ...disabled, store: access.store })).status, 503)
  assert.equal(calls, 0)
})

test('restricted HR ingress checks method, loopback, workflow verifier, scope and exact Svc identity', async t => {
  let calls = 0
  const access = { hrEscalationWake: () => { calls++ } }
  const { send } = mount(t, enabled, { hrEscalationWakeAccess: access })
  assert.equal((await send({ method: 'GET' })).status, 405)
  assert.equal((await send({ peer: '10.20.30.40' })).status, 403)
  for (const token of [null, 'unknown']) assert.equal((await send({ token })).status, 401)
  for (const token of ['wrongScope', 'wrongType', 'wrongId', 'wrongClient']) {
    assert.equal((await send({ token })).status, 403)
  }
  const noVerifier = mount(t, enabled, {
    workflowExecutionTokenVerifier: null, schedulerTokenVerifier: verifier, hrEscalationWakeAccess: access,
  })
  assert.equal((await noVerifier.send()).status, 401)
  const generic = mount(t, enabled, { workflowExecutionAccess: () => { calls++ } })
  assert.equal((await generic.send()).status, 503)
  assert.equal(calls, 0)
})

test('closed schema, exact request key and no query parameters are enforced before persistence', async t => {
  let calls = 0
  const { send } = mount(t, enabled, { hrEscalationWakeAccess: { hrEscalationWake: () => { calls++ } } })
  assert.equal((await send({ query: '?debug=1' })).status, 400)
  for (const body of [
    '{', 'x'.repeat(64001), null, [], {}, { ...payload, requestId: 'wrong-key' },
    { ...payload, phase: 'OWNER_FOLLOWUP' }, { ...payload, generation: 0 },
    { ...payload, nodeVisitId: 'x' }, { ...payload, deadlineAt: '2026-02-30T00:00:00Z' },
    { ...payload, reason: 'unexpected' }, { ...payload, conversation: 'private body' },
    { ...payload, targetAgentId: 'Bearer test-credential' }, { ...payload, ownerPrincipalId: 'secret=private' },
  ]) {
    assert.equal((await send({ body })).status, 400)
  }
  assert.equal(calls, 0)
})

// Observe the actual filesystem calls, including the inode used for exclusive
// publication, rather than a fake store's promise to have synced the record.
function observePublication(t, path, { failSync = false } = {}) {
  const { fsyncSync, linkSync } = fs
  const timeline = []
  const synced = new Set()
  t.mock.method(fs, 'fsyncSync', fd => {
    const stat = fs.fstatSync(fd)
    if (stat.isDirectory() && timeline.at(-1) === 'link') {
      if (failSync) throw new Error('directory fsync failed')
      fsyncSync(fd)
      timeline.push('directory sync')
    } else {
      fsyncSync(fd)
      if (stat.isFile()) synced.add(stat.ino)
    }
  })
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === path) {
      if (synced.has(fs.statSync(from).ino)) timeline.push('file sync')
      timeline.push('link')
    }
    linkSync(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  return timeline
}

test('ACK follows record fsync, exclusive publication and directory fsync, then duplicates reuse the same record', async t => {
  const dir = privateDir(t)
  const { api, send } = mount(t, { ...enabled, hrEscalation: { dir } })
  const path = api.hrEscalationAccess.store.recordPath(payload.requestId)
  const timeline = observePublication(t, path)
  const response = await send({}, status => timeline.push(status))
  assert.deepEqual(response, { status: 200, body: { ok: true, requestId: payload.requestId } })
  assert.deepEqual(timeline, ['file sync', 'link', 'directory sync', 200])
  assert.equal(fs.statSync(path).mode & 0o777, 0o600)
  const before = fs.readFileSync(path, 'utf8')
  assert.deepEqual(JSON.parse(before).service, service)
  for (const r of await Promise.all([send(), send(), send()])) assert.deepEqual(r, response)
  assert.equal((await send({ body: { ...payload, ownerPrincipalId: 'other' } })).status, 409)
  const restarted = createHrEscalationWakeStore({ dir })
  assert.equal((await restarted.accept(payload, { service })).reused, true)
  assert.equal((await restarted.accept(payload, { service: { ...service, clientId: 'other' } })).status, 409)
  assert.equal(fs.readFileSync(path, 'utf8'), before)
  assert.doesNotMatch(before, /Bearer|test-credential/)
  assert.equal(fs.readdirSync(dir).filter(name => name.startsWith('record-')).length, 1)
})

test('directory fsync failure fails closed with 503 and preserves the record for inspection', async t => {
  const dir = privateDir(t)
  const { api, send } = mount(t, { ...enabled, hrEscalation: { dir } })
  const path = api.hrEscalationAccess.store.recordPath(payload.requestId)
  const timeline = observePublication(t, path, { failSync: true })
  assert.equal((await send({}, status => timeline.push(status))).status, 503)
  assert.deepEqual(timeline, ['file sync', 'link', 503])
  assert.ok(fs.existsSync(path))
})

test('corrupt storage, incomplete acceptance or thrown storage errors never receive a success ACK', async t => {
  const dir = privateDir(t)
  const { api, send } = mount(t, { ...enabled, hrEscalation: { dir } })
  const path = api.hrEscalationAccess.store.recordPath(payload.requestId)
  fs.writeFileSync(path, 'corrupt', { mode: 0o600 })
  assert.equal((await send()).status, 503)
  assert.equal((await api.hrEscalationAccess.scanRecovery()).corrupt.length, 1)
  assert.equal(fs.readFileSync(path, 'utf8'), 'corrupt')
  for (const hrEscalationWake of [() => ({ ok: true }), () => { throw new Error('Bearer test-credential') }]) {
    const broken = mount(t, enabled, { workflowExecutionAccess: { hrEscalationWake } })
    const response = await broken.send()
    assert.equal(response.status, 503)
    assert.doesNotMatch(JSON.stringify(response), /test-credential/)
  }
})

test('crash after acceptance and processor acquisition resumes once, despite concurrent recovery', async t => {
  const dir = privateDir(t)
  const moduleUrl = new URL('../../src/hr-escalation-store.js', import.meta.url)
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createHrEscalationWakeStore } from '${moduleUrl.href}'
    const store = createHrEscalationWakeStore({ dir: ${JSON.stringify(dir)} })
    if (!(await store.accept(${JSON.stringify(payload)}, { service: ${JSON.stringify(service)} })).ok) process.exit(1)
    if (!(await store.acquireProcessor()).ok) process.exit(2)
    process.exit(0)
  `], { encoding: 'utf8', timeout: 15000 })
  assert.equal(child.status, 0, child.stderr)
  const other = createHrEscalationWakeStore({ dir })
  assert.equal((await other.scanRecovery()).acceptedUndispatched.length, 1)
  const seen = []
  const deliver = async wake => { seen.push(wake); return { ok: true, ref: 'private-chat' } }
  const access = createHrEscalationWakeAccess({ dir, ...enabled, deliver })
  const contender = other.recoverUndispatched({ deliver })
  assert.equal((await access.startupRecovery).dispatched, 1)
  assert.equal((await contender).code, 'processor_busy')
  assert.deepEqual(seen, [payload])
  assert.equal((await other.recoverUndispatched({ deliver })).dispatched, 0)
  const scan = await other.scanRecovery()
  assert.equal(scan.dispatched.length, 1)
  assert.doesNotMatch(JSON.stringify(scan), /private-chat/)
})

test('live dispatch follows durable acceptance once, with redacted ingress, store and failure audits', async t => {
  const dir = privateDir(t)
  const fields = []
  const log = (event, summary) => fields.push(summary)
  let calls = 0
  const access = createHrEscalationWakeAccess({
    ...enabled, dir, log, trustedSvc: service,
    deliver() {
      calls++
      throw Object.assign(new Error('Bearer test-credential private chat body'), { code: 'secret_callback' })
    },
  })
  await access.startupRecovery
  const url = new URL(HR_ESCALATION_WAKE_PATH, 'http://127.0.0.1')
  const invoke = () => handleHrEscalationWakeRequest({ req: request(), url, access, verifier, log, ...enabled })
  const responses = await Promise.all([invoke(), invoke(), invoke()])
  assert.ok(responses.every(response => response.status === 200))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 1)
  const record = await access.readRecord(payload.requestId)
  assert.equal(record.record.lastErrorCode, 'dispatch_failed')
  assert.equal(record.record.state, 'ACCEPTED')
  for (const [event, status] of [
    ['hr_escalation_store', 'accepted'], ['hr_escalation_store', 'reused'],
    ['hr_escalation_wake', 'accepted'], ['hr_escalation_dispatch', 'dispatch_failed'],
  ]) {
    const summary = fields.find(field => field.event === event && field.status === status)
    assert.equal(summary?.redacted, true)
    for (const key of ['requestId', 'workflowInstanceId', 'nodeVisitId', 'reason', 'generation']) {
      assert.equal(summary[key], payload[key])
    }
  }
  assert.doesNotMatch(JSON.stringify([fields, record]), /Bearer|test-credential|private chat|secret_callback/)
})
