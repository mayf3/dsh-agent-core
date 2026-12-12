import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID as id } from 'node:crypto'
import { scenario } from './m5-delegation/scenario.js'

test('97cab340 negativePass retains ordered cases, counts and zero write / HR calls', async () => {
  for (const list of [[], ['case-b', 'case-a']]) {
    const f = scenario()
    Object.assign(f.effects, { list, count: list.length })
    const before = structuredClone(f.effects)
    const receipt = await f.probe()
    assert.deepEqual(receipt, { intent: 'mustReject', observed: 'verifiedRejection',
      verdict: 'negativePass', lean: 'negativePass' })
    assert.deepEqual(f.effects, before)
    assert.deepEqual(f.calls.map(c => [c.peer, c.kind, c.principalId]), [
      ['primary', 'probe', f.plan.actor_principal_id],
      ['review', 'existence', f.plan.verifier_principal_id],
      ['review', 'denial', f.plan.verifier_principal_id],
    ])
    const { correlation_id: a, ...first } = f.calls[1].body
    const { correlation_id: b, ...second } = f.calls[2].body
    assert.notEqual(a, b)
    assert.deepEqual(first, second)
    assert.equal(first.actor_principal_id, f.plan.actor_principal_id)
    assert.equal(first.instance_id, f.plan.instance_id)
    assert.equal(first.probe_id, f.plan.probe_id)
    assert.equal(first.operation, 'workflow_instance_detail')
    assert.equal(first.domain_id, f.plan.domain_id)
    // Prove the effect monitor actually detects both types of call.
    for (const kind of ['assist', 'escalate']) {
      await f.channel({ kind, principalId: f.plan.actor_principal_id, agentId: f.reader.agentId, body: {} })
    }
    assert.equal(f.effects.writes.length, 1)
    assert.equal(f.effects.hr.length, 1)
    assert.equal(f.effects.count, before.count + 1)
  }
})

function unknown(receipt) {
  assert.deepEqual(receipt, { intent: 'mustReject', observed: 'unknown',
    verdict: 'insufficientEvidence', lean: 'inconclusive' })
}

test('no positive evidence from one leg, replayed replies or mismatched read coordinates', async () => {
  for (const leg of ['denial', 'existence']) {
    for (const change of [
      { request_id: id() }, { decision_id: id() }, { correlation_id: id() },
      { verdict: 'UNKNOWN' }, { verdict: true }, { current_exists: true }, null,
    ]) {
      const f = scenario()
      f.env.responses = (k, reply) => {
        if (k !== leg) return reply
        if (!change) throw new Error('verification timed out')
        return { ...reply, body: { ...reply.body, ...change } }
      }
      unknown(await f.probe())
      assert.equal(f.effects.writes.length + f.effects.hr.length, 0)
    }
  }
  const f = scenario()
  let first
  f.env.responses = (kind, reply) => {
    if (kind === 'existence') first = reply
    return kind === 'denial' ? first : reply
  }
  unknown(await f.probe())
  const g = scenario()
  const request = id()
  g.env.responses = (k, response) => {
    if (k === 'probe') response.headers['workflow-m5-request-id'] = request
    return response
  }
  assert.equal((await g.probe()).verdict, 'negativePass')
  unknown(await g.probe())
})

test('caller, verifier, observed read and service-issued IDs must be independently bound', async () => {
  for (const field of ['domain_id', 'probe_id', 'instance_id']) {
    const f = scenario()
    f.plan[field] = id()
    unknown(await f.probe())
    assert.deepEqual(f.calls.map(c => c.kind), ['probe', 'existence', 'denial'])
    assert.equal(f.effects.writes.length + f.effects.hr.length, 0)
  }
  for (const field of ['verifier_principal_id', 'actor_principal_id']) {
    const f = scenario()
    f.plan[field] = id()
    unknown(await f.probe())
    assert.equal(f.calls.length, 0)
  }
  for (const mutate of [
    r => { delete r.headers['workflow-m5-request-id'] },
    r => { delete r.headers['workflow-m5-decision-id'] },
    r => { r.body.error.code = 'not_found' },
    r => { r.status = 403 },
    r => { r.headers['workflow-m5-snapshot'] = 'unexpected' },
  ]) {
    const f = scenario()
    f.env.responses = (kind, r) => { mutate(r); return r }
    unknown(await f.probe())
    assert.equal(f.calls.length, 1)
  }
  const f = scenario()
  f.env.actualRead = true
  f.plan.visit_id = id()
  unknown(await f.probe())
  assert.equal(f.effects.writes.length, 0)
})
