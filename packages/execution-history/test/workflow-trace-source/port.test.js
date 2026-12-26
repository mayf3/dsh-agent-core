import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { PROFILE, SOURCES, hash } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { createTrust, createSigner } from '../../../broker/src/capabilities/workflow/trace-wire/trust.js'
import { requestFor, verifyResponse } from '../../../broker/src/capabilities/workflow/trace-wire/protocol.js'
import { createCorePort } from '../../../production-runtime/src/workflow/trace-source/port.js'

function provision() {
  const root = ['tenant','environment',randomUUID(),'1']
  const signers = Object.fromEntries(['REQUEST','RESPONSE','CANDIDATE','SEAL'].map(k => [k,createSigner(k)]))
  const keys = { core:Object.fromEntries(Object.entries(signers).map(([k,v]) => [k,v.publicKey])) }
  let now = 100000
  const clock = () => now
  const trust = createTrust({ keys,tenantId:root[0],environmentId:root[1],generation:'1',
    clock,active:() => true,notBefore:1,expiresAt:1000000 })
  const catalog = { version:'1',sourceVersion:'v1',policyVersion:'p1',
    producers:[{streamId:'a',writerEpoch:'1',routeId:'r',allowedFactKinds:['ORIGIN']}] }
  const checkpointDigest = hash('cut')
  const frozen = { root,closed:true,protectedFromStart:true,catalog,checkpointDigest,gaps:[],obligations:[],events:[] }
  let allowed = true
  const audits = []
  const port = createCorePort({ trust,signers,domainId:randomUUID(),observe:() => frozen,clock,
    authorize:() => allowed,writeAudit:r => { audits.push(r); return true } })
  const scope = { tenantId:root[0],environmentId:root[1],clientId:'caller',sourceClientId:'service',agentId:'agt_reader',
    actorPrincipalId:randomUUID(),recipient:'controlled',channelId:'private',purpose:'debug',runId:randomUUID(),
    view:'FULL',authEpoch:'1' }
  function open() {
    const barrierId = randomUUID()
    const viewer = { ...scope,deliveryId:randomUUID() }
    const request = (action,args) => signers.REQUEST.sign(requestFor({
      sourceId:'core',action,args,barrierId,scope:viewer,clock }))
    const send = signed => verifyResponse(trust,signed,port.request(signed),clock())
    const initial = request('openInstanceSnapshot',{ workflowInstanceId:root[2],rootRevision:'1',mode:'FINAL',upstream:[] })
    const { candidate,manifest } = send(initial)
    const { sourceSnapshotId,catalogDigest,manifestDigest } = candidate.body
    const [part] = manifest.partitions
    const vector = [PROFILE,barrierId,[root],SOURCES.map(id => id === 'core'
      ? [id,sourceSnapshotId,hash(candidate)] : [id,randomUUID(),hash(id)])]
    const call = (op,args) => send(request(op,{ sourceSnapshotId,...args }))
    return {
      part,replay:() => send(initial),
      drain:() => call('readPartition',{ partition:['a','1'],cursor:part.cursor }),
      seal:() => call('seal',{mode:'FINAL',catalogDigest,manifestDigest,vector,
        barrierVectorDigest:hash(vector),closureDigest:hash('closure')}).seal,
      hold:() => call('hold',{snapshotId:hash(vector),manifestDigest,range:{
        partition:'manifest',firstOrdinal:'0',itemCount:'1',pageDigest:manifestDigest }}),
      release:holdId => call('release',{holdId,outcome:'UNKNOWN'}),
    }
  }
  return { open,port,audits,frozen,revoke:() => { allowed = false },expire:() => { now += 40000 } }
}

test('even an empty partition is read. Only one branch can extend a seal and replay never rolls it back',() => {
  const {open,audits} = provision()
  const a = open()
  const b = open()
  assert.equal(a.part.previousSealDigest,null)
  assert.throws(a.replay)
  assert.throws(a.seal,{code:'INDEX_LAG'})
  assert.equal(a.drain().itemCount,'0')
  b.drain()
  const first = a.seal()
  assert.throws(b.seal,{code:'CUT_UNSTABLE'})
  const c = open()
  assert.equal(c.part.previousSealDigest,hash(first))
  c.drain()
  const second = c.seal()
  assert.deepEqual(a.seal(),first)
  assert.equal(open().part.previousSealDigest,hash(second))
  assert.equal(audits.filter(r => r.action === 'SEALED').length,2)
})

test('a source is fenced after an unknown release, a revoked reader or an expired hold',() => {
  for (const fault of ['unknown','revoke','expiry']) {
    const {open,port,revoke,expire} = provision()
    const a = open()
    a.drain()
    a.seal()
    const {holdId} = a.hold()
    if (fault === 'unknown') assert.deepEqual(a.release(holdId),{released:true})
    else {
      if (fault === 'expiry') expire()
      else revoke()
      assert.throws(() => a.release(holdId))
    }
    assert.equal(port.active(),false)
    assert.throws(a.drain)
    assert.throws(open)
  }
})

test('the same cursor cannot read a changed source checkpoint',() => {
  const {open,frozen} = provision()
  const a = open()
  frozen.checkpointDigest = hash('other')
  assert.throws(a.drain,{code:'SNAPSHOT_EXPIRED'})
})
