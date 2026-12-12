import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID as id } from 'node:crypto'
import { scenario, turnFor, at, encoded } from './m5-delegation/scenario.js'
import { createTransportMorphism, validateTransportMorphism } from '../../../transport-morphism/src/index.js'

function hidden(result) {
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'authOrObsBoundary')
  assert.deepEqual(Object.keys(result), ['ok', 'error'])
  assert.ok(['denied', 'unavailable'].includes(result.error.detail))
}

test('1630c051 delegated direct reads stop before GET, owner issues exactly eight fields', async () => {
  const f = scenario()
  const { access, task, targetTurn, snapshot, calls } = f
  for (const action of ['workflow_instance_detail', 'fresh-read']) {
    hidden(await access.guard({ turn: targetTurn, action, instanceId: task.instance_id }))
  }
  assert.deepEqual(calls.map(c => [c.kind, c.principalId, c.body.action]), [
    ['decisions', task.recipient_principal_id, 'workflow_instance_detail'],
    ['decisions', task.recipient_principal_id, 'fresh-read'],
  ])
  const { handle } = await f.issue()
  assert.ok(Object.isFrozen(handle))
  assert.deepEqual(Reflect.ownKeys(handle), [])
  const { ok, payload } = await f.consume(handle)
  assert.equal(ok, true)
  assert.ok(Object.isFrozen(payload))
  const { content_digest, ...data } = payload
  assert.deepEqual(data, Object.fromEntries(['instance_id', 'root_instance_id', 'visit_id', 'state',
    'definition_version', 'step_id', 'sanitized_summary'].map(k => [k, snapshot[k]])))
  const { binding } = calls[3].body
  assert.equal(binding.max_hop, 0)
  const sort = record => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a < b ? -1 : 1))
  const expected = JSON.stringify({ binding: sort(binding), payload: sort(data), schema: 'M5A.ReadProjection.v1' })
  assert.equal(content_digest, createHash('sha256').update(expected).digest('hex'))
  assert.equal(content_digest, calls[3].body.content_digest)
  assert.equal(JSON.stringify(payload).includes('never disclose'), false)
  assert.deepEqual(calls.slice(2).map(c => [c.kind, c.principalId]), [
    ['snapshot', task.issuer_principal_id], ['decisions', task.recipient_principal_id],
  ])
  assert.deepEqual(f.effects, { list: [], count: 0, writes: [], hr: [] })
})

test('instance permission is independent of participation, list scope and issuer eligibility', async () => {
  const f = scenario()
  const params = { turn: f.targetTurn, instanceId: f.task.instance_id, action: 'fresh-read' }
  f.env.direct = true
  assert.equal(await f.access.guard(params), null)
  f.env.direct = false
  hidden(await f.access.guard(params))
  f.env.responses = () => { throw new Error('authority unavailable') }
  assert.equal((await f.access.guard(params)).error.detail, 'unavailable')
  f.env.assignment = undefined
  hidden(await f.access.guard(params))
  f.env.assignment = f.task
  hidden(await f.access.issue({ turn: f.reader, targetTurn: f.targetTurn }))
  assert.equal(f.calls.length, 3)
})

test('no receipt from a payload, copy, wrong session, wrong task, changed user, write or re-delegation', async () => {
  const f = scenario()
  const { handle } = await f.issue()
  const { payload } = await f.consume(handle)
  const calls = f.calls.length
  hidden(await f.access.issue({ turn: f.owner, targetTurn: f.targetTurn, handle }))
  for (const fake of [payload, { ...handle }, { payload }, null]) hidden(await f.consume(fake))
  for (const action of ['write', 'advance', 'escalate', 'assist', 'delegate']) {
    hidden(await f.access.consume({ turn: f.targetTurn, handle, action }))
  }
  hidden(await f.access.issue({ turn: f.targetTurn, targetTurn: f.reader }))
  for (const turn of [f.reader, turnFor(f.targetTurn.agentId), turnFor(f.targetTurn.agentId, f.targetTurn.sessionId),
    Object.freeze({ ...f.targetTurn, isCurrent: () => false })]) {
    hidden(await f.access.consume({ handle, turn }))
  }
  for (const key of Object.keys(f.task)) {
    f.env.assignment = { ...f.task, [key]: id() }
    hidden(await f.consume(handle))
  }
  f.env.assignment = f.task
  f.principals.set(f.targetTurn.agentId, id())
  hidden(await f.consume(handle))
  assert.equal(f.calls.length, calls)
  assert.equal(f.effects.writes.length, 0)
})

