import { createOwnerInquiryService } from './service.js'
import { deny, failure, strictObject } from './protocol.js'

export { initializeOwnerInquiryStore } from './store.js'

const PREFIX = '/v1/owner-inquiry/'

async function readBody(req) {
  if (req.socket?.remoteAddress !== '127.0.0.1' || req.socket?.localAddress !== '127.0.0.1'
      || Object.keys(req.headers).some(key => /^(?:x-forwarded-|forwarded$|proxy-authorization$|x-real-ip$)/i.test(key))) {
    deny(403, 'NO_ACCESS')
  }
  if (req.headersDistinct?.authorization?.length !== 1) deny(401, 'INVALID_CREDENTIAL')
  if (req.headersDistinct?.['content-type']?.length !== 1 || req.headers['content-encoding']
      || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'])) {
    deny(400, 'INVALID_ARGUMENTS')
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 524288) deny(400, 'INVALID_ARGUMENTS')
    chunks.push(chunk)
  }
  try { return strictObject(Buffer.concat(chunks)) } catch { deny(400, 'INVALID_ARGUMENTS') }
}

export function createOwnerInquiryHandler(service) {
  return async (req, res) => {
    if (!req.url?.startsWith(PREFIX)) return false
    let outcome
    try {
      if (!service) deny(503, 'NOT_PROVISIONED')
      const operation = req.url.slice(PREFIX.length)
      if (req.method !== 'POST' || !['resolve', 'send', 'result'].includes(operation)) deny(400, 'INVALID_ARGUMENTS')
      outcome = await service.invoke(operation, await readBody(req), req.headers.authorization)
    } catch (error) { outcome = failure(error) }
    res.writeHead(outcome.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(outcome.body))
    return true
  }
}

// Disabled unless trusted startup supplies both private paths. No HTTP, caller,
// environment or configuration option can supply an alternative auth transport.
export function mountOwnerInquiry(ctx, { configFile, storeDir, definition, executor } = {}) {
  if (!configFile || !storeDir) return null
  const service = createOwnerInquiryService({ configFile, storeDir, definition, executor })
  const sweep = () => {
    try { service.retire() } catch { /* deny unavailable state on the request path */ }
  }
  sweep()
  ctx.provide('ownerInquiryHandler', createOwnerInquiryHandler(service))
  ctx.effect(() => {
    const timer = setInterval(sweep, 1000)
    timer.unref()
    return () => clearInterval(timer)
  })
  return service
}
