import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONTROLLED_LOOPBACK_HTTP_ORIGIN, validateConfig } from '../../src/conversation/auth.js'
import { createConversationService } from '../../src/conversation/service.js'

const clientACred = 'Basic ' + Buffer.from('client-a:secret-a').toString('base64')
const clientBCred = 'Basic ' + Buffer.from('client-b:secret-b').toString('base64')

function multiConfig() {
  return {
    enabled: true,
    authServiceOrigin: CONTROLLED_LOOPBACK_HTTP_ORIGIN,
    retentionMs: 3600000,
    maxRecords: 100,
    clients: [
      {
        clientId: 'client-a',
        subject_id: 'subj-a',
        communication_scope_id: 'scope-a',
        principal_id: 'principal-a',
        operations: ['resolve', 'send', 'result'],
        targets: [
          { agent_id: 'agt_alpha', principal_id: 'p-alpha', domain_id: 'd1', binding_id: 'b-alpha', routing_version: '1' },
          { agent_id: 'agt_beta', principal_id: 'p-beta', domain_id: 'd1', binding_id: 'b-beta', routing_version: '1' },
        ],
      },
      {
        clientId: 'client-b',
        subject_id: 'subj-b',
        communication_scope_id: 'scope-b',
        principal_id: 'principal-b',
        operations: ['resolve', 'result'],
        targets: [
          { agent_id: 'agt_alpha', principal_id: 'p-alpha', domain_id: 'd1', binding_id: 'b-alpha', routing_version: '1' },
        ],
      },
    ],
  }
}

test('validateConfig accepts multiple clients, multiple targets, and exact loopback auth origin', () => {
  const validated = validateConfig(multiConfig())
  assert.equal(validated.authServiceOrigin, 'http://127.0.0.1:4001')
  assert.equal(validated.clients.length, 2)
  assert.equal(validated.clients[0].targets.length, 2)
})

test('validateConfig rejects non-4001 http origins, duplicates, empty lists, and invalid agent ids', () => {
  for (const origin of ['http://127.0.0.1:4002', 'http://localhost:4001', 'http://auth.example', 'http://127.0.0.1:4001/extra', 'http://127.0.0.1:4001?x=1']) {
    const cfg = multiConfig()
    cfg.authServiceOrigin = origin
    assert.throws(() => validateConfig(cfg), { className: 'NOT_PROVISIONED' })
  }
  const dupClients = multiConfig()
  dupClients.clients[1].clientId = 'client-a'
  assert.throws(() => validateConfig(dupClients), { className: 'NOT_PROVISIONED' })

  const dupTargets = multiConfig()
  dupTargets.clients[0].targets.push({ ...dupTargets.clients[0].targets[0] })
  assert.throws(() => validateConfig(dupTargets), { className: 'NOT_PROVISIONED' })

  const emptyTargets = multiConfig()
  emptyTargets.clients[0].targets = []
  assert.throws(() => validateConfig(emptyTargets), { className: 'NOT_PROVISIONED' })

  const badAgent = multiConfig()
  badAgent.clients[0].targets[0].agent_id = 'invalid-agent'
  assert.throws(() => validateConfig(badAgent), { className: 'NOT_PROVISIONED' })
})

test('multi-target client dispatches to distinct allowlisted targets and isolates across clients', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'native-multi-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sent = [], sources = new Map()
  const bindings = new Map([
    ['b-alpha', { activeAgentId: 'agt_alpha', activeSessionId: 'main', workspace: null }],
    ['b-beta', { activeAgentId: 'agt_beta', activeSessionId: 'main', workspace: null }],
  ])
  const router = {
    getBinding: id => bindings.get(id),
    sendProductSurface: async ({ requestId, agentId, bindingId }) => {
      sent.push({ requestId, agentId, bindingId })
      return {
        accepted: true,
        sessionId: 'main',
        messageId: 'msg-' + sent.length,
        sessionGeneration: 'gen:' + agentId,
        reconciliationHandle: 'turn-' + sent.length,
      }
    },
    readConversationSource: ({ requestId }) => sources.get(requestId) ?? { state: 'pending' },
    resolveCallerCorrelation: () => ({ state: 'never_existed' }),
    onTurnReconciled: () => () => {},
  }
  const config = multiConfig()
  const fetchImpl = async () => ({
    ok: true, status: 200,
    json: async () => ({ access_token: 'tok', token_type: 'Bearer', expires_in: 60 }),
  })
  const service = createConversationService({
    router,
    definition: { getAgent: id => ({ id, disabled: false }) },
    storeFile: join(dir, 'requests.json'),
    configProvider: () => config,
    fetchImpl,
  })
  t.after(() => service.close())

  const rAlpha = await service.invoke('resolve', { target: { agent_id: 'agt_alpha' } }, clientACred)
  const rBeta = await service.invoke('resolve', { target: { agent_id: 'agt_beta' } }, clientACred)
  const rDenied = await service.invoke('resolve', { target: { agent_id: 'agt_gamma' } }, clientACred)
  assert.equal(rAlpha.status, 200)
  assert.equal(rBeta.status, 200)
  assert.equal(rDenied.status, 404)
  assert.notEqual(rAlpha.body.target_handle, rBeta.body.target_handle)

  const sAlpha = await service.invoke('send', { request_id: 'req-a', target_handle: rAlpha.body.target_handle, message: 'hi alpha' }, clientACred)
  const sBeta = await service.invoke('send', { request_id: 'req-b', target_handle: rBeta.body.target_handle, message: 'hi beta' }, clientACred)
  assert.equal(sAlpha.status, 202)
  assert.equal(sBeta.status, 202)
  assert.deepEqual(sent.map(x => [x.agentId, x.bindingId]), [['agt_alpha', 'b-alpha'], ['agt_beta', 'b-beta']])

  // Client B cannot read Client A's request or invoke send (not in operations).
  assert.equal((await service.invoke('result', { request_id: 'req-a' }, clientBCred)).status, 404)
  assert.equal((await service.invoke('send', { request_id: 'req-x', target_handle: rAlpha.body.target_handle, message: 'nope' }, clientBCred)).status, 403)
  assert.equal(sent.length, 2)

  // Both independent results stay correlated to their respective agents.
  for (const [idx, item] of sent.entries()) {
    sources.set(item.requestId, {
      state: 'completed', agent_id: item.agentId, session_id: 'main', session_generation: 'gen:' + item.agentId,
      message_id: 'msg-' + (idx + 1), turn_id: idx + 1, reply_message_id: 'rep-' + (idx + 1),
      reply_body: 'reply from ' + item.agentId, started_at: 10, finished_at: 20, reply_created_at: 19, source_retained: true,
    })
  }
  assert.equal((await service.invoke('result', { request_id: 'req-a' }, clientACred)).body.reply_body, 'reply from agt_alpha')
  assert.equal((await service.invoke('result', { request_id: 'req-b' }, clientACred)).body.reply_body, 'reply from agt_beta')
})
