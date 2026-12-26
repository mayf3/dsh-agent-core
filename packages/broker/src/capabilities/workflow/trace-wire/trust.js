import { createPublicKey, generateKeyPairSync, sign, verify, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  WIRE_DIGEST, VECTORS_DIGEST, PROFILE, SOURCES, check, array, base64, fields, encode,
  digest, hashBytes, rootKey, eventKey, uuid, ordinal, node, string, same, withinWindow, clone,
} from './wire.js'

const roles = Object.freeze({
  core: ['HANDOFF', 'REQUEST', 'RESPONSE', 'CANDIDATE', 'SEAL'],
  svc: ['HANDOFF', 'RESPONSE', 'CANDIDATE', 'SEAL'],
  harness: ['HANDOFF', 'RESPONSE', 'CANDIDATE', 'SEAL'],
  receiver: ['RECEIPT'],
  controller: ['FENCE'],
})

/** Hash installed files, never an appendix supplied in an exchange. */
export function verifyProfile(read = file => readFileSync(new URL('../../../../../../docs/contracts/workflow-trace-v1/' + file, import.meta.url))) {
  const wire = read('WIRE.md')
  const vectors = read('vectors.json')
  check(hashBytes(wire) === WIRE_DIGEST && hashBytes(vectors) === VECTORS_DIGEST, 'UNFENCED_ROUTE')
  return new Set(Object.values(JSON.parse(vectors).publicKeys))
}

/** Only the owning process receives the signing closure. */
export function createSigner(kind, { id = randomUUID(), privateKey = generateKeyPairSync('ed25519').privateKey } = {}) {
  check(Object.values(roles).some(kinds => kinds.includes(kind)))
  check(privateKey.type === 'private' && privateKey.asymmetricKeyType === 'ed25519')
  const key = createPublicKey(privateKey).export({ format: 'jwk' }).x
  return Object.freeze({
    kind, publicKey: Object.freeze({ id: string(id), key }),
    sign(body) {
      const value = { kind, signerKeyId: id, body: clone(body) }
      return { ...value, signature: sign(null, encode(value), privateKey).toString('base64url') }
    },
  })
}

/** Verify an already provisioned public key. Identity/role selection belongs to the registry. */
export function verifyWithKey(envelope, kind, { id, key }) {
  fields(envelope, 'kind signerKeyId body signature')
  check(envelope.kind === kind && envelope.signerKeyId === id)
  const { signature, ...value } = envelope
  base64(key, 32)
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key } })
  check(verify(null, encode(value), publicKey, base64(signature, 64)), 'DIGEST_MISMATCH')
  return value.body
}

/** One registry per installed tenant, environment and deployment generation.
 * active() rechecks deployment identity and authorization against the local owner.
 */
export function createTrust({ keys, generation, tenantId, environmentId, notBefore, expiresAt, active, clock = Date.now }) {
  const examples = verifyProfile()
  const seenIds = new Set()
  const seenKeys = new Set()
  const bindings = new Map()
  string(generation)
  string(tenantId)
  string(environmentId)
  check(Number.isSafeInteger(notBefore) && Number.isSafeInteger(expiresAt) && expiresAt > notBefore)
  check(typeof active === 'function')
  for (const [owner, byKind] of Object.entries(keys)) {
    check(Object.hasOwn(roles, owner))
    for (const [kind, pin] of Object.entries(byKind)) {
      fields(pin, 'id key')
      check(roles[owner].includes(kind) && !examples.has(pin.key))
      check(!seenIds.has(string(pin.id)) && !seenKeys.has(string(pin.key)))
      base64(pin.key, 32)
      seenIds.add(pin.id)
      seenKeys.add(pin.key)
      bindings.set(owner + '/' + kind, clone(pin))
    }
  }
  function assertCurrent() {
    const time = clock()
    check(time >= notBefore && time < expiresAt && active({ generation, tenantId, environmentId }) === true, 'UNFENCED_ROUTE')
  }
  assertCurrent()
  return Object.freeze({
    tenantId, environmentId, assertCurrent,
    verify(owner, kind, value) {
      assertCurrent()
      const key = bindings.get(owner + '/' + kind)
      check(key, 'UNFENCED_ROUTE')
      const body = verifyWithKey(value, kind, key)
      if (Object.hasOwn(body, 'wireProfile')) check(body.wireProfile === PROFILE)
      return body
    },
  })
}

export function validateHandoff(body, root, { now, sender, recipient, routeId, actorPrincipalId, inputDigest } = {}) {
  fields(body, 'wireProfile schemaVersion tenantId environmentId rootSet parentEventIds senderKey launchId operationId invocationId attemptOrdinal producerEpoch retryOf sender recipient routeId actorPrincipalId inputDigest issuedAt expiresAt')
  check(body.wireProfile === PROFILE && body.schemaVersion === '1')
  check(body.tenantId === root[0] && body.environmentId === root[1])
  check(SOURCES.includes(body.sender) && SOURCES.includes(body.recipient) && body.sender !== body.recipient)
  check(eventKey(body.senderKey)[0] === body.sender && body.producerEpoch === body.senderKey[2])
  check(uuid(body.launchId) !== uuid(body.invocationId))
  string(body.operationId)
  string(body.actorPrincipalId)
  string(body.routeId)
  digest(body.inputDigest)
  if (ordinal(body.attemptOrdinal, 1) === 1n) check(body.retryOf === null)
  else check(uuid(body.retryOf) !== body.invocationId)
  const roots = array(body.rootSet).map(rootKey)
  const parents = array(body.parentEventIds).map(node)
  if (!roots.length) {
    check(!parents.length && body.sender === 'core' && body.recipient === 'svc'
      && body.routeId === 'POST /internal/v1/workflow-instances')
  } else {
    check(same(roots, [root]) && parents.every(([r]) => same(r, root)))
  }
  for (const [k, v] of Object.entries({ sender, recipient, routeId, actorPrincipalId, inputDigest })) {
    if (v !== undefined) check(body[k] === v)
  }
  check(ordinal(body.expiresAt, 1) > ordinal(body.issuedAt, 1))
  // Historical transfer validation uses proof of the admission time at the receiver.
  if (now !== undefined) withinWindow(body, now)
  return body
}
