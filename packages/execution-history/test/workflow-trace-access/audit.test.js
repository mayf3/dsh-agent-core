import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { replayAudit } from '../../../../examples/workflow-trace/audit.mjs'
import { hash } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

function example() {
  const reader = {authEpoch:randomUUID(),actorPrincipalId:randomUUID()}
  const deliveryId = randomUUID()
  const subject = hash([reader.authEpoch,reader.actorPrincipalId,deliveryId])
  const snapshotId = randomUUID()
  const manifestDigest = hash('manifest')
  const receipt = hash('receipt')
  const holdId = randomUUID()
  const releaseId = randomUUID()
  const range = {partition:'finished'}
  const rangeKey = hash([snapshotId,manifestDigest,range])
  const frame = {action:'RECEIVER',subject,releaseId,rangeKey,policyDigest:hash('policy'),viewer:hash('viewer'),replayOf:null}
  const rows = [
    {action:'HELD',holdId,range,snapshotId,manifestDigest},
    ...['READY','COMMITTED','DELIVERED'].map(outcome=>({...frame,outcome})),
    {action:'RELEASED',holdId,outcome:'DELIVERED'},
    {action:'VERIFIED',deliveryId,receipt},
  ]
  return {reader,receipt,rows}
}

test('cold release audit must agree with the original signed receipt, viewer, range and reservation',() => {
  const {reader,rows,receipt} = example()
  const read = data => replayAudit(data,[receipt],reader)
  assert.equal(read(rows).VERIFIED,1)
  for (let idx=0;idx<rows.length;idx++) {
    assert.throws(()=>read(rows.filter((_,n)=>n!==idx)))
    assert.throws(()=>read(rows.flatMap((r,n)=>n===idx?[r,r]:[r])))
  }
  for (const edit of [
    a=>a[0].manifestDigest = hash('other'), a=>a[1].viewer = hash('other'),
    a=>a[2].releaseId = randomUUID(), a=>a[3].replayOf = randomUUID(), a=>a[4].holdId = randomUUID(),
    a=>a[5].deliveryId = randomUUID(), a=>a[5].receipt = hash('other'),
  ]) {
    const changed = structuredClone(rows)
    edit(changed)
    assert.throws(()=>read(changed))
  }
  assert.throws(()=>replayAudit(rows,[receipt],{...reader,authEpoch:randomUUID()}))
})

test('an interrupted confirmation preserves a single unknown without an inferred receipt',()=>{
  const {reader,rows,receipt} = example()
  rows[3].outcome = 'UNKNOWN'
  rows[4] = {action:'UNKNOWN',holdId:rows[0].holdId}
  rows.pop()
  assert.equal(replayAudit(rows,[],reader).RECEIVER_UNKNOWN,1)
  assert.throws(()=>replayAudit(rows,[receipt],reader))
})
