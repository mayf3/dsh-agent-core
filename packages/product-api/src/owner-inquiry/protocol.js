import { createHash, randomUUID } from 'node:crypto'

export const VERSION = 'owner-inquiry-v1'
export const sha256 = value => createHash('sha256').update(value).digest('hex')
export const digest = value => sha256(JSON.stringify(value))
export const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const requestId = value => typeof value === 'string' && /^owner-query-[a-f0-9]{32}$/.test(value)
export const agentId = value => typeof value === 'string' && /^agt_[a-zA-Z0-9_-]{1,124}$/.test(value)
export function exact(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
}

class InquiryError extends Error {
  constructor(status, kind) {
    super(kind)
    this.status = status
  }
}
export function deny(status = 503, kind = 'UNAVAILABLE') {
  throw new InquiryError(status, kind)
}

export function failure(error, ownId, uncertain = false) {
  const known = error instanceof InquiryError
  const unknown = Boolean(ownId && uncertain)
  const kind = unknown ? 'OUTCOME_UNKNOWN' : known ? error.message : 'UNAVAILABLE'
  return {
    status: unknown || !known ? 503 : error.status,
    body: {
      status: unknown ? 'UNKNOWN' : 'ERROR', contract_version: VERSION,
      ...(ownId ? { request_id: ownId } : {}),
      ...(unknown ? { retry_preconditions: ['query_original_request_only'] } : {}),
      retryable: false, diagnostic_id: randomUUID(), error: { class: kind },
    },
  }
}

export function validText(value) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

// After JSON.parse, any repeated member (even escape-equivalent) has vanished.
// Count wire names by consuming whole string tokens including string values,
// then compare with the actual membership count of the bounded object tree.
export function strictObject(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) deny(400, 'INVALID_ARGUMENTS')
  let members = 0
  function visit(item, depth) {
    if (depth > 10 || (typeof item === 'string' && !validText(item))) deny(400, 'INVALID_ARGUMENTS')
    if (!item || typeof item !== 'object') return
    const keys = Object.keys(item)
    if (!Array.isArray(item)) members += keys.length
    for (const key of keys) {
      if (!validText(key)) deny(400, 'INVALID_ARGUMENTS')
      visit(item[key], depth + 1)
    }
  }
  visit(value, 0)
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/gu)) {
    if (token.endsWith(':')) members--
  }
  if (members !== 0) deny(400, 'INVALID_ARGUMENTS')
  return value
}

export function validateArgs(operation, body) {
  if (!requestId(body?.request_id)) deny(400, 'INVALID_ARGUMENTS')
  if (operation === 'resolve' && exact(body, ['target', 'request_id', 'task_scope_sha256', 'message_sha256'])
      && exact(body.target, ['agent_id']) && agentId(body.target.agent_id)
      && hex(body.task_scope_sha256) && hex(body.message_sha256)) return
  if (operation === 'send' && exact(body, ['target_handle', 'request_id', 'message'])
      && hex(body.target_handle) && validText(body.message)
      && body.message.length > 0 && Buffer.byteLength(body.message) <= 65536) return
  if (operation === 'result' && (exact(body, ['request_id'])
      || (exact(body, ['request_id', 'reply_cursor']) && hex(body.reply_cursor)))) return
  deny(400, 'INVALID_ARGUMENTS')
}

export function success(config, additions) {
  const { agent_id, request_id, task_scope_sha256, message_sha256, expires_at, policyDigest } = config
  return {
    status: 200,
    body: {
      status: 'OK', contract_version: VERSION, mode: 'materials_only', tool_policy_sha256: policyDigest,
      agent_id, request_id, task_scope_sha256, message_sha256, expires_at, ...additions,
    },
  }
}
