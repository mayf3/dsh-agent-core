import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { canonical, check, hash, SOURCES } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { objectKey } from '../../src/workflow-trace-reader/content.js'
import { receiptBody } from '../../src/workflow-trace-reader/recipient.js'
import { accountForCut, verifyEvidenceView } from '../../src/workflow-trace-consumer/accounting.js'
import { pendingCoverage, requirePending, verifyAccounting, deliveredTrace } from '../../src/workflow-trace-consumer/verdict.js'

// Unit inputs begin after native verification. No untrusted manifest, test
// signer or counter can be supplied through the installed SDK.
function sample() {
  const root = ['a','b',randomUUID(),'1']
  const sources = {}
  const differences = []
  const edges = []
  for (const [i,id] of SOURCES.entries()) {
    const closure = {protectedFromStart:true,admissionClosed:true,drained:true,fenced:true}
    const manifest = {closure,partitions:[],obligations:[],gaps:[]}
    const state = {manifest,memberProofs:new Map(),events:new Map(),objects:new Map(),pages:[{}],verifiedBytes:0n}
    const n = [1,10,4][i]
    const entries = []
    for (let j=1;j<=n;j++) {
      const seq = String(j)
      const eventKey = [id,'s','1',seq,'0']
      const row = {eventKey,native:{},kind:'SESSION',stage:'EVENT',parents:[],objects:[]}
      if (id === 'svc') {
        if (j === 4) Object.assign(row,{kind:'SVC_CHECKPOINT',stage:'FENCED',native:{workflowStateVersion:'3'}})
        else Object.assign(row,{kind:'SVC_EVENT',stage:'COMMITTED',native:{eventSequence:seq,
          workflowStateVersion:seq,eventType:j===1?'INSTANCE_CREATED':'WORKFLOW_TRANSITION_COMMITTED'}})
      }
      if (id === 'harness') {
        const metadata = {objectId:seq,sourceVersion:'1',stage:'EVENT',classification:'PRIVATE',
          byteLength:j===1?'0':'3',sha256:hash(seq)}
        state.objects.set(objectKey(id,metadata),{metadata:structuredClone(metadata)})
        state.verifiedBytes += BigInt(metadata.byteLength)
        row.objects.push(metadata)
        if (j>1) row.parents.push([root,entries.at(-1)[0],root,eventKey,'NEXT',null,null,'0'])
        edges.push(...row.parents)
      }
      const key = canonical(eventKey)
      entries.push([eventKey,hash(row)])
      state.events.set(key,row)
      state.memberProofs.set(key,{memberDigest:hash(row),recordDigest:hash(row)})
    }
    manifest.partitions.push({streamId:'s',writerEpoch:'1',firstSeq:'1',lastSeq:String(n),
      count:String(n),membersDigest:hash(entries)})
    if (id === 'svc') manifest.partitions.push({streamId:'empty',writerEpoch:'1',firstSeq:'1',
      lastSeq:'0',count:'0',membersDigest:hash([])})
    const expected = String(id === 'svc' ? 2 : n)
    differences.push({sourceId:id,unit:['EVENT','NATIVE_OBJECT','PARTITION'][i],expected,observed:expected,
      members:String(n),missing:'0',unexpected:'0',conflicting:'0'})
    sources[id] = state
  }
  const body = {sender:'core',recipient:'svc',launchId:randomUUID()}
  const [send,receive] = ['core','svc'].map(id=>sources[id].events.values().next().value)
  const obligation = {launchId:body.launchId,from:[root,send.eventKey],to:null,status:'SETTLED'}
  sources.core.manifest.obligations.push(obligation)
  sources.svc.manifest.obligations.push({...obligation,to:[root,receive.eventKey]})
  const compute = () => accountForCut({root,sources},edges,[{send,receive,body}])
  const proof = compute()
  const coverage = pendingCoverage(sources,proof,{...proof.sizes,differences,modelRequests:'4',
    modelRetries:'0',modelFailures:'0',toolCalls:'2',toolTransports:'4',workflowAttempts:'2',
    sessions:'2',sessionRows:'10'})
  const expiresAt = Date.now()+60000
  const manifest = {root,coverage,evidenceDigest:proof.digest,snapshotId:hash(root),expiresAt:String(expiresAt)}
  return {compute,proof,coverage,sources,edges,manifest,expiresAt}
}

test('references cover numeric 1..10, the sealed empty partition, zero-byte objects, and both handoff sides',()=>{
  const {proof,compute,sources,manifest,coverage} = sample()
  assert.deepEqual(proof.accounting,{partitions:'4',objectGroups:'1',obligations:'2'})
  assert.equal(proof.digest,compute().digest)
  verifyAccounting(manifest,sources,proof)
  let active = true
  const evidence = proof.bind(()=>check(active))
  verifyEvidenceView({evidence,manifest})
  const privateRows = [...evidence()]
  const p = privateRows.find(x=>x.key[1] === 'harness' && x.key[0] === 'PARTITION')
  const list = [...p.members('fulfilled')]
  assert.equal(list[9][0][3],'10')
  assert.deepEqual(p.sets.expected,p.sets.fulfilled)
  assert.equal(p.sets.expected.digest,hash(list))
  assert.deepEqual([...p.members('expected')],list)
  for (const bucket of ['notApplicable','inFlight','unresolved','unexpected','conflicting']) {
    assert.deepEqual(p.sets[bucket],{count:'0',digest:hash([])})
    assert.deepEqual([...p.members(bucket)],[])
  }
  assert.throws(()=>[...p.members('other')])
  assert.equal(privateRows.find(x=>x.key[2]==='empty').sets.expected.count,'0')
  assert.throws(()=>verifyEvidenceView({evidence:()=>privateRows.slice(1),manifest}))
  list[0][0][3]='7'
  p.sets.fulfilled.count='8'
  verifyEvidenceView({evidence,manifest})
  const it=p.members('expected')
  it.next()
  active=false
  assert.throws(()=>it.next())
  assert.throws(()=>[...evidence()])
  assert.equal(coverage.complete,false)
})

