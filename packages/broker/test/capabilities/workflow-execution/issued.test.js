import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createExecutionReceiptReader } from '../../../src/transport/execution-receipt.js'

const poller = 'agt_poll-test'
const payload = {
  workflowInstanceId: '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55', nodeVisitId: '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11',
  dispatchIntentId: '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33', attemptCount: 3,
  lastAttemptId: 'wfeat-639ab4b6d66b8173a1e8b91c', reason: 'ATTEMPTS_EXHAUSTED',
}
const key = createHash('sha256').update(JSON.stringify(['workflow.execution.exhausted.v1', 'synthetic',
  payload.workflowInstanceId, payload.nodeVisitId, payload.dispatchIntentId, 3])).digest('hex')
const proof = { ...payload, idempotencyKey: key, assistanceCaseId: '6d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e77',
  ownerPrincipalId: '7d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e88',
  requestedByPrincipalId: '8d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e99',
  workflowStateVersion: 8, eventSequence: 8 }
const pack = evidence => JSON.stringify({ evidence })
const body = pack(proof)

function reader(t) {
  const dir = mkdtempSync(join(tmpdir(), 'issued-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const brokerCredentialsFile = join(dir, 'clients')
  const bind = clientId => writeFileSync(brokerCredentialsFile, JSON.stringify({
    version: 1, credentials: { [poller]: { clientId, clientSecret: 'synthetic' } },
  }))
  bind('synthetic')
  const calls = []
  let response
  const read = createExecutionReceiptReader({
    workflowOrigin: 'https://workflow.invalid/', brokerAuthServiceOrigin: 'https://issuer.invalid',
    brokerCredentialsFile,
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), init, headers: new Headers(init.headers) })
      if (url.startsWith('https://issuer.invalid/')) return Response.json({ access_token: 'synthetic', expires_in: 60 })
      return response()
    },
  })
  const run = (text = body, { cache = 'no-store', status = 200, type = 'application/json', args = payload } = {}) => {
    response = () => {
      if (text instanceof Error) throw text
      return new Response(text, { status, headers: { 'Cache-Control': cache, 'Content-Type': type } })
    }
    return read(poller, args)
  }
  return { calls, bind, run, read }
}

test('exact native GET, no authority in parameters, no retries or stale credentials', async t => {
  const { calls, run, bind } = reader(t)
  assert.deepEqual(await run(), { ok: true, evidence: proof })
  const [auth, query] = calls
  assert.equal(calls.length, 2)
  assert.equal(auth.init.method, 'POST')
  assert.equal(auth.init.redirect, 'error')
  assert.deepEqual(Object.fromEntries(new URLSearchParams(auth.init.body)),
    { grant_type: 'client_credentials', resource: 'svc-workflow', scope: 'workflow.execute' })
  assert.equal(query.init.method, 'GET')
  assert.equal(query.init.redirect, 'error')
  assert.equal(query.init.body, undefined)
  assert.equal(query.url.origin, 'https://workflow.invalid')
  assert.equal(query.url.pathname, '/internal/v1/workflow-instances/' + payload.workflowInstanceId + '/execution-escalation-receipt')
  assert.deepEqual([...query.url.searchParams], [['nodeVisitId', payload.nodeVisitId],
    ['dispatchIntentId', payload.dispatchIntentId], ['attemptCount', '3'], ['lastAttemptId', payload.lastAttemptId]])
  assert.equal(query.headers.get('authorization'), 'Bearer synthetic')
  assert.equal(query.headers.get('idempotency-key'), key)
  assert.deepEqual(await run(pack(null)), { ok: true, evidence: null })
  bind('fresh-client')
  assert.equal((await run()).ok, false)
  assert.notEqual(calls.at(-1).headers.get('idempotency-key'), key)
})

test('an ambiguous JSON document, contradictory echo or HTTP failure is never a receipt', async t => {
  const { calls, run } = reader(t)
  const reject = async (text, opts) => {
    const start = calls.length
    const result = await run(text, opts)
    assert.equal(result.ok, false)
    assert.equal(calls.length, start + 2)
    assert.doesNotMatch(JSON.stringify(result), /synthetic|workflow\.invalid|wfeat-|workflowInstanceId/)
  }
  for (const k of Object.keys(proof)) {
    await reject(pack({ ...proof, [k]: undefined }))
    await reject(pack({ ...proof, [k]: null }))
    await reject(body.replace('"evidence":{', '"evidence":{' + JSON.stringify(k) + ':null,'))
  }
  for (const change of [{ workflowInstanceId: payload.nodeVisitId }, { dispatchIntentId: payload.workflowInstanceId },
    { attemptCount: 2 }, { reason: 'OTHER' }, { nodeVisitId: payload.workflowInstanceId },
    { lastAttemptId: 'wfeat-' + 'e'.repeat(24) }, { idempotencyKey: '0'.repeat(64) },
    { requestedByPrincipalId: proof.requestedByPrincipalId.toUpperCase() }, { ownerPrincipalId: 'unknown' },
    { workflowStateVersion: 7 }, { eventSequence: 9 }, { requestCommandId: payload.nodeVisitId },
    { decisionCohort: 'UNKNOWN' }]) await reject(pack({ ...proof, ...change }))
  for (const bad of [pack(false), '[]', '{}', 'null', 'no', body.slice(0, -1), body + body, pack([proof]),
    body.replace('"evidence":', '"evid\\u0065nce":null,"evidence":'),
    body.replace('"evidence":', '"extension":true,"evidence":'),
    body.replace('"attemptCount":3', '"attemptCount":3.00000000000000000001'),
    body.replace('"eventSequence":8', '"eventSequence":8e0'),
    ' '.repeat(17000) + body, new Error('https://workflow.invalid/?synthetic')]) await reject(bad)
  for (const status of [201, 302, 401, 403, 404, 410, 500]) await reject(body, { status })
  await reject(body, { cache: 'public' })
  await reject(body, { type: 'text/plain' })
})

test('reject selectors, noncanonical coordinates and missing poller before any request', async t => {
  const { calls, run, read } = reader(t)
  for (const override of [{ idempotencyKey: key }, { clientId: 'foreign' }, { url: 'https://invalid.invalid' },
    { target: 'other' }, { workflowInstanceId: payload.workflowInstanceId.toUpperCase() },
    { attemptCount: 0 }, { attemptCount: 1e50 }, { lastAttemptId: payload.lastAttemptId.toUpperCase() },
    { reason: 'STALE_LOOP_EXHAUSTED' }]) assert.equal((await run(body, { args: { ...payload, ...override } })).ok, false)
  assert.equal((await read('agt_unbound', payload)).ok, false)
  assert.equal(calls.length, 0)
})
