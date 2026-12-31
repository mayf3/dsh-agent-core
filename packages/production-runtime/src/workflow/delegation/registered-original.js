// CTR-ROR-002..004. The installation owns the object and provider. This module
// accepts neither a path nor a destination and never stores the returned text.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'

export const originalTool = 'workflow_registered_original'
const limit = 4 * 1024 * 1024
const pageSize = 32 * 1024
const plain = v => v && Object.getPrototypeOf(v) === Object.prototype &&
  Reflect.ownKeys(v).every(k => typeof k === 'string' && Object.hasOwn(Object.getOwnPropertyDescriptor(v, k), 'value'))
const deny = () => ({ ok: false, error: { code: 'access_denied' } })
const optedIn = pin => pin.policy.allowedCalls.some(s => s.toolName === originalTool &&
  same(s.argumentEquals, { operation: 'read' }))

export function originalMethods(pin) {
  return optedIn(pin) ? ['authorizeOriginal', 'readOriginal'] : []
}

export function matchesOriginal(pin, args) {
  return optedIn(pin) && plain(args) && Object.hasOwn(args, 'originalId')
    && args.originalId === pin.targetRef && typeof args.originalId === 'string'
    && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(args.originalId)
    && Reflect.ownKeys(args).every(k => k === 'originalId' || k === 'offset')
    && (!Object.hasOwn(args, 'offset') || (Number.isSafeInteger(args.offset)
      && args.offset >= 0 && args.offset < limit))
}

function verifiedPage(value, pin, offset) {
  if (!plain(value) || !same(Reflect.ownKeys(value).sort(), ['originalId', 'sha256', 'text', 'version'])) return
  const { originalId, version, sha256, text } = value
  if (originalId !== pin.targetRef || version !== pin.targetVersion || sha256 !== pin.targetDigest
    || typeof text !== 'string' || text.length === 0 || text.length > limit || !text.isWellFormed()) return
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length > limit || offset >= bytes.length || (bytes[offset] & 0xc0) === 0x80
    || createHash('sha256').update(bytes).digest('hex') !== sha256) return
  let end = Math.min(offset + pageSize, bytes.length)
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
  return Object.freeze({ originalId, version, sha256, text: bytes.toString('utf8', offset, end),
    offset, nextOffset: end === bytes.length ? null : end, totalBytes: bytes.length })
}

export async function originalRelay(pin, coordinate, authority, args, authorized, invoke, observe) {
  let source, started = false, closed = false, page
  const live = () => !closed && source?.() === true && authorized() &&
    authority.authorizeOriginal(pin, coordinate) === true && source() === true
  function permit(key, current) {
    if (key !== undefined || typeof current !== 'function' || (source && source !== current)) return false
    source = current
    return live()
  }
  permit.readOriginal = async (agentId, request, current) => {
    if (started || !source || source !== current || agentId !== coordinate.agentId
      || !same(request, args) || !live()) return
    started = true
    const target = Object.freeze({ originalId: pin.targetRef, version: pin.targetVersion, sha256: pin.targetDigest })
    const original = await authority.readOriginal(target, coordinate)
    if (!live()) return
    page = verifiedPage(original, pin, args.offset ?? 0)
    if (page && live()) return page
    page = undefined
  }
  let reply = deny()
  try {
    const result = await invoke(Object.freeze(permit))
    // Never trust bytes reconstructed by the caller or a late gateway reply.
    if (page && result?.ok === true && result.result === page && live()) {
      reply = Object.freeze({ ok: true, result: page })
    }
  } catch { /* Report an unknown read without forwarding provider errors. */ }
  try {
    // Recording evidence can itself end a turn or withdraw object authority.
    // Keep both checks in the same synchronous release step, after the receipt.
    if (observe(reply) !== true || !reply.ok || !live()) return deny()
    return reply
  } catch {
    return deny()
  } finally {
    closed = true
  }
}