test('material changes after capture, missing seals, unresolved effects and extra objects prevent accounting',()=>{
  for (const edit of [
    s=>{s.core.manifest.gaps.push('ERASED')},
    ...['protectedFromStart','drained','admissionClosed','fenced'].map(k=>s=>{s.svc.manifest.closure[k]=false}),
    s=>{s.harness.memberProofs.clear()},
    s=>{s.core.manifest.obligations[0].status='PENDING'},
    s=>{s.svc.manifest.obligations=[]},
    s=>{s.core.events.values().next().value.kind='wrong'},
    s=>{s.core.memberProofs.values().next().value.memberDigest=hash('changed')},
    s=>{s.svc.manifest.partitions[1].membersDigest=hash('hidden')},
    s=>{s.harness.objects.set('extra',{})},
    s=>{s.harness.objects.values().next().value.metadata.byteLength='7'},
    s=>{s.harness.verifiedBytes++},
    s=>{s.svc.manifest.partitions=[]},
  ]) {
    const {compute,sources}=sample()
    edit(sources)
    assert.throws(compute)
  }
  const {compute,edges}=sample()
  edges.shift()
  assert.throws(compute)
})

test('pending evidence accepts only the exact axes and independently matched business version',()=>{
  const {coverage,manifest,sources,proof}=sample()
  for (const [k,v] of Object.entries({attribution:'VERIFIED',profile:'LEGACY',structure:'GAP',
    content:'PARTIAL',requestedView:'SUMMARY',denominatorKnown:false,delivery:'VERIFIED',
    viewOK:true,disclosure:'RESTRICTED',complete:true,finality:'LIVE',verifiedThroughCut:true,
    obligations:'UNKNOWN',business:'SUCCEEDED',gaps:['TRUNCATED'],members:'14',sourceOK:true})) {
    assert.throws(()=>requirePending({...coverage,[k]:v}))
  }
  for (const k of Object.keys(coverage)) {
    const item=structuredClone(coverage)
    delete item[k]
    assert.throws(()=>requirePending(item))
  }
  for (const edit of [
    m=>{m.evidenceDigest=hash('other')},
    m=>{m.coverage.businessOutcome.workflowStateVersion='4'},
    m=>{m.coverage.accounting.partitions='3'},
    m=>{m.coverage.objects='9'},
    m=>{m.coverage.differences[2].conflicting='1'},
    m=>{m.coverage.differences[2].expected=null},
  ]) {
    const m=structuredClone(manifest)
    edit(m)
    assert.throws(()=>verifyAccounting(m,sources,proof))
  }
})

test('the final verdict needs the current release, spent receipt, exact input and whole page set',()=>{
  const {manifest,expiresAt,sources}=sample()
  const scope={actorPrincipalId:randomUUID(),authEpoch:randomUUID(),deliveryId:randomUUID(),recipient:'reader',view:'FULL'}
  const state={cut:{sources},manifest,manifestDigest:hash(manifest),snapshotId:manifest.snapshotId,expiresAt}
  const selected={workflowInstanceId:manifest.root[2]}
  const grant={scope,selected,beforeSeal:()=>{},active:()=>true}
  const body=receiptBody(scope,manifest,state.manifestDigest,randomUUID())
  const consumed=new Set([body.receiptId,body.deliveryId])
  const receiver={available:()=>true}
  const config={receiver,audit:{writeAudit:()=>true},
    trust:{assertCurrent:()=>{},verify:(id,kind,receipt)=>receipt.body}}
  const read=(change={},spent=consumed,gate=grant,n=3,changes={})=>
    deliveredTrace({grant:gate,state},{body:{...body,...change}},spent,n,{...config,...changes})
  const result=read()
  assert.equal(result.complete,true)
  assert.equal(result.coverage.attribution,'EXACT')
  assert.equal(result.denominatorKnown,true)
  assert.equal(result.profile,'PROTECTED')
  assert.equal(result.verifiedThroughCut,true)
  assert.equal(result.delivery,'VERIFIED')
  assert.equal(result.businessOutcome.workflowStateVersion,'3')
  assert.equal(manifest.coverage.complete,false)
  assert.equal(JSON.stringify(result.coverage).includes(manifest.evidenceDigest),false)
  for (const field of ['manifestDigest','snapshotId','verifiedMembers','verifiedBytes','authEpoch','subject','receiver',
    'receiptId','deliveryId','expiresAt','view','EOF']) {
    assert.throws(()=>read({[field]:field==='EOF'?false:'other'}))
  }
  assert.throws(()=>read({},new Set([body.deliveryId])))
  assert.throws(()=>read({},new Set([body.receiptId])))
  assert.throws(()=>read({},consumed,{...grant,active:()=>false}))
  assert.throws(()=>read({},consumed,{...grant,beforeSeal:()=>check(false)}))
  assert.throws(()=>read({},consumed,{...grant,selected:{workflowInstanceId:randomUUID()}}))
  assert.throws(()=>read({},consumed,grant,2))
  assert.throws(()=>read({},consumed,grant,3,{receiver:{available:()=>false}}))
  assert.throws(()=>read({},consumed,grant,3,{audit:{writeAudit:()=>false}}))
  assert.throws(()=>read({},consumed,grant,3,{trust:{verify:()=>check(false)}}))
  let active=true
  const race={audit:{writeAudit:()=>{ active=false; return true }}}
  assert.throws(()=>read({},consumed,{...grant,active:()=>active},3,race))
  assert.equal(active,false)
})
