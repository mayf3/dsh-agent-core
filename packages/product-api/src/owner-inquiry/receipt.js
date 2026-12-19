import { redactInspectionText } from '../../../production-runtime/src/agent-session/projection-redaction.js'
import { deny, sha256, validText } from './protocol.js'

function coordinate(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value)
}

// The trusted executor verifies the exact isolated journal, sole user message,
// matching native turn start/end, effective input, policy ACK and restoration.
// Project only those proven coordinates and its visible final reply.
export function nativeResult(config, state, source) {
  if (!source || source.completed !== true || source.restored !== true
      || source.agentId !== config.agent_id || source.requestId !== config.request_id
      || source.policyDigest !== config.policyDigest
      || !coordinate(source.sessionId) || ['main', '.', '..'].includes(source.sessionId)
      || !coordinate(source.sessionGeneration) || !coordinate(source.messageId)
      || !Number.isSafeInteger(source.turnId) || source.turnId < 0
      || (source.replyMessageId !== null && (!coordinate(source.replyMessageId)
        || source.replyMessageId === source.messageId))
      || !validText(source.replyBody) || !source.replyBody.trim()
      || Buffer.byteLength(source.replyBody) > 65536) deny()

  const text = redactInspectionText(source.replyBody.replace(/\bBasic\s+[A-Za-z0-9+/=_-]+/giu, 'Basic [REDACTED]'))
  const bytes = Buffer.byteLength(text)
  if (bytes > 65536 || !text.trim()) deny()
  const hash = sha256(text)
  const session = state.tag('session', source.sessionId, source.sessionGeneration)
  const projection = state.tag('projection', session, source.messageId, source.turnId, hash)
  return {
    request_status: 'accepted', execution_status: 'completed', reply_status: 'available',
    session_handle: session, session_generation: source.sessionGeneration,
    message_id: source.messageId, native_turn_id: source.turnId,
    reply_message_id: source.replyMessageId ?? 'reply_oi1_' + projection,
    reply_message_id_namespace: source.replyMessageId === null ? 'request_owned_native_turn_v1' : 'native_dsh',
    reply_to: source.messageId, relation_source: 'native_turn', execution_diagnostic: null,
    reply_body_sha256: hash, reply_body_bytes: bytes, reply_body: text,
    provenance: 'OWNER_REPORT', business_goal_status: 'unknown', redacted: text !== source.replyBody,
  }
}

export function page(result, tag, cursor) {
  const bytes = Buffer.from(result.reply_body)
  if (result.reply_body_sha256 !== sha256(bytes) || bytes.length !== result.reply_body_bytes) deny()
  const next = offset => tag('page', result.session_handle, result.reply_body_sha256, offset)
  let offset = 0
  while (offset < bytes.length) {
    let end = Math.min(bytes.length, offset + 6144)
    while (end < bytes.length && (bytes[end] & 0xC0) === 0x80) end--
    if ((offset === 0 && cursor === undefined) || (offset > 0 && cursor === next(offset))) {
      return {
        ...result, reply_body: bytes.toString('utf8', offset, end),
        reply_body_offset: offset, reply_body_complete: end === bytes.length,
        next_reply_cursor: end === bytes.length ? null : next(end),
      }
    }
    offset = end
  }
  deny(400, 'INVALID_ARGUMENTS')
}
