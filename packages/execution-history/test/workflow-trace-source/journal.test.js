import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { realpathSync, mkdtempSync, rmSync, appendFileSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSigner } from '../../src/workflow-trace-source/trust.js'
import { createPrivate, localWatermark, recoverFrames } from '../../src/workflow-trace-source/storage.js'
import { createJournal, observeJournal } from '../../src/workflow-trace-source/journal.js'

function fixture(t, overrides = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'wti-core-journal-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const epoch = randomUUID()
  const dir = createPrivate(join(base, 'journal'))
  const watermark = localWatermark(createPrivate(join(base, 'control')), epoch)
  const setup = { dir, epoch, tenantId: 'one', environmentId: 'test', streamId: randomUUID(),
    version: 'build', capacity: 1e6, expiresAt: Date.now() + 3e5, current: id => id === epoch, watermark,
    routes: () => true, signer: createSigner('HANDOFF'), admitBytes: () => true, ...overrides }
  const journal = createJournal(setup)
  t.after(() => journal.close())
  const owner = randomUUID()
  const packet = () => journal.reserve({ recipient: 'svc', routeId: 'POST /internal/v1/workflow-instances',
    operationId: 'create', actorPrincipalId: owner, bytes: Buffer.from('{"key":1}') })
  const observe = () => observeJournal(dir, watermark.read())
  return { dir, journal, packet, observe, watermark, setup }
}

test('pre-root reservations survive loss, are never sent by a read and cannot be re-entered', t => {
  const { journal, packet, observe, setup } = fixture(t)
  const p = packet()
  assert.throws(() => createJournal(setup))
  assert.deepEqual(observe(), { closed: false, pending: 1, gaps: ['ORIGIN_UNRESOLVED'] })
  p.start()
  assert.throws(() => p.start())
  journal.bind(p.launchId, randomUUID())
  assert.equal(observe().closed, false)
  assert.throws(() => journal.fence({}))
  p.unknown()
  assert.equal(observe().pending, 1)
  assert.throws(packet)
  assert.throws(() => p.settle({ outcome: 'RECEIVED', response: {} }))
})

test('two physical sends carrying the same business operation retain distinct evidence', t => {
  const { journal, packet, observe, dir } = fixture(t)
  const p = packet()
  const request = p.start()
  const instance = randomUUID()
  journal.bind(p.launchId, instance)
  p.settle({ outcome: 'RECEIVED', response: { instance }, statusCode: 201 })
  const second = packet()
  const replay = second.start()
  assert.notEqual(replay.handoff.body.launchId, request.handoff.body.launchId)
  assert.equal(replay.handoff.body.retryOf, request.handoff.body.invocationId)
  assert.equal(replay.handoff.body.attemptOrdinal, '2')
  second.settle({ outcome: 'RECEIVED', response: { instance }, statusCode: 200 })
  const checkpoint = journal.fence({ ledger: 'ok' })
  const actual = observe()
  assert.equal(actual.closed, true)
  assert.equal(actual.checkpointDigest, checkpoint.checkpointDigest)
  assert.equal(actual.events.length, 5)
  assert.equal(actual.obligations.length, 2)
  assert.throws(packet)
  const filename = join(dir, 'objects', readdirSync(join(dir, 'objects'))[0])
  const bytes = readFileSync(filename)
  bytes[0] ^= 1
  writeFileSync(filename, bytes)
  assert.throws(observe, /DIGEST_MISMATCH/)
})

test('detects shortened, torn and changed frames without any tail repair', t => {
  const { packet, dir, watermark, observe } = fixture(t)
  const first = watermark.read()
  packet()
  const path = join(dir, 'segment')
  assert.throws(() => recoverFrames(path, first), /INDEX_LAG/)
  const original = readFileSync(path)
  appendFileSync(path, 'unfinished')
  assert.throws(observe, /INTERRUPTED/)
  assert.ok(readFileSync(path).length > original.length)
  writeFileSync(path, original.subarray(0, original.length - 2))
  assert.throws(observe)
  original[65] ^= 1
  writeFileSync(path, original)
  assert.throws(observe, /DIGEST_MISMATCH/)
})

test('admission refuses an old writer, a restricted byte or a saturated journal', t => {
  let current = true
  const one = fixture(t, { current: () => current })
  const reservation = one.packet()
  current = false
  assert.throws(() => reservation.start(), /UNFENCED_ROUTE/)
  const two = fixture(t, { admitBytes: () => false })
  assert.throws(two.packet, /POLICY_EXCLUDED/)
  assert.throws(() => fixture(t, { capacity: 1 }), /RESOURCE_LIMIT/)
})
