import test from 'node:test'
import assert from 'node:assert/strict'
import v from '../../../../docs/contracts/workflow-trace-v1/vectors.json' with { type: 'json' }
import { canonical, encode, parse, hash, hashBytes, base64, ordinal } from '../../../broker/src/capabilities/workflow/trace-wire/wire.js'
import { createSigner, createTrust, verifyWithKey } from '../../../broker/src/capabilities/workflow/trace-wire/trust.js'

test('encoding vectors cross the Python and Node boundary, but cannot provision a runtime role', () => {
  assert.equal(hash(v.vector), v.barrierVectorDigest)
  assert.equal(hash(v.members), v.membersDigest)
  assert.equal(hashBytes(base64(v.raw)), v.sha256)
  for (const signed of [v.handoff, v.request, v.response, ...v.cases.map(c => c.candidate)]) {
    const id = signed.signerKeyId
    const pin = { id, key: v.publicKeys[id] }
    assert.deepEqual(verifyWithKey(signed, signed.kind, pin), signed.body)
    assert.throws(() => verifyWithKey(signed, 'RECEIPT', pin))
    assert.throws(() => verifyWithKey({ ...signed, body: { ...signed.body, mode: 'INVALID' } }, signed.kind, pin))
    assert.throws(() => createTrust(profile({ core: { HANDOFF: pin } })))
  }
})

function profile(keys) {
  return { keys, tenantId: 'tenant', environmentId: 'e', generation: '1', clock: () => 1,
    notBefore: 0, expiresAt: 10, active: () => true }
}

test('strict canonical control values, distinct from arbitrary application bytes', () => {
  const sample = { z: [0, true, null], a: '汉🤝' }
  assert.deepEqual(parse(encode(sample)), sample)
  for (const invalid of ['{} ', '{"a":1,"a":1}', '"\\ud800"', '0.5', '-0', '9007199254740992',
    '{"b":true,"a":false}', '\uFEFF{}', '""', Buffer.from([0xff]), '{"a":1e0}']) {
    assert.throws(() => parse(invalid))
  }
  for (const invalid of [undefined, 0n, -0, NaN, Infinity, new Date(), [undefined], { a: '' }]) {
    assert.throws(() => canonical(invalid))
  }
  assert.throws(() => base64('AB'))
  assert.throws(() => base64('AA=='))
  assert.throws(() => ordinal('01'))
  assert.ok(ordinal('10') > ordinal('2'))
})

test('trust enforces source, role, unique key custody, revocation and lifetime', () => {
  const signer = createSigner('REQUEST')
  const pin = signer.publicKey
  const message = signer.sign({ wireProfile: 'WTI/1', requestId: 'private' })
  let live = true
  const trust = createTrust({ ...profile({ core: { REQUEST: pin } }), active: () => live })
  assert.deepEqual(trust.verify('core', 'REQUEST', message), message.body)
  assert.throws(() => trust.verify('svc', 'REQUEST', message))
  assert.throws(() => trust.verify('core', 'HANDOFF', message))
  assert.throws(() => createTrust(profile({ core: { REQUEST: pin, RESPONSE: { ...pin, id: 'second' } } })))
  assert.throws(() => createTrust({ ...profile({ core: { REQUEST: pin } }), clock: () => 10 }))
  live = false
  assert.throws(() => trust.verify('core', 'REQUEST', message))
})
