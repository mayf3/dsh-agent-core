/**
 * WPBC-T7 B3：gateway 级零 HTTP 拦截契约测试。
 * 证据目标：t3Guard.blocked 时 escalate_to_human 在 transportFor/invoke
 * 之前被拦截（零下游 HTTP，含零 token 请求），返回结构化 t3_escalation_locked；
 * allow 时恰好一条 escalate HTTP 放行到下游。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createBrokerGateway, createT3OracleGuard } from '../src/index.js'
import { workflowAssistanceActionManifest, workflowAssistanceReadManifest } from '../src/capabilities/workflow/assistance.js'

const ORACLE_BIN = process.env.T7_TEST_ORACLE_BIN
  ?? `${homedir()}/mayf3/primitives/.lake/build/bin/certified_preflight`
const oracleReady = existsSync(ORACLE_BIN)

function fakeServices(t) {
  const hits = []
  const svc = createServer((req, res) => {
    hits.push(req.url)
    res.setHeader('content-type', 'application/json')
    if (req.url?.startsWith('/oauth/token')) {
      res.end(JSON.stringify({
        access_token: `jwt-${randomUUID()}`,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'workflow.execute workflow.read',
      }))
      return
    }
    res.end(JSON.stringify({ ok: true, escalated: true }))
  })
  return new Promise((resolve) => {
    svc.listen(0, '127.0.0.1', () => resolve({
      close: async () => new Promise((r) => svc.close(() => r())),
      origin: `http://127.0.0.1:${svc.address().port}`,
      hits,
    }))
  })
}

async function storeWith(t, entries) {
  const dir = await mkdtemp(join(tmpdir(), 't3-gw-'))
  const file = join(dir, 'agent-credentials.json')
  await writeFile(file, JSON.stringify({ version: 1, credentials: entries }, null, 2))
  t.after(() => rmDirSync(dir))
  return file
}

function rmDirSync(dir) {
  rm(dir, { recursive: true, force: true }).catch(() => {})
}

function gatewayFor(origin, credentialFile) {
  return createBrokerGateway({
    manifests: [workflowAssistanceReadManifest, workflowAssistanceActionManifest],
    targets: [{ targetId: 'svc-workflow', allowedOrigin: origin, audience: 'svc-workflow' }],
    authServiceOrigin: origin,
    credentialsFile: credentialFile,
    t3Guard: createT3OracleGuard({ oracleBin: ORACLE_BIN, kMax: 5, timeoutMs: 5000, log: () => {} }),
    log: () => {},
  })
}

function escalateCall(nodeKey, attemptCount) {
  return {
    capabilityId: 'workflow_assistance_action',
    operation: 'escalate_to_human',
    args: {
      assistanceCaseId: '22222222-2222-4222-8222-222222222222',
      expectedWorkflowStateVersion: 3,
      escalation: {
        message: 'test',
        supportingPayload: { ...(nodeKey !== undefined ? { nodeKey } : {}), ...(attemptCount !== undefined ? { attemptCount } : {}) },
      },
    },
  }
}

test('T7 gateway: LOCKED escalate_to_human is intercepted with ZERO downstream HTTP', async (t) => {
  if (!oracleReady) return
  const svc = await fakeServices(t)
  t.after(() => svc.close())
  const store = await storeWith(t, { 'agt_test-agent': { clientId: 'c-test', clientSecret: 's-test' } })
  const gateway = gatewayFor(svc.origin, store)
  const result = await gateway.execute(escalateCall('outline_review', 1), { agentId: 'agt_test-agent' })
  assert.equal(svc.hits.filter((u) => u.startsWith('/oauth/token')).length, 0, 'zero token HTTP')
  assert.equal(svc.hits.filter((u) => u.includes('escalate')).length, 0, 'ZERO escalate HTTP')
  assert.match(JSON.stringify(result), /t3_escalation_locked/)
})

test('T7 gateway: allow (external node) forwards exactly one escalate HTTP', async (t) => {
  if (!oracleReady) return
  const svc = await fakeServices(t)
  t.after(() => svc.close())
  const store = await storeWith(t, { 'agt_test-agent': { clientId: 'c-test', clientSecret: 's-test' } })
  const gateway = gatewayFor(svc.origin, store)
  const result = await gateway.execute(escalateCall('publishing', 0), { agentId: 'agt_test-agent' })
  assert.equal(svc.hits.filter((u) => u.includes('escalate')).length, 1, `exactly one downstream escalate HTTP; hits=${JSON.stringify(svc.hits)}; result=${JSON.stringify(result)}`)
  assert.equal(result.ok, true)
})
