import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, linkSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../../src/owner-inquiry/config.js'
import { issuerTLS } from '../../src/owner-inquiry/issuer-tls.js'
import { initializeOwnerInquiryStore } from '../../src/owner-inquiry/runtime.js'
import { setup } from './owner-inquiry-setup.js'

const origin = 'https://127.0.0.1:14431'
const tokenPath = '/oauth/token'
const keysPath = '/.well-known/jwks.json'
const read = (dir, file) => readFileSync(join(dir, file))

// Generate ephemeral synthetic PKI under a disposable 0700 test directory.
// No deployment file, DNS lookup or external authority is involved.
function pki(dir) {
  const run = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore', env: {
    PATH: process.env.PATH, OPENSSL_CONF: '/dev/null', HOME: dir,
  } })
  const put = (file, text) => writeFileSync(join(dir, file), text, { mode: 0o600 })
  put('test.cnf', '[req]\ndistinguished_name=dn\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n')
  function makeCA(name) {
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=fixture-' + name, '-days', '2',
      '-config', 'test.cnf', '-extensions', 'ca', '-keyout', name + '.key', '-out', name + '.pem')
    return read(dir, name + '.pem')
  }
  const ca = makeCA('fixture')
  run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=loopback-fixture',
    '-config', 'test.cnf', '-keyout', 'leaf.key', '-out', 'leaf.csr')
  let serial = 0
  function leaf({ san = 'IP:127.0.0.1', purpose = 'serverAuth', days = 1, issuer = 'fixture' } = {}) {
    put('extensions', 'basicConstraints=critical,CA:FALSE\nsubjectAltName=' + san + '\nextendedKeyUsage=' + purpose + '\n')
    run('x509', '-req', '-in', 'leaf.csr', '-CA', issuer + '.pem', '-CAkey', issuer + '.key',
      '-set_serial', String(++serial), '-days', String(days), '-extfile', 'extensions', '-out', 'leaf.pem')
    return { key: read(dir, 'leaf.key'), cert: read(dir, 'leaf.pem') }
  }
  return { ca, leaf, makeCA }
}

