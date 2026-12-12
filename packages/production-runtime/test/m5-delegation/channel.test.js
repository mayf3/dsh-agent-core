import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:https'

import { createWorkflowChannel, parseUniqueJson } from '../../src/workflow/delegation/channel.js'

test('M5 JSON keeps object boundaries and rejects ambiguous bytes without reflecting input', () => {
  const document = { '😀': [{ a: 'a", {":}' }, { a: 'x\\y' }], '': 0 }
  assert.deepEqual(parseUniqueJson(JSON.stringify(document)), document)
  for (const source of [
    '{"private":"fixture", "private":1}',
    '{"a":[{"x":2,"\\u0078" :1}]}',
    '{"key":1,"ke\\u0079":2}',
    '{"\\ud800":1}', '{"a":"\\udfff"}',
    '{"epoch":1e999}', '{"epoch":9007199254740992}',
    '{"epoch":9007199254740991.1}', '{"epoch":1.0000000000000001}',
    '{"epoch":1e0}', '{"epoch":-0}', '{"private":"fixture" garbage}',
    'null null', '', undefined, null, Buffer.from('{}'),
  ]) {
    assert.throws(() => parseUniqueJson(source), { message: 'invalid workflow JSON' })
  }
})

test('M5 origins are exact, explicit loopback HTTPS ports; no ambient TLS material', () => {
  // The integration case below repeats these checks with valid key material.
  for (const config of [undefined, {}, { origin: 'https://127.0.0.1:1234', tokenFor() {} }]) {
    assert.throws(() => createWorkflowChannel(config), { message: 'invalid workflow channel configuration' })
  }
})

const actor = { agentId: 'test-reader', principalId: '11111111-1111-1111-1111-111111111111' }
const verifier = { agentId: 'test-verifier', principalId: '22222222-2222-2222-2222-222222222222' }
const selector = {
  domain_id: '33333333-3333-3333-3333-333333333333',
  instance_id: '44444444-4444-4444-4444-444444444444',
  binding_id: '55555555-5555-5555-5555-555555555555',
}
const correlation_id = '66666666-6666-6666-6666-666666666666'
const decision_id = '77777777-7777-7777-7777-777777777777'
const request_id = '88888888-8888-8888-8888-888888888888'
const probe = { ...actor, kind: 'probe', body: selector }
const refused = { message: 'workflow channel unavailable' }

