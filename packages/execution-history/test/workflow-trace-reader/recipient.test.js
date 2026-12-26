import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes,randomUUID } from 'node:crypto'
import { hash,clone,CHUNK_BYTES } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { packObject } from '../../../broker/src/capabilities/workflow/trace-wire/objects.js'
import { createTrust,createSigner } from '../../../broker/src/capabilities/workflow/trace-wire/trust.js'
import { receiveSource } from '../../src/workflow-trace-reader/received-source.js'
import { receiptBody, contentIdentity } from '../../src/workflow-trace-reader/recipient.js'
import { verifyReceipt } from '../../src/workflow-trace-reader/delivery.js'

function setup() {
  const root = ['a','b',randomUUID(),'1']
  const raw = randomBytes(4*CHUNK_BYTES+1)
  const object = packObject({objectId:randomUUID(),sourceVersion:'2',stage:'OUTPUT',
    mediaType:'application/octet-stream',classification:'CONTROLLED',expiresAt:'9000'},raw)
  const reference = {...object,chunkMap:object.chunkMap.map(p => ({...p,data:null}))}
  const eventKey = ['harness','a','1','1','0']
  const event = {eventKey,root,kind:'TOOL',stage:'OUTPUT',native:{},parents:[],handoff:null,objects:[reference]}
  const sourceSnapshotId = randomUUID()
  const part = {streamId:'a',writerEpoch:'1',count:'1',firstSeq:'1',lastSeq:'1',
    membersDigest:hash([[eventKey,hash(event)]]),cursor:randomUUID()}
  const empty = {...part,streamId:'b',count:'0',lastSeq:'0',membersDigest:hash([]),cursor:randomUUID()}
  const producers = [part,empty].map(({streamId,writerEpoch})=>({streamId,writerEpoch,allowedFactKinds:['TOOL']}))
  const manifest = {partitions:[part,empty],catalog:{producers}}
  const create = () => receiveSource({sourceId:'harness',manifest,sourceSnapshotId,root,expiresAt:8000,
    clock:() => 5000,classes:['CONTROLLED']})
  function page(cursor,partition,items,firstOrdinal='0',nextCursor=null) {
    const payload = {partition,firstOrdinal,itemCount:String(items.length),items,nextCursor,sourceSnapshotId}
    return [cursor,{...payload,pageDigest:hash(payload)}]
  }
  const cursors = [object.objectId,...object.chunkMap.slice(1).map(() => randomUUID())]
  const pages = [page(part.cursor,['a','1'],[event]),page(empty.cursor,['b','1'],[]),
    ...object.chunkMap.map((part,i) => page(cursors[i],['object',object.objectId,'2'],[part],String(i),cursors[i+1]??null))]
  return {create,pages,raw}
}

test('matching totals in fresh snapshots do not disguise a changed byte or participant', () => {
  const part = { streamId:'s',writerEpoch:'1',firstSeq:'1',lastSeq:'1',count:'1',
    membersDigest:hash('original'),cursor:'a',previousSealDigest:null }
  const item = { root:['one','test',randomUUID(),'1'],participants:[{sessionId:'main',agentId:'agt_a'}],
    entries:[{sourceId:'core',manifest:{partitions:[part]}}] }
  const before = contentIdentity(item)
  part.cursor = 'b'
  part.previousSealDigest = hash('earlier')
  assert.equal(contentIdentity(item),before)
  part.membersDigest = hash('different')
  assert.notEqual(contentIdentity(item),before)
  part.membersDigest = hash('original')
  item.participants[0].agentId = 'agt_b'
  assert.notEqual(contentIdentity(item),before)
})

test('detached binary over 1 MiB and empty partition need both EOFs and independent totals',() => {
  const {create,pages,raw} = setup()
  const good = create()
  for (const page of pages) {
    assert.equal(good.page(...page),true)
    assert.equal(good.page(...page),false)
  }
  const result = good.finish()
  assert.equal(result.verifiedBytes,BigInt(raw.length))
  assert.equal(result.events.size,1)
  assert.deepEqual(Buffer.concat([...result.objects.values()][0].parts),raw)
  assert.throws(() => good.finish())
  for (let skip=0;skip<pages.length;skip++) {
    const bad = create()
    assert.throws(() => {
      for (const [i,page] of pages.entries()) if (i!==skip) bad.page(...page)
      bad.finish()
    })
  }
})

test('changed repeat, wrong snapshot, early EOF, altered content and cycling cursors are terminal',() => {
  const {create,pages} = setup()
  for (const change of [
    v => { v.sourceSnapshotId = randomUUID() },
    v => { v.nextCursor = null },
    v => { v.items[0].data = randomBytes(CHUNK_BYTES).toString('base64url') },
    v => { v.nextCursor = pages[2][0] },
    v => { v.firstOrdinal = '5' },
  ]) {
    const bad = create()
    bad.page(...pages[0])
    bad.page(...pages[1])
    const [cursor,edit] = clone(pages[2])
    change(edit)
    delete edit.pageDigest
    edit.pageDigest = hash(edit)
    assert.throws(() => {
      bad.page(cursor,edit)
      for (const p of pages.slice(3)) bad.page(...p)
      bad.finish()
    })
    const second = create()
    for (const p of pages.slice(0,3)) second.page(...p)
    assert.throws(() => second.page(cursor,edit))
  }
})

test('the receipt belongs to the exact receiver, snapshot, verified totals and one delivery',() => {
  const signer = createSigner('RECEIPT')
  const trust = createTrust({tenantId:'a',environmentId:'b',generation:'run',notBefore:0,expiresAt:10000,
    clock:() => 1234,active:() => true,keys:{receiver:{RECEIPT:signer.publicKey}}})
  const snapshotId = hash('current')
  const manifest = {snapshotId,coverage:{bytes:'25',members:'2'},expiresAt:'9000'}
  const state = {manifest,manifestDigest:hash(manifest),snapshotId}
  const scope = {actorPrincipalId:randomUUID(),authEpoch:randomUUID(),recipient:'reader',deliveryId:randomUUID()}
  const body = receiptBody(scope,manifest,state.manifestDigest,randomUUID())
  const signed = signer.sign(body)
  const seen = new Set()
  assert.deepEqual(verifyReceipt(signed,state,scope,trust,seen),signed)
  assert.throws(() => verifyReceipt(signed,state,scope,trust,seen))
  for (const edit of [{receiptId:randomUUID()},{snapshotId:hash('old')},{EOF:false},{verifiedBytes:'26'},
    {verifiedMembers:'1'},{view:'SUMMARY'},{subject:randomUUID()},{authEpoch:randomUUID()},{receiver:'other'}]) {
    assert.throws(() => verifyReceipt(signer.sign({...body,...edit}),state,scope,trust,edit.receiptId ? seen : new Set()))
  }
})
