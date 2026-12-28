import { createHash } from 'node:crypto'
import { isProxy } from 'node:util/types'

// Only the trusted composition holds bind. Neither the Router service nor
// the model-facing RPC publishes it. A second mount cannot reuse its scope.
function fixedData(value, keys) {
  return value !== null && typeof value === 'object' && !isProxy(value)
    && Object.getPrototypeOf(value) === Object.prototype && Object.isFrozen(value)
    && Reflect.ownKeys(value).length === keys.length
    && keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'))
}

function text(value) {
  return typeof value === 'string' && value.length > 0
}

function interAgent(origin) {
  return origin?.kind === 'inter_agent' && text(origin.sourceAgentId) && text(origin.correlation)
}

export function createDeliveryWitness() {
  const grants = new WeakMap()
  return Object.freeze({
    bind(req, control) {
      if (!fixedData(req, ['requestId', 'agentId', 'sessionMode', 'message'])
        || !fixedData(control, ['messageOrigin'])
        || !fixedData(control.messageOrigin, ['kind', 'sourceAgentId', 'correlation'])
        || !interAgent(control.messageOrigin) || req.sessionMode !== 'main'
        || ![req.requestId, req.agentId, req.message].every(text) || grants.has(req)) {
        throw new TypeError('invalid delivery witness input')
      }
      grants.set(req, control)
    },
    take(req, control) {
      const registered = grants.get(req)
      grants.delete(req)
      return registered !== undefined && registered === control
    },
  })
}

export function deliveryOriginDigest({ requestId, agentId, sessionId, handle, messageOrigin, message }) {
  if (!interAgent(messageOrigin) || ![requestId, agentId, sessionId, handle, message].every(text)) return undefined
  const frame = [
    'agent-router/delivery-witness/v1', requestId, agentId, sessionId, handle, 'inter_agent',
    messageOrigin.sourceAgentId, messageOrigin.correlation, message,
  ]
  return createHash('sha256').update(JSON.stringify(frame), 'utf8').digest('hex')
}

// Private, ephemeral per-store options index. No evidence can be created by
// a public caller passing fields in opts, a copied packet, or a direct turn.
// The store association is single-install. Only the closure has write access.
const pending = new WeakMap()
export function mountDeliveryWitness(store, take) {
  if (typeof take !== 'function') {
    // An ordinary mount cannot be upgraded by registering a later issuer.
    if (store && typeof store === 'object' && !pending.has(store)) pending.set(store, null)
    return undefined
  }
  if (pending.has(store)) throw new TypeError('delivery witness already mounted')
  const admitted = new WeakMap()
  pending.set(store, admitted)
  return (req, control, origin) => {
    if (!take(req, control)) return undefined
    const expected = control.messageOrigin
    if (!interAgent(origin) || origin.sourceAgentId !== expected.sourceAgentId
      || origin.correlation !== expected.correlation) throw new TypeError('delivery origin changed')
    return opts => {
      Object.freeze(opts.callerCorrelation)
      Object.freeze(opts)
      admitted.set(opts, req)
    }
  }
}

// Executed synchronously at reservation, before byte accounting or write.
// The same frozen options provide the actual prompt source to prompt-write.
// The witness alone is never a native receipt.
export function captureDeliveryOrigin(store, record, delivery) {
  if (!delivery) return
  const { opts, text: message } = delivery
  const admitted = pending.get(store)
  const req = admitted?.get(opts)
  if (!req) return
  admitted.delete(opts)
  const { agentId, sessionId, handle, callerCorrelation } = record
  if (req.agentId !== agentId || req.sessionMode !== sessionId
    || req.message !== message || req.requestId !== callerCorrelation?.requestId) return
  record.deliveryOriginDigest = deliveryOriginDigest({
    requestId: req.requestId, agentId, sessionId, handle, messageOrigin: opts.messageOrigin, message,
  })
}
