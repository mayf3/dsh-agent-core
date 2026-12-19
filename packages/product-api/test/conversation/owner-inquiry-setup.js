import { generateKeyPairSync, sign, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOwnerInquiryService } from '../../src/owner-inquiry/service.js'
import { initializeOwnerInquiryStore } from '../../src/owner-inquiry/runtime.js'
import { sha256 } from '../../src/owner-inquiry/protocol.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const key = { ...publicKey.export({ format: 'jwk' }), alg: 'RS256', kid: 'unit-key', use: 'sig' }
const part = obj => Buffer.from(JSON.stringify(obj)).toString('base64url')
function jwt(claims) {
  const raw = part({ alg: 'RS256', kid: key.kid, typ: 'JWT' }) + '.' + part(claims)
  return raw + '.' + sign('RSA-SHA256', Buffer.from(raw), privateKey).toString('base64url')
}

export function setup(t, { initialize = true, replyBody = 'synthetic report' } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oi-unit-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storeDir = join(dir, 'data')
  const authority = join(dir, 'authority')
  mkdirSync(storeDir, { mode: 0o700 })
  mkdirSync(authority, { mode: 0o700 })
  const configFile = join(authority, 'approval.json')
  const message = 'Reviewed packet 消息📎\n"untrusted":["source"]'
  const basic = 'Basic ' + Buffer.from('test-inquiry:unit-only').toString('base64')
  const clock = { ms: Date.now() }
  const scope = {
    agent_id: 'agt_test', owner_version: 2, primary_ref: 'synthetic-材料',
    source_revision: 'v0', supervision_revision: 4, task_id: 'card-test', task_revision: 1,
  }
  const config = {
    version: 1, enabled: true, issuer: 'auth-service', auth_origin: 'https://auth.invalid',
    jwks_url: 'https://auth.invalid/.well-known/jwks.json', subject_id: randomUUID(), client_id: 'test-inquiry',
    grant_id: randomUUID(), revision: 1, operations: ['resolve', 'send', 'result'], principal_id: randomUUID(),
    agent_id: 'agt_test', request_id: 'owner-query-' + randomUUID().replaceAll('-', ''),
    task_scope_sha256: sha256(JSON.stringify(scope)), message_sha256: sha256(message),
    expires_at: clock.ms + 120000, result_until: clock.ms + 360000,
  }
  const save = (overrides = {}) => writeFileSync(configFile, JSON.stringify({ ...config, ...overrides }), { mode: 0o600 })
  save()
  const args = {
    target: { agent_id: config.agent_id }, request_id: config.request_id,
    task_scope_sha256: config.task_scope_sha256, message_sha256: config.message_sha256,
  }
  const calls = { oauth: [], keys: [], admissions: 0, executions: 0 }
  const auth = { claims: {}, envelope: {}, keys: [key] }
  async function requestJson(url, request) {
    if (url === config.jwks_url) {
      calls.keys.push(request)
      return { status: 200, body: { keys: auth.keys } }
    }
    if (url !== config.auth_origin + '/oauth/token') throw new Error('unexpected destination')
    calls.oauth.push(request)
    if (auth.offline) throw new Error(basic)
    const now = Math.floor(clock.ms / 1000)
    const token = jwt({
      iss: config.issuer, sub: config.subject_id, aud: 'agent-core-owner-inquiry-v1',
      principal_type: 'service', client_id: config.client_id, scope: 'inquiry.read',
      token_use: 'access', type: 'access', version: 'v1', jti: randomUUID(),
      iat: now, nbf: now, exp: now + 60, ...auth.claims,
    })
    return {
      status: auth.status ?? 200,
      body: { token_type: 'Bearer', access_token: token, scope: 'inquiry.read', expires_in: 60, ...auth.envelope },
    }
  }
  const agent = { id: config.agent_id, disabled: false }
  const definition = { getAgent: () => agent }
  const target = { agentId: config.agent_id, principalId: config.principal_id }
  const executor = {
    ready: input => input.agentId === target.agentId && input.principalId === target.principalId,
    execute: async input => {
      input.claim()
      calls.admissions++
      input.assertAuthorized()
      calls.executions++
      return {
        agentId: input.agentId, requestId: input.requestId, policyDigest: input.policyDigest,
        sessionId: 'isolated-test', sessionGeneration: 'generation-test', messageId: 'user-test',
        turnId: 0, replyMessageId: null, replyBody, completed: true, restored: true,
      }
    },
  }
  const options = { configFile, storeDir, definition, executor, requestJson, now: () => clock.ms }
  if (initialize) initializeOwnerInquiryStore(options)
  const restart = () => createOwnerInquiryService(options)
  const service = restart()
  const invoke = (op, body, credential = basic) => service.invoke(op, body, credential)
  const resolve = () => invoke('resolve', args)
  const payload = async () => ({
    request_id: config.request_id, message, target_handle: (await resolve()).body.target_handle,
  })
  const result = (extra = {}) => invoke('result', { request_id: config.request_id, ...extra })
  return { options, authority, clock, config, save, message, basic, args, calls, auth, agent, executor,
    service, restart, invoke, resolve, payload, result }
}