function fixture(t) {
  const f = setup(t, { initialize: false })
  const keys = pki(f.authority)
  const file = join(f.authority, 'issuer-ca.pem')
  const write = value => writeFileSync(file, value, { mode: 0o600 })
  const remote = { ...f.config }
  Object.assign(f.config, { auth_origin: origin, jwks_url: origin + keysPath })
  f.save()
  const serverReply = f.options.requestJson
  delete f.options.requestJson
  const invoke = (op, body) => f.restart().invoke(op, body, f.basic)
  const requests = [], attempts = []
  let server
  async function stop() {
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    server = undefined
  }
  t.after(stop)
  async function listen(credentials, respond = serverReply) {
    await stop()
    server = https.createServer(credentials, async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const info = { method: req.method, path: req.url, version: req.socket.getProtocol(),
        hasBasic: req.headers.authorization === f.basic, noAuthorization: !req.headers.authorization, body }
      requests.push(info)
      const reply = await respond(origin + req.url, info)
      res.writeHead(reply.status, { 'Content-Type': 'application/json', ...reply.headers })
      res.end(JSON.stringify(reply.body))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
  }

  // Keep the real https.request, chain, identity, and response processing.
  // Substitute only the listener port. No connection can reach port 14431.
  const request = https.request
  t.mock.method(https, 'request', (url, options, done) => {
    attempts.push(url)
    if (!server?.listening || ![origin + tokenPath, origin + keysPath].includes(url)) throw new Error('fixture only')
    const { port } = server.address()
    if (port === 14431) throw new Error('reserved port')
    return request(url, { ...options, port }, done)
  })
  const initialize = () => initializeOwnerInquiryStore(f.options)
  const provision = () => { write(keys.ca); initialize() }
  return { ...f, keys, write, remote, file, requests, attempts, initialize, provision, serverReply,
    invoke, listen, resolve: () => invoke('resolve', f.args) }
}

test('private CA authenticates only these two fresh HTTPS exchanges through admission and readback', async t => {
  const f = fixture(t)
  f.provision()
  await f.listen(f.keys.leaf())
  const resolved = await f.resolve()
  assert.equal(resolved.status, 200)
  const request_id = f.args.request_id
  const sent = await f.invoke('send', { target_handle: resolved.body.target_handle, request_id, message: f.message })
  assert.equal(sent.status, 200)
  const readback = await f.invoke('result', { request_id })
  assert.deepEqual(readback.body, sent.body)
  assert.equal(f.calls.executions, 1)
  assert.equal(f.requests.length, 6)
  for (let i = 0; i < 6; i += 2) {
    assert.deepEqual(f.requests[i], {
      version: 'TLSv1.3', method: 'POST', path: tokenPath, hasBasic: true, noAuthorization: false,
      body: 'grant_type=client_credentials&resource=agent-core-owner-inquiry-v1&scope=inquiry.read',
    })
    assert.deepEqual(f.requests[i + 1], {
      version: 'TLSv1.3', method: 'GET', path: keysPath, hasBasic: false, noAuthorization: true, body: '',
    })
  }
  const cfg = loadConfig(f.options.configFile)
  assert.ok(!JSON.stringify(cfg).includes('CERTIFICATE'))
  assert.ok(!read(f.options.storeDir, 'inquiry.reserved').includes('CERTIFICATE'))
  assert.throws(() => issuerTLS(cfg, origin + '/other', 'GET'))
  assert.throws(() => issuerTLS(cfg, origin + tokenPath, 'GET'))
  assert.throws(() => issuerTLS(cfg, 'https://elsewhere.invalid/oauth/token', 'POST'))
  assert.throws(() => issuerTLS({ ...cfg }, origin + tokenPath, 'POST'))
  assert.deepEqual(issuerTLS(f.remote, f.remote.jwks_url, 'GET'), {})
})

test('missing, ambiguous, non-CA, shared, linked or changed anchors never receive credentials', async t => {
  const f = fixture(t)
  assert.throws(f.initialize)
  for (const value of ['not PEM', f.keys.leaf().cert, Buffer.concat([f.keys.ca, f.keys.ca])]) {
    f.write(value)
    assert.throws(f.initialize)
  }
  f.provision()
  chmodSync(f.file, 0o640)
  assert.equal((await f.resolve()).status, 503)
  chmodSync(f.file, 0o600)
  const other = f.file + '.other'
  linkSync(f.file, other)
  assert.equal((await f.resolve()).status, 503)
  unlinkSync(other)
  renameSync(f.file, other)
  symlinkSync(other, f.file)
  assert.equal((await f.resolve()).status, 503)
  unlinkSync(f.file)
  assert.equal((await f.resolve()).status, 503)
  f.write(f.keys.makeCA('different'))
  assert.equal((await f.resolve()).status, 403)
  f.save(f.remote)
  assert.equal((await f.resolve()).status, 403)
  assert.deepEqual(f.attempts, [])
  assert.equal(f.calls.admissions, 0)
})

test('wrong CA, peer SAN, purpose, lifetime or TLS version abort before HTTP without retry', async t => {
  const f = fixture(t)
  f.provision()
  f.keys.makeCA('other')
  for (const credentials of [
    f.keys.leaf({ issuer: 'other' }), f.keys.leaf({ san: 'IP:127.0.0.2' }),
    f.keys.leaf({ san: 'IP:127.0.0.1,DNS:localhost' }), f.keys.leaf({ purpose: 'clientAuth' }),
    f.keys.leaf({ days: 2 }), { ...f.keys.leaf(), maxVersion: 'TLSv1.2' },
  ]) {
    await f.listen(credentials)
    const rejected = await f.resolve()
    assert.equal(rejected.status, 503)
    assert.equal(rejected.body.error.class, 'AUTH_INCONCLUSIVE')
    assert.equal(rejected.body.retryable, false)
  }
  assert.deepEqual(f.requests, [])
  assert.equal(f.attempts.length, 6)
  assert.equal(f.calls.admissions, 0)
})

test('redirects and a CA replacement during authorization cannot cross admission', async t => {
  const f = fixture(t)
  f.provision()
  const credentials = f.keys.leaf()
  await f.listen(credentials, () => ({ status: 307, headers: { Location: origin + '/other' }, body: {} }))
  assert.equal((await f.resolve()).status, 503)
  assert.deepEqual(f.attempts, [origin + tokenPath])
  await f.listen(credentials)
  const resolved = await f.resolve()
  assert.equal(resolved.status, 200)
  const changed = f.keys.makeCA('replacement')
  await f.listen(credentials, (url, info) => {
    if (info.path === keysPath) f.write(changed)
    return f.serverReply(url, info)
  })
  const failed = await f.invoke('send', {
    target_handle: resolved.body.target_handle, request_id: f.args.request_id, message: f.message,
  })
  assert.equal(failed.status, 403)
  assert.equal(f.calls.admissions, 0)
  assert.equal(f.calls.executions, 0)
})
