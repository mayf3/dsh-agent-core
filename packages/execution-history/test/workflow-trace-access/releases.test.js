import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createAccess } from '../../../broker/src/capabilities/workflow/trace-access/authority.js'
import { SOURCES,hash } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'

async function environment() {
  const state = {now:1_000_000,allow:true,audit:true,actions:[],tickets:0}
  const workflowInstanceId = randomUUID()
  const context = {tenantId:'tenant',environmentId:'private',actorPrincipalId:randomUUID(),agentId:'agt_one',
    clientId:'client',sourceClientId:'source',recipient:'receiver',channelId:randomUUID(),runId:randomUUID(),
    authEpoch:randomUUID(),purpose:'workflow-debug',view:'FULL'}
  const binding = { context, definitionVersionId:randomUUID(),policyDigest:hash('allow'),expiresAt:state.now+600000 }
  const access = createAccess({binding,clock:() => state.now,
    acquire:async () => {state.tickets++;return {issuedAt:state.now,expiresAt:state.now+60000}},
    current:() => state.allow,writeAudit:row => {state.actions.push(row);return state.audit}})
  state.access = access
  const grant = await access.begin({workflowInstanceId})
  const barrierId = randomUUID()
  Object.assign(state,{grant,workflowInstanceId,barrierId})
  const range = {partition:'manifest',firstOrdinal:'0',itemCount:'1',pageDigest:hash('doc')}
  const detail = {range,snapshotId:hash('snapshot'),manifestDigest:hash('manifest')}
  state.detail = detail
  const snapshots = new Map()
  const holds = new Map()
  async function command(sourceId,action,args,result,hook) {
    const body = {args,sourceId,action,barrierId:state.barrierId,expiresAt:String(state.now+15000),
      context:{...grant.scope,releaseId:randomUUID()}}
    const request = {body}
    const response = await grant.guard({sourceId,action,request},async () => {
      assert.ok(access.sourcePermitted({body}))
      assert.ok(!access.sourcePermitted({body:{...body,action:'other'}}))
      hook?.()
      return {body:{result}}
    })
    assert.ok(!access.sourcePermitted({body}))
    return response
  }
  for (const id of SOURCES) {
    const sourceSnapshotId = randomUUID()
    snapshots.set(id,sourceSnapshotId)
    await command(id,'openInstanceSnapshot',{workflowInstanceId},{candidate:{body:{sourceSnapshotId}}})
  }
  state.hold = async (id,hook) => {
    const holdId = randomUUID()
    await command(id,'hold',{sourceSnapshotId:snapshots.get(id),...detail},
      {holdId,expiresAt:String(state.now+10000)},hook)
    holds.set(id,holdId)
  }
  state.all = async () => { for (const id of SOURCES) await state.hold(id) }
  state.release = async outcome => {
    for (const id of [...holds.keys()].reverse()) {
      await command(id,'release',{sourceSnapshotId:snapshots.get(id),holdId:holds.get(id),outcome},{released:true})
      holds.delete(id)
    }
  }
  state.stage = (callback,override,confirm = value => value) =>
    grant.deliver({...detail,expiresAt:state.now+9000,...override},callback,confirm)
  state.commit = (callback,override) => state.stage((id,until,authorize) => {
    authorize()
    return callback(id)
  },override)
  return state
}

test('all source holds bind the same final range and can release once per attempt',async () => {
  const s = await environment()
  const ids = new Set()
  const commit = id => { assert.ok(!ids.has(id));ids.add(id);return 42 }
  await assert.rejects(s.commit(commit))
  await assert.rejects(s.hold('svc'))
  await s.all()
  await assert.rejects(s.commit(commit,{snapshotId:hash('other')}))
  await assert.rejects(s.commit(commit,{range:{...s.detail.range,itemCount:'2'}}))
  await assert.rejects(s.commit(commit,{expiresAt:s.now+12000}))
  assert.equal(ids.size,0)
  assert.equal(await s.commit(commit),42)
  await assert.rejects(s.commit(commit))
  await s.release('DELIVERED')
  s.now += 31500
  await s.all()
  assert.equal(await s.commit(commit),42)
  assert.equal(ids.size,2)
  assert.equal(s.tickets,2)
  await s.release('DELIVERED')
  assert.equal(s.access.inFlight(),0)
  s.grant.finish()
  assert.equal(s.grant.active(),false)
  const next = await s.access.begin({workflowInstanceId:s.workflowInstanceId})
  assert.notEqual(next.scope.deliveryId,s.grant.scope.deliveryId)
  await assert.rejects(s.commit(commit))
  assert.equal(s.access.inFlight(),0)
  next.finish()
})

