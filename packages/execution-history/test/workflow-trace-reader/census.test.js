import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareSet, differences, verifyCensus } from '../../src/workflow-trace-reader/census.js'

test('an equal total can contain both an omitted member and an unexpected member',() => {
  const expected = [[1,'a'],[2,'b'],[3,'c'],[4,'d']]
  const observed = [[4,'d'],[2,'x'],[3,'c'],[5,'a']]
  const key = row => row[0]
  assert.deepEqual(compareSet(expected,observed,key),
    {expected:'4',observed:'4',missing:'1',unexpected:'1',conflicting:'1'})
  assert.throws(()=>compareSet(expected,[...observed,[4,'d']],key))
  assert.throws(()=>compareSet([...expected,[1,'a']],observed,key))
})

test('receipt verification checks actual denominators, including empty service partitions',()=>{
  const events = [{eventKey:['core','a','1','1','0']}]
  const binary = {byteLength:'5',sha256:'a'.repeat(64)}
  const unit = {kind:'SESSION',stage:'OPEN',invocationId:null,...binary}
  const session = {eventKey:['harness','b','1','1','0'],kind:'SESSION',stage:'OPEN',native:{invocationId:null},
    objects:[binary]}
  const census = [['s','3'],['t','0']].map(([streamId,count])=>({streamId,count,writerEpoch:'1',membersDigest:'f'.repeat(64)}))
  const sources = {core:{events:new Map([[1,events[0]]]),manifest:{partitions:[{count:'1'}]}},
    harness:{events:new Map([[1,session]]),manifest:{partitions:[{count:'1'}]}},
    svc:{events:new Map([[1,{}],[2,{}],[3,{}]]),manifest:{partitions:structuredClone(census)}}}
  const controls = {harnessCheckpoint:{streams:[{streamId:'b',objects:[unit]}]},svcCheckpoint:{census}}
  const rows = differences(sources,{events},controls)
  assert.deepEqual(rows.map(r=>[r.unit,r.expected,r.observed,r.members]),
    [['EVENT','1','1','1'],['NATIVE_OBJECT','1','1','1'],['PARTITION','2','2','3']])
  for (const k of ['expected','observed','members','missing','unexpected','conflicting','sourceId','unit']) {
    const bad = structuredClone(rows)
    bad[2][k]='7'
    assert.throws(()=>verifyCensus(bad,sources))
  }
  const bad = structuredClone(controls)
  bad.harnessCheckpoint.streams[0].objects[0].sha256='b'.repeat(64)
  assert.throws(()=>differences(sources,{events},bad))
  census.pop()
  assert.throws(()=>differences(sources,{events},controls))
})
