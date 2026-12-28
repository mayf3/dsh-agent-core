import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { makeFx } from '../helpers/fake-child.js'
import { createIngressDelivery } from '../../src/ingress-delivery.js'
import { TurnReconciliationStore } from '../../src/reconciliation/index.js'

const agentId = 'agt_local'
const requestId = 'isolated-1'
const key = { requestId }
const req = Object.freeze({ requestId, agentId, sessionMode: 'main', message: 'inert \n Δ' })
const origin = Object.freeze({ kind: 'inter_agent', sourceAgentId: 'agt_source', correlation: 'first:isolated-1' })
const control = Object.freeze({ messageOrigin: origin })
const load = () => import('../../src/conversation/delivery-witness.js')
const digest = (handle) => createHash('sha256').update(JSON.stringify([
  'agent-router/delivery-witness/v1', requestId, agentId, 'main', handle,
  'inter_agent', origin.sourceAgentId, origin.correlation, req.message,
])).digest('hex')

async function setup(t, timeout = 10000, change = null) {
  const dir = mkdtempSync(join(tmpdir(), 'witness-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const persistenceFile = join(dir, 'record.json')
  const store = new TurnReconciliationStore({ persistenceFile })
  const fx = makeFx({ reconciliationStore: store, agentId, generation: 7,
    deadlines: { promptReceiptTimeoutMs: timeout, turnTimeoutMs: 30000 } })
  await fx.readyNow()
  t.after(() => fx.childExit())
  const { createDeliveryWitness } = await load()
  const { bind, take } = createDeliveryWitness()
  let observed
  const router = createIngressDelivery({
    log: { log() {}, error() {} }, reconciliationStore: store, takeDeliveryWitness: take,
    workspaceBootstrap: { resolveWorkspace: () => dir },
    resolveAgentById: id => ({ id }), resolveAgentRef: id => ({ id }),
    routeChain: { admitWithRouteChain(id, input) {
      observed = input.opts
      const { sessionId, message, opts } = change ? change(input) : input
      return fx.proc.deliver(sessionId, message, opts)
    } },
  })
  t.after(() => router.dispose())
  return { ...fx, store, router, bind, take, persistenceFile,
    cold: () => new TurnReconciliationStore({ persistenceFile }),
    snapshot: () => store.resolveCallerCorrelation(key).snapshot,
    observed: () => observed }
}

test('late result plus error cannot bind an affirmative native message', async (t) => {
  const fx = makeFx({ agentId, deadlines: { promptReceiptTimeoutMs: 10000, turnTimeoutMs: 30000 } })
  await fx.readyNow()
  t.after(() => fx.childExit())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const rejected = assert.rejects(fx.proc.deliver('main', req.message, { callerCorrelation: key }),
    { status: 'outcome_unknown' })
  const call = fx.writes.find(m => m.method === 'session/prompt')
  assert.ok(call, 'the prompt must reach the wire before expiry')
  t.mock.timers.tick(10001)
  await rejected
  assert(fx.proc.latePromptTombstones.has(call.id))
  fx.emit({ id: call.id, error: { code: 'denied' }, result: { messageId: 'm-conflict' } })
  assert.equal(fx.store.resolveCallerCorrelation(key).snapshot.messageId, null)
})

test('bound before write, immutable across receipt, completion and cold read', async (t) => {
  const f = await setup(t)
  f.bind(req, control)
  const result = f.router.deliver(req, control)
  const call = f.writes.find(m => m.method === 'session/prompt')
  const handle = call.params.turnExecutionId
  const expected = digest(handle)
  assert.deepEqual(call.params.messageOrigin, origin)
  assert.equal(call.params.contentBlocks[0].text, req.message)
  assert(Object.isFrozen(f.observed()) && Object.isFrozen(f.observed().messageOrigin))
  assert.equal(f.snapshot().deliveryOriginDigest, expected)
  assert.equal(f.snapshot().messageId, null)
  const raw = JSON.parse(readFileSync(f.persistenceFile)).records[0]
  assert.equal(raw.deliveryOriginDigest, expected)
  assert.equal(raw.ingressCorrelation, null)
  for (const secret of [origin.sourceAgentId, origin.correlation, req.message]) {
    assert(!JSON.stringify(raw).includes(secret))
  }
  f.respondTo('session/prompt', { messageId: 'm-1' })
  assert.equal((await result).messageId, 'm-1')
  f.completeTurn('main', 'm-1', 'inert')
  const cold = f.cold()
  for (const source of [f.store, cold]) {
    const a = source.resolveCallerCorrelation(key)
    const b = source.getTurnReconciliation(handle)
    assert.equal(a.state, 'settled')
    assert.deepEqual(a.snapshot, b.snapshot)
    assert.equal(a.snapshot.messageId, 'm-1')
    assert.equal(b.snapshot.deliveryOriginDigest, expected)
  }
  const { deliveryOriginDigest } = await load()
  const input = {requestId, agentId, sessionId:'main', handle, messageOrigin:origin, message:req.message}
  assert.equal(deliveryOriginDigest(input),expected)
  for (const k of ['requestId','agentId','sessionId','handle','message']) {
    assert.notEqual(deliveryOriginDigest({...input,[k]:input[k]+'X'}),expected)
  }
  for (const k of ['sourceAgentId','correlation']) {
    assert.notEqual(deliveryOriginDigest({...input,messageOrigin:{...origin,[k]:origin[k]+'X'}}),expected)
  }
})

for (const mode of ['missing', 'copied', 'foreign', 'wrong-control', 'replayed', 'cloned-opts', 'changed-body', 'other-session']) {
  test('cannot attest ' + mode, async t => {
    const f = await setup(t, 1000, x => {
      if (mode === 'cloned-opts') return {...x,opts:{...x.opts}}
      if (mode === 'changed-body') return {...x,message:'different'}
      if (mode === 'other-session') return {...x,sessionId:'other'}
      return x
    })
    if (mode === 'foreign') (await load()).createDeliveryWitness().bind(req,control)
    else if(mode !== 'missing') f.bind(req,control)
    if(mode==='replayed') f.take(req,control)
    const result=f.router.deliver(mode==='copied'?Object.freeze({...req}):req,
      mode==='wrong-control'?Object.freeze({...control}):control)
    f.respondTo('session/prompt',{messageId:'m-1'})
    await result
    f.completeTurn(mode==='other-session'?'other':'main','m-1','inert')
    assert(!Object.hasOwn(f.snapshot(),'deliveryOriginDigest'))
    assert.equal(f.snapshot().messageId,'m-1')
    assert(!Object.hasOwn(f.cold().resolveCallerCorrelation(key).snapshot,'deliveryOriginDigest'))
  })
}

test('malformed attached evidence prevents cold trust', async t => {
  const f=await setup(t)
  f.bind(req,control)
  const result=f.router.deliver(req,control)
  f.respondTo('session/prompt',{messageId:'m-1'})
  await result
  f.completeTurn('main','m-1','inert')
  for (const value of [null,'','A'.repeat(64),'a'.repeat(63),4]) {
    const db=JSON.parse(readFileSync(f.persistenceFile))
    db.records[0].deliveryOriginDigest=value
    writeFileSync(f.persistenceFile,JSON.stringify(db))
    assert.equal(f.cold().businessAdmissionStatus().ready,false)
  }
})

for (const kind of ['immediate-error', 'late-error', 'late-success']) {
  test('bound receipt handling ' + kind, async t => {
    const late = kind.startsWith('late')
    const f = await setup(t)
    if (late) t.mock.timers.enable({ apis: ['setTimeout'] })
    f.bind(req, control)
    const wait = f.router.deliver(req, control)
    const rejected = assert.rejects(wait)
    const call = f.writes.find(m => m.method === 'session/prompt')
    assert.ok(call, 'expiry before the first write is a different outcome')
    const handle = call.params.turnExecutionId
    assert.equal(f.snapshot().deliveryOriginDigest, digest(handle))
    if (late) {
      t.mock.timers.tick(10001)
      await rejected
      assert(f.proc.latePromptTombstones.has(call.id))
    }
    f.emit({ id: call.id, result: { messageId: 'returned' },
      ...(kind === 'late-success' ? {} : { error: { code: 'denied' } }) })
    await rejected
    const expected = kind === 'late-success' ? 'returned' : null
    assert.equal(f.snapshot().messageId, expected)
    assert.equal(f.cold().getTurnReconciliation(handle).snapshot.messageId, expected)
  })
}

test('frozen data exactly once, no mutable/getter provenance or same-store rebinding', async t => {
  const f = await setup(t)
  assert.throws(() => f.bind({ ...req }, control))
  assert.throws(() => f.bind(req, { ...control }))
  assert.throws(() => f.bind(req, Object.freeze({ messageOrigin: { ...origin } })))
  let accessed = false
  const accessor = Object.freeze({ ...req, get message() { accessed = true; return req.message } })
  assert.throws(() => f.bind(accessor, control))
  assert.equal(accessed, false)
  f.bind(req, control)
  assert.throws(() => f.bind(req, control))
  assert.equal(f.take(req, control), true)
  assert.equal(f.take(req, control), false)
  assert.throws(() => createIngressDelivery({ reconciliationStore: f.store, takeDeliveryWitness: () => true }))
})

test('private witness crosses real mounted route, preparation, RPC and durable store', async t => {
  const { apply } = await import('../../src/index.js')
  const { createDeliveryWitness } = await load()
  const dir = mkdtempSync(join(tmpdir(), 'witness-mount-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const persistenceFile = join(dir, 'record.json')
  const services = {
    agentDefinition: { listAgents: () => [{ id: agentId }], getAgent: id => ({ id }) },
    workspaceBootstrap: { resolveWorkspace: () => dir, resolveDshHome: () => dir, ensure: async () => ({workspace:dir,dshHome:dir}) },
  }
  const ctx = {
    get: name => services[name], provide: (name, service) => { services[name] = service },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') t.after(stop) },
  }
  const { bind, take } = createDeliveryWitness()
  let fx
  const active = apply(ctx, {
    bindingsStoreFile: join(dir, 'bindings.json'), agentProfile: 'inert',
    reconciliationStoreFile: persistenceFile, productionRoot: dir,
    takeDeliveryWitness: take, provisionHome() {},
    processFactory(opts) {
      fx = makeFx({ ...opts, autoPrepare: true })
      fx.proc.spawn = () => fx.proc // makeFx already attached the inert child.
      return fx.proc
    },
  })
  assert.equal(active.bind, undefined)
  assert.equal(active.takeDeliveryWitness, undefined)
  bind(req, control)
  const result = active.deliver(req, control)
  let failure
  result.catch(error => { failure = error })
  async function waitFor(method) {
    for (let i = 0; i < 100; i++) {
      if (failure) throw failure
      const call = fx?.writes.find(v => v.method === method)
      if (call) return call
      await new Promise(resolve => setTimeout(resolve, 4))
    }
    throw new Error('missing ' + method)
  }
  try {
    await waitFor('initialize')
    fx.respondTo('initialize', { registeredProviders: [fx.proc.provider], deliveryReadiness: { version: 1 } })
    const frame = await waitFor('session/prompt')
    assert.equal(fx.writes.filter(c => c.method === 'session/prepare').length, 1)
    assert.equal(frame.params.contentBlocks[0].text, req.message)
    assert.deepEqual(frame.params.messageOrigin, origin)
    const expected = digest(frame.params.turnExecutionId)
    assert.equal(active.resolveCallerCorrelation(key).snapshot.deliveryOriginDigest, expected)
    fx.respondTo('session/prompt', { messageId: 'bound' })
    const accepted = await result
    fx.completeTurn('main', 'bound', 'inert')
    assert.equal(accepted.messageId, 'bound')
    const cold = new TurnReconciliationStore({ persistenceFile })
    assert.equal(cold.getTurnReconciliation(accepted.reconciliationHandle).snapshot.deliveryOriginDigest, expected)
  } finally {
    fx?.childExit()
  }
})

test('cold denial when durable flags contradict a receipt, absent legacy fields stay absent', async t => {
  const f = await setup(t)
  f.bind(req, control)
  const result = f.router.deliver(req, control)
  f.respondTo('session/prompt', { messageId: 'm-1' })
  await result
  f.completeTurn('main', 'm-1', 'inert')
  const saved = readFileSync(f.persistenceFile)
  for (const field of ['admitted', 'promptWriteAttempted', 'deliveryOriginDigest']) {
    const db = JSON.parse(saved)
    if (field === 'deliveryOriginDigest') delete db.records[0][field]
    else db.records[0][field] = false
    writeFileSync(f.persistenceFile, JSON.stringify(db))
    const cold = f.cold()
    assert.equal(cold.businessAdmissionStatus().ready, true)
    const byKey = cold.resolveCallerCorrelation(key)
    assert.equal(byKey.snapshot.messageId, 'm-1')
    assert(!Object.hasOwn(byKey.snapshot, 'deliveryOriginDigest'))
    assert.deepEqual(byKey.snapshot, cold.getTurnReconciliation(byKey.handle).snapshot)
  }
})
