import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { chmodSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { setup } from './owner-inquiry-setup.js'
import { initializeOwnerInquiryStore, mountOwnerInquiry, createOwnerInquiryHandler } from '../../src/owner-inquiry/runtime.js'
import { sha256 } from '../../src/owner-inquiry/protocol.js'

async function http(f, body, override = {}) {
  const req = Readable.from([Buffer.from(body)])
  Object.assign(req, {
    url: '/v1/owner-inquiry/resolve', method: 'POST',
    socket: { localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' },
    headers: { authorization: f.basic, 'content-type': 'application/json' },
    headersDistinct: { authorization: [f.basic], 'content-type': ['application/json'] }, ...override,
  })
  const res = {
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(payload) { this.body = JSON.parse(payload) },
  }
  const handled = await createOwnerInquiryHandler(f.service)(req, res)
  if (handled) assert.equal(res.headers['Cache-Control'], 'no-store')
  return res
}

test('disabled without trusted mount or offline issuance, config ambiguity and unsafe files deny', async t => {
  assert.equal(mountOwnerInquiry({}), null)
  const f = setup(t, { initialize: false })
  assert.equal((await f.resolve()).status, 503)
  assert.equal(f.calls.oauth.length, 0)
  initializeOwnerInquiryStore(f.options)
  assert.equal((await f.resolve()).status, 200)
  assert.throws(() => initializeOwnerInquiryStore(f.options))
  const file = f.options.configFile
  for (const change of [
    { unknown: true }, { issuer: 'other' }, { operations: ['resolve', 'send'] },
    { auth_origin: 'http://auth.invalid' }, { jwks_url: 'https://keys.invalid' },
    { revision: 0 }, { expires_at: f.config.result_until }, { operations: ['send', 'send', 'result'] },
  ]) {
    f.save(change)
    assert.equal((await f.resolve()).status, 503)
  }
  writeFileSync(file, '{"enabled":false,' + JSON.stringify(f.config).slice(1))
  assert.equal((await f.resolve()).status, 503)
  f.save()
  chmodSync(file, 0o640)
  assert.equal((await f.resolve()).status, 503)
  chmodSync(file, 0o600)
  chmodSync(f.authority, 0o750)
  assert.equal((await f.resolve()).status, 503)
  chmodSync(f.authority, 0o700)
  renameSync(file, file + '.real')
  symlinkSync(file + '.real', file)
  assert.equal((await f.resolve()).status, 503)
  assert.equal(f.calls.oauth.length, 1)
})

test('fresh direct service authentication, exact issuer, audience, client and grant, no leakage', async t => {
  const f = setup(t)
  for (const header of ['', 'Bearer caller', 'Basic ' + Buffer.from('another:unit-only').toString('base64')]) {
    assert.equal((await f.invoke('resolve', f.args, header)).status, 401)
  }
  assert.equal(f.calls.oauth.length, 0)
  for (let i = 0; i < 2; i++) {
    assert.equal((await f.resolve()).status, 200)
    assert.equal(f.calls.oauth.length, i + 1)
    assert.equal(f.calls.keys.length, i + 1)
    assert.equal(f.calls.keys[i].headers.Authorization, undefined)
    assert.equal(f.calls.oauth[i].headers.Authorization, f.basic)
    assert.equal(f.calls.oauth[i].body, 'grant_type=client_credentials&resource=agent-core-owner-inquiry-v1&scope=inquiry.read')
  }
  const now = Math.floor(f.clock.ms / 1000)
  for (const change of [
    { iss: 'someone-else' }, { aud: 'agent-core-mcp-conversation-v1' }, { aud: ['agent-core-owner-inquiry-v1'] },
    { scope: 'inquiry.read other.read' }, { scope: 'other.read' }, { scope: '' },
    { sub: randomUUID() }, { client_id: 'other' }, { agent_id: 'agt_test' },
    { principal_type: 'human' }, { principal_type: 'agent', agent_id: 'agt_test' },
    { type: 'refresh' }, { token_use: 'refresh' }, { act: {} }, { azp: 'client' },
    { iat: now - 60, nbf: now - 60, exp: now }, { nbf: now + 1 }, { exp: now + 601 },
  ]) {
    f.auth.claims = change
    assert.equal((await f.resolve()).status, 401)
  }
  f.auth.claims = {}
  for (const envelope of [
    { token_type: 'Basic' }, { scope: 'other.read' }, { access_token: 'invalid' },
    { expires_in: 0 }, { expires_in: 601 }, { token_type: undefined }, { unexpected: true },
  ]) {
    f.auth.envelope = envelope
    assert.equal((await f.resolve()).status, 401)
  }
  f.auth.envelope = {}
  f.auth.keys = []
  assert.equal((await f.resolve()).status, 401)
  f.auth.offline = true
  const before = f.calls.oauth.length
  const failed = await f.resolve()
  assert.equal(f.calls.oauth.length, before + 1)
  assert.equal(failed.status, 503)
  assert.ok(!JSON.stringify(failed).includes('unit-only') && !JSON.stringify(failed).includes(f.basic))
  assert.equal(f.calls.admissions, 0)
})

test('closed loopback POST, duplicate escaped names, malformed Unicode and caller authority rejected', async t => {
  const f = setup(t)
  const good = JSON.stringify(f.args)
  assert.equal((await http(f, good, { url: '/health' })).status, undefined)
  for (const override of [
    { method: 'GET' }, { url: '/v1/owner-inquiry/resolve?' }, { url: '/v1/owner-inquiry/other' },
    { socket: { remoteAddress: '127.0.0.2' } }, { headers: { forwarded: 'for=example' } },
    { headersDistinct: { authorization: ['one', 'two'] } }, { headers: { 'content-type': 'text/plain' } },
  ]) assert.ok((await http(f, good, override)).status >= 400)
  for (const invalid of [
    '[]', 'null', '{}', '{"bad":"\\ud800"}', Buffer.from([0xc3, 0x28]), good + '\0',
    '{"request\\u005fid":"ambiguous",' + good.slice(1),
    good.replace('"target":{', '"target":{"agent\\u005fid":"old",'),
    JSON.stringify({ ...f.args, session: 'main' }), JSON.stringify({ ...f.args, expires_at: 1 }),
    JSON.stringify({ ...f.args, target: { ...f.args.target, tools: [] } }),
  ]) assert.equal((await http(f, invalid)).status, 400)
  assert.equal(f.calls.oauth.length, 0)
  const res = await http(f, good)
  assert.equal(res.status, 200)
  assert.equal(res.body.mode, 'materials_only')
  assert.equal(res.body.contract_version, 'owner-inquiry-v1')
  assert.equal(res.body.tool_policy_sha256, sha256('{"agentId":"agt_test","allowedCalls":[],"mode":"native-allowlist","version":1}'))
  assert.deepEqual(res.body.allowed_operations, ['send', 'result'])
  assert.equal(f.calls.executions, 0)
  for (const message of ['\0', '\udc00', 'a'.repeat(65537)]) {
    const payload = { request_id: f.config.request_id, target_handle: res.body.target_handle, message }
    assert.equal((await http(f, JSON.stringify(payload), { url: '/v1/owner-inquiry/send' })).status, 400)
  }
  const payload = { request_id: f.config.request_id, target_handle: res.body.target_handle, message: f.message }
  const sent = await http(f, JSON.stringify(payload), { url: '/v1/owner-inquiry/send' })
  assert.equal(sent.status, 200)
  assert.equal(f.calls.executions, 1)
})

test('cross-card, changed packet, handle, agent, revision and deadline fail before consumption', async t => {
  const f = setup(t)
  const payload = await f.payload()
  for (const change of [
    { target: { agent_id: 'agt_other' } }, { message_sha256: 'a'.repeat(64) }, { task_scope_sha256: 'a'.repeat(64) },
  ]) assert.equal((await f.invoke('resolve', { ...f.args, ...change })).status, 403)
  const other = await f.result({ request_id: 'owner-query-' + '1'.repeat(32) })
  assert.equal(other.status, 404)
  assert.ok(!JSON.stringify(other).includes(f.config.request_id))
  assert.equal((await f.invoke('send', { ...payload, message: payload.message + ' ' })).status, 403)
  assert.equal((await f.invoke('send', { ...payload, target_handle: 'b'.repeat(64) })).status, 403)
  f.save({ revision: 2 })
  assert.notEqual((await f.invoke('send', payload)).status, 200)
  f.save()
  f.agent.disabled = true
  assert.equal((await f.invoke('send', payload)).status, 404)
  f.agent.disabled = false
  f.executor.ready = () => false
  assert.equal((await f.invoke('send', payload)).status, 409)
  f.clock.ms = f.config.expires_at
  assert.equal((await f.invoke('send', payload)).status, 403)
  assert.equal(f.calls.admissions, 0)
})

test('unconfigured route has no fallback, and changed service identity cannot read another grant', async t => {
  const f = setup(t)
  const disabled = await http({ ...f, service: undefined }, JSON.stringify(f.args))
  assert.equal(disabled.status, 503)
  assert.equal(disabled.body.error.class, 'NOT_PROVISIONED')
  assert.equal(f.calls.oauth.length, 0)
  assert.equal((await f.invoke('send', await f.payload())).status, 200)
  const replacement = randomUUID()
  f.auth.claims = { sub: replacement }
  f.save({ subject_id: replacement })
  const denied = await f.result()
  assert.equal(denied.status, 403)
  assert.equal(denied.body.request_id, undefined)
  assert.equal(denied.body.reply_body, undefined)
})