// Only opt in under an isolated harness. It provisions a dedicated loopback
// port and fresh temporary CA, clientAuth and serverAuth (SAN IP:127.0.0.1)
// PEM pairs. Never read a default key path or fall back to an ephemeral port.
const { M5_TEST_PORT, M5_TEST_TLS_DIR } = process.env
const absent = M5_TEST_PORT === undefined && M5_TEST_TLS_DIR === undefined
test('M5 single-use mutually authenticated transport, no redirects or ambiguous responses', {
  skip: absent && 'requires isolated M5_TEST_PORT + M5_TEST_TLS_DIR',
  timeout: 20_000,
}, async t => {
  assert.ok(isAbsolute(M5_TEST_TLS_DIR))
  assert.match(M5_TEST_PORT, /^[1-9]\d{0,4}$/)
  const port = Number(M5_TEST_PORT)
  assert.ok(port <= 65535)
  const origin = 'https://127.0.0.1:' + port
  const pem = name => readFileSync(join(M5_TEST_TLS_DIR, name))
  const ca = pem('ca.pem')
  const client = { cert: pem('client.pem'), key: pem('client.key') }
  const peer = { cert: pem('server.pem'), key: pem('server.key') }
  const observed = []
  const issued = []
  const connections = new Set()
  let mode = 'normal'
  const server = createServer({
    ...peer, ca, requestCert: true, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'],
  }, (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      connections.add(req.socket)
      observed.push({
        url: req.url, method: req.method, headers: req.headers, raw,
        authorized: req.socket.authorized, alpn: req.socket.alpnProtocol,
        fingerprint: req.socket.getPeerCertificate().fingerprint256,
        reused: req.socket.isSessionReused(),
      })
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      if (mode === 'stall') return
      if (mode === 'redirect') {
        res.statusCode = 302
        res.setHeader('Location', origin + '/forbidden')
      }
      if (mode === 'cacheable') res.removeHeader('Cache-Control')
      if (mode === 'duplicate-header') res.setHeader('Workflow-M5-Request-Id', [request_id, request_id])
      if (mode === 'joined-header') res.setHeader('Workflow-M5-Decision-Id', decision_id + ', ' + decision_id)
      if (mode === 'truncated') res.setHeader('Content-Length', 3)
      if (mode === 'duplicate-json') return res.end('{"a":[{"id":"fixture","\\u0069d":1}]}')
      if (mode === 'bad-utf8') return res.end(Buffer.from([123, 34, 255, 34, 58, 49, 125]))
      if (mode === 'array') return res.end('[]')
      if (mode !== 'normal') return res.end('{}')
      if (req.method === 'GET') {
        res.setHeader('Workflow-M5-Request-ID', request_id)
        if (req.headers['workflow-m5-mode'] === 'probe-v1') {
          res.statusCode = 404
          res.setHeader('Workflow-M5-Decision-ID', decision_id)
          return res.end('{"error":{"code":"workflow_instance_not_found_or_not_visible"}}')
        }
        res.setHeader('Workflow-M5-Snapshot', 'e30')
        return res.end('{"visibility":"full","detail":{}}')
      }
      res.end('{"verdict":"denied"}')
    })
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))

  const config = {
    ...client, ca, origin,
    async tokenFor(identity) {
      issued.push(identity)
      return 'synthetic.' + issued.length + '.fixture'
    },
  }
  for (const invalid of [
    'http://127.0.0.1:30', 'https://localhost:30', 'https://127.1:30',
    'https://127.0.0.1', 'https://127.0.0.1:0', 'https://127.0.0.1:65536',
    'https://reader@127.0.0.1:30', origin + '/', origin + '?key=fixture', origin + '#x',
  ]) {
    assert.throws(() => createWorkflowChannel({ ...config, origin: invalid }),
      { message: 'invalid workflow channel configuration' })
  }
  for (const change of [{ key: null }, { cert: '' }, { ca: undefined }, { timeoutMs: 0 }]) {
    assert.throws(() => createWorkflowChannel({ ...config, ...change }),
      { message: 'invalid workflow channel configuration' })
  }
  const send = createWorkflowChannel(config)
  for (const change of [
    { kind: 'write' }, { kind: '../denial' }, { kind: 'constructor' },
    { body: { ...selector, instance_id: '../secret' } }, { body: { ...selector, extra: true } },
    { body: { ...selector, binding_id: request_id + '\r\nOther: x' } },
    { principalId: '' }, { agentId: '  ' },
  ]) {
    await assert.rejects(send({ ...probe, ...change }), refused)
  }
  assert.deepEqual(issued, [])
  for (const tokenFor of [
    () => { throw new Error('private fixture') },
    () => 'fixture\r\nInjected: yes', () => '', () => new Promise(() => {}),
  ]) {
    await assert.rejects(createWorkflowChannel({ ...config, tokenFor, timeoutMs: 100 })(probe), refused)
  }
  assert.deepEqual(observed, [])

  const snapshot = await send({ ...probe, kind: 'snapshot' })
  assert.equal(snapshot.status, 200)
  assert.equal(snapshot.headers['workflow-m5-request-id'], request_id)
  assert.equal(snapshot.headers['workflow-m5-snapshot'], 'e30')
  assert.deepEqual(snapshot.body, { visibility: 'full', detail: {} })
  const masked = await send(probe)
  assert.equal(masked.status, 404)
  assert.equal(masked.headers['workflow-m5-decision-id'], decision_id)
  assert.equal(masked.body.error.code, 'workflow_instance_not_found_or_not_visible')
  for (const [i, kind] of ['snapshot', 'probe'].entries()) {
    const { method, url, headers, raw } = observed[i]
    assert.equal(method, 'GET')
    assert.equal(url, '/internal/v1/workflow-instances/' + selector.instance_id)
    assert.equal(raw, '')
    assert.equal(headers['workflow-m5-mode'], kind + '-v1')
    assert.equal(headers['workflow-m5-binding'], selector.binding_id)
    assert.equal(headers['workflow-m5-domain'], selector.domain_id)
  }
  const { domain_id, instance_id, binding_id: probe_id } = selector
  const coordinate = { domain_id, instance_id, actor_principal_id: actor.principalId }
  for (const [i, kind] of ['decisions', 'existence', 'denial'].entries()) {
    const correlation = correlation_id.slice(0, -1) + i
    const body = i === 0
      ? { ...coordinate, correlation_id: correlation, root_instance_id: instance_id,
          visit_id: probe_id, action: 'fresh-read' }
      : { ...coordinate, correlation_id: correlation, request_id, decision_id,
          probe_id, operation: 'workflow_instance_detail' }
    const result = await send({ ...(i ? verifier : actor), kind, body })
    assert.deepEqual(result.body, { verdict: 'denied' })
    const { method, url, headers, raw } = observed[i + 2]
    assert.equal(method, 'POST')
    assert.equal(url, '/internal/v1/m5/' + (i ? 'denial-verifications/' : '') + kind)
    assert.equal(headers['content-type'], 'application/json')
    assert.ok(!Object.keys(headers).some(k => k.startsWith('workflow-m5-')))
    assert.equal(raw, JSON.stringify(body))
  }
  assert.deepEqual(issued, [actor, actor, actor, verifier, verifier])
  assert.equal(observed.length, 5)
  assert.equal(connections.size, 5)
  for (const [i, request] of observed.entries()) {
    assert.ok(request.authorized)
    assert.equal(request.fingerprint, new X509Certificate(client.cert).fingerprint256)
    assert.equal(request.reused, false)
    assert.equal(request.alpn, 'http/1.1')
    assert.equal(request.headers.authorization, 'Bearer synthetic.' + (i + 1) + '.fixture')
  }

  for (mode of ['redirect', 'cacheable', 'duplicate-header', 'joined-header',
    'duplicate-json', 'bad-utf8', 'array', 'truncated', 'stall']) {
    const count = observed.length
    const bounded = createWorkflowChannel({ ...config, timeoutMs: mode === 'stall' ? 500 : 2000 })
    await assert.rejects(bounded(probe), refused)
    assert.equal(observed.length, count + 1, mode + ' must not retry or redirect')
  }
  mode = 'normal'
  const count = observed.length
  await assert.rejects(createWorkflowChannel({ ...config, ca: client.cert })(probe), refused)
  await assert.rejects(createWorkflowChannel({ ...config, ...peer })(probe), refused)
  assert.equal(observed.length, count, 'untrusted peers never reach request handling')
})
