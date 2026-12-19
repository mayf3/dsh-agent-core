import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { CANONICAL_DEFAULT_MODEL_ROUTE } from '../../../../../agent-provisioning/src/shared-codex.js'

export const route = CANONICAL_DEFAULT_MODEL_ROUTE
export const framing = 'Read only the supplied packet. Use no tools or outside context. Report only what the supplied evidence supports.'

export function requireFact(condition) {
  if (!condition) throw new Error('Owner inquiry evidence rejected')
}

export function validText(text) {
  return typeof text === 'string' && text.length > 0 && text.isWellFormed()
    && !text.includes('\0') && Buffer.byteLength(text) <= 65_536
}

export function validateStart(input, agentId) {
  const { sessionId, nativeToolPolicy } = input
  requireFact(typeof agentId === 'string' && /^agt_[A-Za-z0-9_-]+$/.test(agentId))
  requireFact(typeof sessionId === 'string' && /^owner-inquiry-[0-9a-f]{32}$/.test(sessionId))
  requireFact(isDeepStrictEqual(input, { sessionId, nativeToolPolicy, ...route }))
  requireFact(nativeToolPolicy?.agentId === agentId && nativeToolPolicy?.mode === 'native-allowlist'
    && isDeepStrictEqual(nativeToolPolicy.allowedCalls, []))
}

// Match the existing dsh_trajectory_header_sha256_v1 namespace. No process id,
// timestamp alone, display name or inferred ordering can identify the answer.
function generation(header) {
  const canonical = Object.fromEntries(Object.keys(header).sort().map(key => [key, header[key]]))
  return 'trajectory_header_v1:' + createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

function same(actual, expected) {
  requireFact(isDeepStrictEqual(actual, expected))
}

export function verifyRequest(session, sessionId, user, options) {
  const { events, header } = session
  requireFact(session.id === sessionId && header.id === sessionId && Number.isSafeInteger(header.createdAt))
  requireFact(events.length === 7 && events.every((event, i) => event.seq === i))
  same(events.map(event => event.type), [
    'agent/inbox/spliced', 'turn/start', 'agent/inbox/spliced', 'step/start',
    'user/message', 'request/header', 'request/context',
  ])
  same(events[0].data, { target: 'next-turn', start: 0, inserted: [user] })
  same(events[1].data, { turn: 1 })
  same(events[2].data, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  same(events[3].data, { turn: 1, step: 1 })
  same(events[4].data, user)
  const { signal, messages, system, sessionId: id, ...config } = options
  requireFact(id === sessionId && system === framing && !signal.aborted)
  same(messages, [user])
  const { reasoningEffort, ...selection } = config
  same(selection, route)
  requireFact(reasoningEffort === undefined || ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(reasoningEffort))
  const logged = events[5].data
  requireFact(logged.reason === 'initial' && logged.header.tools === undefined && logged.header.system === system)
  same(logged.header.config, config)
  const context = events[6].data
  requireFact(context.provider === route.provider && context.model === route.model)
}

export function verifiedReply(session, user, counts) {
  const { events } = session
  const turnId = events[1].data.turn
  requireFact(counts.inferences === 1 && counts.toolCalls === 0)
  requireFact(events.length > 10 && events.every((event, i) => event.seq === i))
  const chunks = events.slice(7, -3)
  requireFact(chunks.every(({ type, data }) => type === 'assistant/chunk'
    && data.turn === turnId && data.step === 1 && data.chunk.type !== 'tool-call-delta'
    && data.chunk.blockType !== 'tool-call' && data.chunk.block?.type !== 'tool-call'))
  const finish = chunks.filter(event => event.data.chunk.type === 'finish')
  requireFact(finish.length === 1 && finish[0].data.chunk.reason.kind === 'stop')
  const [reply, step, end] = events.slice(-3)
  requireFact(reply.type === 'assistant/message' && reply.data.turn === turnId
    && reply.data.step === 1 && !reply.data.interrupted && reply.surfaceOp === 'append')
  same(reply.sourceEventSeqs, chunks.map(event => event.seq))
  requireFact(step.type === 'step/end' && end.type === 'turn/end')
  same(step.data, { turn: turnId, step: 1 })
  same(end.data, { turn: turnId, reason: { kind: 'completed' } })
  const { message } = reply.data
  requireFact(message.role === 'assistant' && message.source.kind === 'model'
    && message.source.provider === route.provider && message.source.model === route.model)
  requireFact(message.content.every(block => block.type === 'reasoning'
    || (block.type === 'text' && typeof block.text === 'string')))
  const replyBody = message.content.filter(block => block.type === 'text').map(block => block.text).join('')
  requireFact(validText(replyBody) && replyBody.trim() && validText(user.id)
    && validText(message.id) && message.id !== user.id)
  return {
    sessionId: session.id, sessionGeneration: generation(session.header), messageId: user.id,
    turnId, replyMessageId: message.id, replyBody, completed: true,
    inferences: counts.inferences, toolCalls: counts.toolCalls,
  }
}
