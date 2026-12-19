import { isDeepStrictEqual } from 'node:util'
import { zstdDecompressSync } from 'node:zlib'
import { framing, requireFact, route } from './packet.js'

// dsh-codex owns authentication and serialization. Inspect only the approved
// model request body. In particular, do not read or copy authorization headers.
function verifyBody(body, message, sessionId) {
  const bytes = typeof body === 'string'
    ? Buffer.from(body)
    : zstdDecompressSync(body, { maxOutputLength: 512 * 1024 })
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const decoded = JSON.parse(json)
  requireFact(JSON.stringify(decoded) === json)
  const { reasoning, ...packet } = decoded
  if (reasoning !== undefined) {
    requireFact(['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(reasoning.effort))
    requireFact(isDeepStrictEqual(reasoning, { effort: reasoning.effort, summary: 'auto' }))
  }
  requireFact(isDeepStrictEqual(packet, {
    model: route.model,
    store: false,
    stream: true,
    instructions: framing,
    input: [{ role: 'user', content: [{ type: 'input_text', text: message }] }],
    text: { verbosity: 'low' },
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: sessionId,
    tool_choice: 'auto',
    parallel_tool_calls: true,
  }))
}

// This guard belongs exclusively to a disposable child. The provider's own
// SSE implementation can retry *inside* a single adapter.stream(). Consume
// the slot synchronously before the first I/O, even on transport failure.
export function createTransport(send) {
  let phase = 'closed'
  let message, sessionId
  let inferences = 0
  return Object.freeze({
    arm(text, id) {
      requireFact(phase === 'closed')
      message = text
      sessionId = id
      phase = 'armed'
    },
    async fetch(endpoint, init) {
      const allowed = phase === 'armed'
      phase = allowed ? 'spent' : 'blocked'
      requireFact(allowed && endpoint === 'https://chatgpt.com/backend-api/codex/responses')
      requireFact(init.method === 'POST' && !init.signal?.aborted)
      const body = typeof init.body === 'string' ? init.body : Uint8Array.from(init.body)
      verifyBody(body, message, sessionId)
      inferences++
      const response = await send(endpoint, {
        method: 'POST', headers: init.headers, signal: init.signal, body, redirect: 'error',
      })
      requireFact(phase === 'spent' && response.ok && !response.redirected)
      phase = 'returned'
      return response
    },
    completedCount() {
      requireFact(phase === 'returned' && inferences === 1)
      return inferences
    },
  })
}
