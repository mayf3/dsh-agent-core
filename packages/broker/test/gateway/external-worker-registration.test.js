/**
 * @agent-core/broker — External Worker & Workflow Intake registration closure test.
 *
 * Verifies:
 * 1. `personal-agent` target is pinned in targets.js.
 * 2. Both `external_worker_read` and `external_worker_write` manifests validate
 *    cleanly against `validateManifest`.
 * 3. `manifests.js` and `index.js` compose `externalWorkerManifests` into
 *    `DEFAULT_MANIFESTS` (clean stage/deploy closure).
 * 4. Security boundaries:
 *    - NO `approve` operation is exposed.
 *    - NO `explicit_owner_grant` or `idempotency_key` argument is exposed.
 *    - `start` and `instantiate_intake` enable trusted `http.idempotencyKey`.
 *    - Every operation enforces `additionalProperties: false`.
 * 5. Transport execution forwards `Idempotency-Key` and strips undeclared args.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { validateManifest } from '../../src/schema.js'
import { targets, buildTargetMap } from '../../src/targets.js'
import { createHttpTransport } from '../../src/transport.js'
import { externalWorkerManifests } from '../../src/capabilities/workflow/external-worker.mjs'

const src = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

test('targets registry contains the pinned personal-agent target', () => {
  const source = readFileSync(join(src, 'targets.js'), 'utf8')
  assert.match(
    source,
    /\{ targetId: 'personal-agent', allowedOrigin: 'http:\/\/127\.0\.0\.1:18765', audience: 'personal-agent' \},/,
    'targets.js must register the personal-agent target verbatim',
  )
  const map = buildTargetMap(targets)
  assert.deepEqual(map.get('personal-agent'), {
    targetId: 'personal-agent',
    allowedOrigin: 'http://127.0.0.1:18765',
    audience: 'personal-agent',
  })
})

test('external worker manifests pass schema validation and preserve security boundaries', () => {
  assert.equal(externalWorkerManifests.length, 2)
  const byId = new Map(externalWorkerManifests.map((m) => [m.id, m]))
  assert.deepEqual([...byId.keys()].sort(), ['external_worker_read', 'external_worker_write'])

  for (const manifest of externalWorkerManifests) {
    const res = validateManifest(manifest)
    assert.equal(res.ok, true, `${manifest.id}: ${res.errors?.join('; ')}`)
    for (const op of manifest.operations) {
      assert.equal(op.http.target, 'personal-agent')
      assert.notEqual(op.name, 'approve', 'approve operation must stay exclusively in the human UI')
      assert.equal(
        op.arguments.additionalProperties,
        false,
        `${manifest.id}.${op.name} must forbid undeclared arguments`,
      )
      const propNames = Object.keys(op.arguments.properties || {})
      for (const forbidden of ['explicit_owner_grant', 'idempotency_key', 'idempotencyKey', 'actor', 'agentId']) {
        assert.equal(
          propNames.includes(forbidden),
          false,
          `${manifest.id}.${op.name} must not expose "${forbidden}"`,
        )
      }
    }
  }

  const write = byId.get('external_worker_write')
  const startOp = write.operations.find((o) => o.name === 'start')
  const instantiateOp = write.operations.find((o) => o.name === 'instantiate_intake')
  assert.equal(startOp.http.idempotencyKey, true)
  assert.equal(instantiateOp.http.idempotencyKey, true)
})

test('DEFAULT_MANIFESTS composes externalWorkerManifests', () => {
  const aggregate = readFileSync(join(src, 'capabilities', 'manifests.js'), 'utf8')
  assert.match(
    aggregate,
    /export \{ externalWorkerManifests \} from '\.\/workflow\/external-worker\.mjs'/,
    'manifests.js must re-export externalWorkerManifests',
  )
  const index = readFileSync(join(src, 'index.js'), 'utf8')
  assert.match(index, /externalWorkerManifests,/, 'index.js must import externalWorkerManifests')
  assert.match(index, /\.\.\.externalWorkerManifests,/, 'DEFAULT_MANIFESTS must spread externalWorkerManifests')
})

test('transport forwards trusted Idempotency-Key header and omits undeclared arguments on start', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (String(url).startsWith('http://127.0.0.1:4001/')) {
      return new Response(JSON.stringify({ access_token: 'tok-fixture', expires_in: 300 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ outcome: 'started', run_id: 'ewr-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const transport = createHttpTransport({
    credentialProvider: { getCredential: async () => ({ clientId: 'cid', clientSecret: 'sec' }) },
    targets,
    authServiceOrigin: 'http://127.0.0.1:4001',
    fetchImpl,
    clock: () => 1700000000000,
    rand: () => 'fixedrnd',
  })
  const writeManifest = externalWorkerManifests.find((m) => m.id === 'external_worker_write')
  const res = await transport.execute({
    manifest: writeManifest,
    operation: 'start',
    args: {
      visit_id: 'visit-1',
      engine: 'codex',
      task_packet: { goal: 'check' },
      explicit_owner_grant: true,
      idempotency_key: 'forged-key',
    },
  })
  assert.deepEqual(res, { outcome: 'started', run_id: 'ewr-1' })
  assert.equal(calls.length, 2)
  const downstream = calls[1]
  assert.equal(downstream.url, 'http://127.0.0.1:18765/api/external-worker/start')
  assert.equal(downstream.init.headers['Idempotency-Key'], 'ik-external-worker-write-1700000000000-fixedrnd')
  const sentBody = JSON.parse(downstream.init.body)
  assert.equal('explicit_owner_grant' in sentBody, false)
  assert.equal('idempotency_key' in sentBody, false)
})
