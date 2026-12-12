// CTR-M5A-007: private control-plane transport only. No model-supplied URL,
// headers, ambient trust, redirects, retries, proxy or connection/session reuse.
import { Agent, request } from 'node:https'
import { createSecureContext } from 'node:tls'
import { performance } from 'node:perf_hooks'
import { closed, requireFact, text, uuid } from './coordinates.js'

const host = '127.0.0.1'
const maxResponse = 8 * 1024 * 1024
const selectors = ['domain_id', 'instance_id', 'binding_id']
const postPaths = new Map([
  ['decisions', '/internal/v1/m5/decisions'],
  ['existence', '/internal/v1/m5/denial-verifications/existence'],
  ['denial', '/internal/v1/m5/denial-verifications/denial'],
])

// Establish syntax first. JSON.parse alone erases duplicate members, including
// escaped aliases, and rounds e.g. 9007199254740991.1 to a valid-looking epoch.
// Scan the original tokens too. Never propagate a parser error with input text.
export function parseUniqueJson(source) {
  try {
    requireFact(typeof source === 'string')
    const value = JSON.parse(source)
    const scopes = []
    let i = 0
    while (i < source.length) {
      const start = i
      const ch = source[i++]
      if (ch === '{') scopes.push(new Set())
      if (ch === '}') scopes.pop()
      if (ch === '"') {
        while (source[i] !== '"') i += source[i] === '\\' ? 2 : 1
        const s = JSON.parse(source.slice(start, ++i))
        requireFact(s.isWellFormed())
        while (/\s/.test(source[i] ?? '')) i++
        if (source[i] === ':') {
          const keys = scopes.at(-1)
          requireFact(!keys.has(s))
          keys.add(s)
        }
      } else if (/[-0-9]/.test(ch)) {
        while (/[0-9.eE+-]/.test(source[i] ?? '')) i++
        const literal = source.slice(start, i)
        const n = Number(literal)
        requireFact(Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER)
        if (Number.isInteger(n)) requireFact(String(n) === literal)
      }
    }
    return value
  } catch {
    throw new Error('invalid workflow JSON')
  }
}

function prepare(kind, body) {
  if (kind === 'snapshot' || kind === 'probe') {
    requireFact(closed(body, selectors) && selectors.every(k => uuid(body[k])))
    return {
      method: 'GET', path: '/internal/v1/workflow-instances/' + body.instance_id,
      headers: {
        'workflow-m5-mode': kind + '-v1',
        'workflow-m5-domain': body.domain_id,
        'workflow-m5-binding': body.binding_id,
      },
    }
  }
  const path = postPaths.get(kind)
  requireFact(path && body && Object.getPrototypeOf(body) === Object.prototype)
  const data = Buffer.from(JSON.stringify(body))
  requireFact(data.length <= 32 * 1024)
  return {
    method: 'POST', path, data,
    headers: { 'content-type': 'application/json', 'content-length': String(data.length) },
  }
}

function checkedHeaders(raw) {
  // Use raw pairs: Node joins or drops some repeated fields in res.headers.
  const fields = new Map()
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase()
    const value = raw[i + 1]
    requireFact(!fields.has(name))
    if (name.startsWith('workflow-m5-')) requireFact(/^[A-Za-z0-9_-]+$/.test(value))
    fields.set(name, value)
  }
  const h = Object.fromEntries(fields)
  requireFact(h['cache-control'] === 'no-store' &&
    /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type']) &&
    !fields.has('trailer') && !fields.has('content-encoding'))
  // A lost publication fence aborts the TLS stream. EOF alone is not proof
  // of a complete response.
  if (fields.has('transfer-encoding')) {
    requireFact(h['transfer-encoding'] === 'chunked' && !fields.has('content-length'))
  } else {
    requireFact(/^[1-9]\d*$/.test(h['content-length']) && Number(h['content-length']) <= maxResponse)
  }
  return h
}

async function receive(response) {
  const status = response.statusCode
  requireFact(response.httpVersion === '1.1' && status >= 200 && status < 600 &&
    !(status >= 300 && status < 400))
  const headers = checkedHeaders(response.rawHeaders)
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    requireFact(size <= maxResponse)
    chunks.push(chunk)
  }
  requireFact(response.complete && response.rawTrailers.length === 0)
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const body = parseUniqueJson(utf8.decode(Buffer.concat(chunks, size)))
  requireFact(body !== null && typeof body === 'object' && !Array.isArray(body))
  return { status, headers, body }
}

function exchange(options, wire, token) {
  return new Promise((resolve, reject) => {
    const req = request({
      ...options,
      host, method: wire.method, path: wire.path,
      ALPNProtocols: ['http/1.1'], rejectUnauthorized: true,
      headers: {
        ...wire.headers, accept: 'application/json', connection: 'close',
        authorization: 'Bearer ' + token,
      },
    })
    req.maxHeadersCount = 0 // no silent truncation; cap bytes instead
    req.once('error', reject)
    req.once('information', () => req.destroy(new Error('unexpected interim response')))
    req.once('upgrade', (_, socket) => {
      socket.destroy()
      reject(new Error('unexpected upgrade'))
    })
    req.once('response', res => {
      res.once('error', reject)
      receive(res).then(resolve, reject)
    })
    req.end(wire.data)
  })
}

function pem(input) {
  requireFact((typeof input === 'string' || Buffer.isBuffer(input)) && input.length > 0)
  return Buffer.from(input)
}

export function createWorkflowChannel(config) {
  try {
    const { origin, ca, cert, key, tokenFor, timeoutMs = 10_000 } = config
    requireFact(typeof origin === 'string' && /^https:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin))
    const port = Number(origin.split(':').at(-1))
    requireFact(port <= 65535 && typeof tokenFor === 'function' &&
      Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647)
    const secureContext = createSecureContext({
      ca: pem(ca), cert: pem(cert), key: pem(key), minVersion: 'TLSv1.2',
    })

    return async call => {
      const end = performance.now() + timeoutMs
      const agent = new Agent({ keepAlive: false, maxCachedSessions: 0, proxyEnv: {} })
      let timer
      try {
        const { agentId, principalId, kind, body } = call
        requireFact(text(agentId) && uuid(principalId))
        const wire = prepare(kind, body)
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
        })
        const token = await Promise.race([tokenFor({ agentId, principalId }), deadline])
        requireFact(performance.now() < end && typeof token === 'string' &&
          /^[A-Za-z0-9_.-]+$/.test(token))
        const op = exchange({ port, agent, secureContext, maxHeaderSize: 16 * 1024 }, wire, token)
        const result = await Promise.race([op, deadline])
        requireFact(performance.now() < end)
        return result
      } catch {
        throw new Error('workflow channel unavailable')
      } finally {
        clearTimeout(timer)
        agent.destroy()
      }
    }
  } catch {
    throw new Error('invalid workflow channel configuration')
  }
}