test('disclosure requires same successful native snapshot, not extra fields, a list or a malformed lifetime', async () => {
  for (const fields of [
    { issued_at: at(4) }, { expires_at: at(3) }, { expires_at: at(62.001) },
    { expires_at: at(2) }, { issued_at: '2026-02-31T04:01:01.000000Z' },
    { authority_epoch: '3' }, { workflow_state_version: 4 }, { state: {} },
    { issuer_principal_id: id() }, { definition_version: id() }, { step_id: id() },
    { visit_id: id() }, { summary_policy_id: id() }, { sanitized_summary: null },
    { private: 'no' }, { token: 'no' }, { content_digest: 'forged' },
  ]) {
    const f = scenario()
    Object.assign(f.snapshot, fields)
    hidden(await f.issue())
  }
  for (const mutate of [
    r => { r.body.detail.current_visit.assignee_principal_id = id() },
    r => { r.body.visibility = 'participant' },
    r => { r.body = [] },
    r => { r.headers['workflow-m5-request-id'] = id() },
    r => { r.headers['workflow-m5-snapshot'] += '=' },
    r => { r.headers['workflow-m5-snapshot'] = encoded({}) },
  ]) {
    const f = scenario()
    f.env.responses = (kind, r) => { mutate(r); return r }
    hidden(await f.issue())
  }
})

test('every disclosure checks issuer epoch, state, grant, request binding, expiry and revocation anew', async () => {
  for (const change of [
    { authority_epoch: 4 }, { workflow_state_version: 4 }, { binding_valid: false },
    { disclosure_granted: false }, { disclosure_granted: 'true' }, { decision_id: '' },
    { correlation_id: id() }, { request_id: id() }, { unexpected: true },
  ]) {
    const f = scenario()
    const { handle } = await f.issue()
    assert.equal((await f.consume(handle)).ok, true)
    f.env.responses = (_, res) => ({ ...res, body: { ...res.body, ...change } })
    hidden(await f.consume(handle))
    assert.equal(f.calls.length, 3)
    assert.notEqual(f.calls[1].body.correlation_id, f.calls[2].body.correlation_id)
    f.env.responses = () => { throw new Error('timeout') }
    assert.equal((await f.consume(handle)).error.detail, 'unavailable')
  }
})

test('half-open UTC window and local task are checked on both sides of the request', async () => {
  const f = scenario()
  f.env.now = 2000
  const { handle } = await f.issue()
  assert.equal((await f.consume(handle)).ok, true)
  f.env.now = 8999
  assert.equal((await f.consume(handle)).ok, true)
  f.env.responses = (_, reply) => { f.env.now = 9000; return reply }
  hidden(await f.consume(handle))
  hidden(await f.consume(handle))
  assert.equal(f.calls.length, 4)
  const g = scenario()
  const ticket = await g.issue()
  g.env.responses = (_, r) => { g.env.assignment = null; return r }
  hidden(await g.consume(ticket.handle))
})

test('lost task registry before or during the check is unavailable, a known rebind is denied', async () => {
  for (const lost of [undefined, {}, null]) {
    for (const when of ['before', 'during']) {
      const f = scenario()
      const { handle } = await f.issue()
      if (when === 'before') f.env.assignment = lost
      else f.env.responses = (_, r) => { f.env.assignment = lost; return r }
      const result = await f.consume(handle)
      hidden(result)
      assert.equal(result.error.detail, lost === null ? 'denied' : 'unavailable')
      assert.equal(f.calls.length, when === 'before' ? 1 : 2)
    }
  }
})

test('same valid transport receipt cannot replace a current disclosure grant', async () => {
  const f = scenario()
  const { handle } = await f.issue()
  const { payload } = await f.consume(handle)
  const bytes = Buffer.from(JSON.stringify(payload))
  const source = { workspaceId: 'source', rootId: payload.root_instance_id, version: payload.definition_version }
  const consumer = { ...source, workspaceId: 'downstream' }
  const morphism = createTransportMorphism({ source, bytes, expiresAt: f.snapshot.expires_at })
  const transport = () => validateTransportMorphism({
    morphism, bytes, consumer, legalDownstreamWorkspaces: [consumer.workspaceId], now: new Date(f.env.now),
  })
  const positive = transport()
  assert.equal(positive.CoreSafetyValid, true)
  assert.equal(positive.readback, 'MATCH')
  f.env.grant = false
  assert.deepEqual(transport(), positive)
  const refused = await f.consume(handle)
  hidden(refused)
  assert.equal(refused.error.detail, 'denied')
  assert.equal(f.calls[1].body.content_digest, f.calls[2].body.content_digest)
})
