import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { createHttpTransport } from '../../../src/transport/http.js'
import { workflowExecutionEscalationManifest as manifest } from '../../../src/capabilities/workflow/dispatch.js'

const original = {
  workflowInstanceId: '4d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e55',
  nodeVisitId: '0d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e11',
  dispatchIntentId: '2d5c2f0a-3f19-4a7e-9a3f-5d1c2b0a9e33',
  attemptCount: 3, lastAttemptId: 'wfeat-639ab4b6d66b8173a1e8b91c', reason: 'ATTEMPTS_EXHAUSTED',
}

async function observe(args, clientId = 'synthetic', unauthorized = false) {
  const writes = []
  const transport = createHttpTransport({
    credentialProvider: { getCredential: async () => ({ clientId, clientSecret: 'synthetic' }) },
    authServiceOrigin: 'https://issuer.invalid',
    targets: [{ targetId: 'svc-workflow', allowedOrigin: 'https://workflow.invalid', audience: 'svc-workflow' }],
    fetchImpl: async (url, opts) => {
      if (String(url).startsWith('https://issuer.invalid/')) {
        return Response.json({ access_token: 'synthetic', token_type: 'Bearer', expires_in: 300 })
      }
      const headers = new Headers(opts.headers)
      writes.push({ key: headers.get('Idempotency-Key'), body: JSON.parse(opts.body) })
      if (unauthorized && writes.length === 1) return Response.json({}, { status: 401 })
      return Response.json({ escalated: true })
    },
  })
  const result = await transport.execute({ manifest, operation: 'create', args })
  return { result, writes, key: writes[0]?.key }
}

test('recreated transports, two HTTP attempts and opaque evidence use one command slot', async () => {
  const expected = createHash('sha256').update(JSON.stringify([
    'workflow.execution.exhausted.v1', 'synthetic', original.workflowInstanceId,
    original.nodeVisitId, original.dispatchIntentId, 3,
  ])).digest('hex')
  const observed = await observe(original, 'synthetic', true)
  assert.deepEqual(observed.result, { escalated: true })
  assert.deepEqual(observed.writes.map(x => x.key), [expected, expected])
  const changed = await observe({ ...original, lastAttemptId: 'other', clientId: 'foreign' })
  assert.equal(changed.key, expected)
  assert.equal(changed.writes[0].body.lastAttemptId, 'other')
  assert.equal(changed.writes[0].body.clientId, undefined)
  assert.equal((await observe(original)).key, expected)
  assert.notEqual((await observe(original, 'another')).key, expected)
  for (const k of ['workflowInstanceId', 'nodeVisitId', 'dispatchIntentId', 'attemptCount']) {
    const value = k === 'attemptCount' ? 4 : '00000000-1111-2222-3333-444444444444'
    const next = await observe({ ...original, [k]: value })
    assert.match(next.key, /^[a-f0-9]{64}$/)
    assert.notEqual(next.key, expected)
  }
})

test('invalid complete coordinates never fall back to a random key', async () => {
  for (const patch of [{ attemptCount: null }, { dispatchIntentId: 'invalid' }, { lastAttemptId: '' }]) {
    const rejected = await observe({ ...original, ...patch })
    assert.equal(rejected.result.errorCode, 'binding_error')
    assert.deepEqual(rejected.writes, [])
  }
  const { lastAttemptId, ...legacy } = original
  for (const args of [legacy, { ...original, reason: 'STALE_LOOP_EXHAUSTED' }]) {
    const first = await observe(args)
    assert.ok(first.key)
    assert.notEqual((await observe(args)).key, first.key)
  }
})