test('quiescence prevents a buffered page and permits only reverse drain',async () => {
  const s = await environment()
  await s.hold('core')
  await s.hold('harness')
  await s.hold('svc',s.access.quiesce)
  let sent = false
  await assert.rejects(s.commit(() => { sent = true }))
  assert.equal(sent,false)
  await s.release('ABORTED')
  assert.equal(s.access.inFlight(),0)
  assert.equal(s.access.blocked(),true)
  await assert.rejects(s.access.begin({workflowInstanceId:s.workflowInstanceId}))
})

test('the actual commitment is synchronous and follows the last policy and audit check',async () => {
  for (const flag of ['audit','allow','rollback','expiry','quiesce']) {
    const s = await environment()
    await s.all()
    let issued = false
    const pending = s.commit(() => { issued = true })
    if (flag === 'rollback') s.now--
    else if (flag === 'expiry') s.now += 10000
    else if (flag === 'quiesce') s.access.quiesce()
    else s[flag] = false
    await assert.rejects(pending)
    assert.equal(issued,false,flag)
    if (flag === 'audit' || flag === 'rollback') assert.ok(s.access.blocked())
  }
  const s = await environment()
  await s.all()
  s.audit = false
  let issued = false
  await assert.rejects(s.commit(() => {issued = true}))
  assert.ok(!issued && s.access.blocked())
})

test('a missing ACK or asynchronous commit fences the entire epoch',async () => {
  for (const callback of [() => {throw Error()},() => Promise.resolve()]) {
    const s = await environment()
    await s.all()
    await assert.rejects(s.commit(callback))
    assert.ok(s.access.blocked())
    assert.equal(s.actions.at(-1).outcome,'UNKNOWN')
    assert.equal(s.access.inFlight(),0)
  }
})

test('serialization crossing the last permitted millisecond, quiescence or policy change never writes a frame',async () => {
  for (const cause of ['expires','drains','revokes','omitted']) {
    const s = await environment()
    await s.all()
    let after
    let sent = false
    await assert.rejects(s.stage((id,deadline,authorize) => {
      after = authorize
      if (cause === 'omitted') return
      if (cause === 'expires') s.now = deadline
      if (cause === 'drains') s.access.quiesce()
      if (cause === 'revokes') s.allow = false
      authorize()
      sent = true
    },{expiresAt:s.now+1}))
    assert.equal(sent,false)
    assert.equal(s.actions.at(-1).outcome,'ABORTED')
    assert.throws(after)
  }
})

test('another barrier or snapshot cannot obtain a permit by retaining the same actor',async () => {
  const s = await environment()
  s.barrierId = randomUUID()
  await assert.rejects(s.hold('core'))
  assert.equal(s.access.inFlight(),0)
})

test('a frame placed on the channel is unconfirmed until the exact ACK or verified receipt arrives',async () => {
  for (const fail of [false,true]) {
    const s = await environment()
    await s.all()
    const send = s.stage((id,deadline,authorize) => {
      authorize()
      return id
    },{},async (id,releaseId) => {
      assert.equal(id,releaseId)
      assert.equal(s.access.inFlight(),1)
      assert.equal(s.actions.at(-1).outcome,'COMMITTED')
      if (fail) throw new Error('ACK_LOST')
      return true
    })
    if (fail) await assert.rejects(send)
    else assert.equal(await send,true)
    const records = s.actions.filter(r => r.action === 'RECEIVER')
    assert.deepEqual(records.map(r => r.outcome),['READY','COMMITTED',fail ? 'UNKNOWN' : 'DELIVERED'])
    assert.equal(new Set(records.map(r => r.releaseId)).size,1)
    assert.equal(s.access.blocked(),fail)
    assert.equal(s.access.inFlight(),0)
  }
})
