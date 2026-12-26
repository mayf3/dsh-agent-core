import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { realpathSync, mkdtempSync, rmSync, appendFileSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSigner } from '../../../broker/src/capabilities/workflow/trace-wire/trust.js'
import { createPrivate, localWatermark, recoverFrames } from '../../../production-runtime/src/workflow/trace-source/storage.js'
import { createJournal, observeJournal } from '../../../production-runtime/src/workflow/trace-source/journal.js'
import { executionAuthority } from '../../../production-runtime/src/workflow/trace-source/admission.js'
import { reserveResolution } from '../../../production-runtime/src/workflow/trace-source/resolution.js'
import { hash,hashBytes } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

function fixture(t, overrides = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'wti-core-journal-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const epoch = randomUUID()
  const dir = createPrivate(join(base, 'journal'))
  const watermark = localWatermark(createPrivate(join(base, 'control')), epoch)
  const setup = { dir, epoch, tenantId: 'one', environmentId: 'test', streamId: randomUUID(),
    version: 'build', capacity: 1e6, expiresAt: Date.now() + 3e5, current: id => id === epoch, watermark,
    routes: () => true, signer: createSigner('HANDOFF'), admitBytes: () => true,
    requireStart: () => Date.now()+600000, ...overrides }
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

test('changing a previous watermark at equal length invalidates the whole append-only prefix', t => {
  const {packet,watermark,setup,dir} = fixture(t)
  packet()
  const file = join(dir,'..','control','anchor-'+setup.epoch)
  const original = readFileSync(file)
  const old = watermark.read()
  const changed = Buffer.from(original)
  changed[40] ^= 1
  writeFileSync(file,changed)
  assert.throws(watermark.read,/INDEX_LAG/)
  writeFileSync(file,original)
  assert.deepEqual(watermark.read(),old)
  appendFileSync(file,'torn')
  assert.throws(watermark.read,/INDEX_LAG/)
  assert.throws(packet)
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

function created(t,options) {
  const f = fixture(t,options)
  const p = f.packet()
  p.start()
  const workflowInstanceId = randomUUID()
  f.journal.bind(p.launchId,workflowInstanceId)
  p.settle({outcome:'RECEIVED',response:{workflowInstanceId},statusCode:201})
  return f
}

test('live fence waits for the exact WAL record and its commit before closing',t => {
  const {journal,observe} = created(t)
  const id = randomUUID()
  const nodeVisitId = randomUUID()
  const bytes = Buffer.from('{"synthetic":true}\n')
  journal.append({type:'WAL_READY',id,nodeVisitId,attemptId:null,digest:hashBytes(bytes)})
  assert.throws(()=>journal.fence({}),{code:'OUTCOME_UNKNOWN'})
  const eventKey = journal.event({kind:'EXECUTION',stage:'LEDGER',native:{recordId:id,nodeVisitId},
    materials:[{stage:'LEDGER',bytes}]})
  assert.equal(journal.pending(),1)
  assert.throws(()=>journal.fence({}),{code:'OUTCOME_UNKNOWN'})
  assert.equal(observe().pending,1)
  journal.append({type:'WAL_COMMIT',id,eventKey})
  assert.equal(journal.pending(),0)
  journal.fence({ledgerDigest:hashBytes(bytes)})
  assert.equal(observe().closed,true)
})

test('the shorter deployment deadline applies to a new send and leaves earlier receipts writable',t => {
  let now = Date.now()
  const authority = executionAuthority(()=>now)
  const record = { createdAt:String(now), expiresAt:String(now+1_800_000),harness:{build:'one'} }
  authority.bind({record,current:()=>true,commitment:hash(record)},()=>true)
  assert.throws(()=>authority.build('other'))
  const {packet,observe} = created(t,{clock:()=>now,requireStart:authority.requireStart,expiresAt:now+3_600_000})
  const live = packet()
  live.start()
  const next = () => reserveResolution({root:()=>['a'],requireStart:authority.requireStart},
    {purpose:'CANDIDATE'})
  now += 1_800_001
  assert.throws(packet,{code:'UNFENCED_ROUTE'})
  assert.throws(next,{code:'UNFENCED_ROUTE'})
  live.settle({outcome:'RECEIVED',response:{confirmed:true},statusCode:200})
  assert.equal(observe().pending,0)
  now -= 100
  assert.throws(packet,{code:'UNFENCED_ROUTE'})
})

test('admission is checked again after a reservation, before the physical action',t => {
  let enabled = true
  const authority = executionAuthority()
  const record = {createdAt:String(Date.now()),expiresAt:String(Date.now()+100000),harness:{build:'one'}}
  authority.bind({record,current:()=>enabled,commitment:hash(record)},()=>true)
  const {packet,observe} = fixture(t,{requireStart:authority.requireStart})
  const next = packet()
  enabled = false
  assert.throws(()=>next.start(),{code:'UNFENCED_ROUTE'})
  assert.equal(observe().pending,1)
  enabled = true
  assert.throws(()=>next.start(),{code:'UNFENCED_ROUTE'})
})

test('resolution survives interruption before GET, before confirmation, or after a refused result',t => {
  for (const fault of ['before','transport','status','unparsed','ok']) {
    const {journal,observe} = created(t)
    const input = {purpose:'CANDIDATE',ownerPrincipalId:randomUUID(),actorPrincipalId:randomUUID(),
      nodeVisitId:randomUUID(),dispatchIntentId:randomUUID()}
    const lookup = reserveResolution(journal,input)
    assert.equal(observe().pending,1)
    if (fault !== 'before') lookup.start()
    if (fault === 'transport') lookup.abort()
    if (fault === 'status') lookup.receive(403,Buffer.from('{}'))
    if (fault === 'ok' || fault === 'unparsed') {
      lookup.receive(200,Buffer.from(JSON.stringify({principalId:input.ownerPrincipalId,agentId:'agt_one'})))
    }
    if (fault === 'ok') {
      lookup.confirm('agt_one')
      assert.throws(()=>lookup.confirm('agt_one'))
      journal.fence({finished:true})
      assert.equal(observe().closed,true)
    } else {
      assert.throws(()=>journal.fence({}),{code:'OUTCOME_UNKNOWN'})
      assert.equal(observe().pending,1)
    }
    const rows = observe().events.filter(r=>r.kind==='DISPATCH')
    assert.equal(rows[0].native.eventType,'RESOLUTION_RESERVED')
    assert.ok(rows.every(r=>r.native.invocationId===lookup.invocationId))
  }
})
