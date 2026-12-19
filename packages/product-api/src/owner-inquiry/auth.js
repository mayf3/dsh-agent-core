import https from 'node:https'
import { createJwksTokenVerifier } from '../scheduler-auth.js'
import { parseBasicCredential } from '../../../notification-ingress/src/auth.js'
import { deny, exact, strictObject } from './protocol.js'
import { issuerTLS } from './issuer-tls.js'

const AUDIENCE = 'agent-core-owner-inquiry-v1'
const SCOPE = 'inquiry.read'
const invalid = () => deny(401, 'INVALID_CREDENTIAL')
const unavailable = () => deny(503, 'AUTH_INCONCLUSIVE')

// A single direct TLS exchange. No global agent (including environment proxy
// agents), redirect following, credential forwarding, retries or token cache.
async function directJson(config, url, { method, headers, body }) {
  const response = await new Promise((resolve, reject) => {
    const call = https.request(url, {
      ...issuerTLS(config, url, method),
      method, headers, agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(5000),
    }, resolve)
    call.on('error', reject)
    call.end(body)
  })
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > 262144) unavailable()
    chunks.push(chunk)
  }
  return { status: response.statusCode, body: strictObject(Buffer.concat(chunks)) }
}

function decodePart(part) {
  const bytes = Buffer.from(part, 'base64url')
  if (bytes.toString('base64url') !== part) invalid()
  return strictObject(bytes)
}

// requestJson is an offline test seam. Trusted composition supplies no override.
export async function authenticate(config, header, now, requestJson = directJson.bind(null, config)) {
  const basic = parseBasicCredential(header)
  if (!basic || basic.clientId !== config.client_id || /[\0\r\n]/u.test(basic.clientSecret)) invalid()
  let token
  try {
    token = await requestJson(config.auth_origin + '/oauth/token', {
      method: 'POST',
      headers: { Authorization: header, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials', resource: AUDIENCE, scope: SCOPE }).toString(),
    })
  } catch { unavailable() }
  if ([400, 401, 403].includes(token.status)
      && ['invalid_client', 'invalid_scope', 'invalid_grant', 'invalid_request', 'invalid_target'].includes(token.body?.error)) invalid()
  if (token.status !== 200) unavailable()
  const body = token.body
  if (!exact(body, ['access_token', 'token_type', 'expires_in', 'scope'])
      || body.token_type !== 'Bearer' || body.scope !== SCOPE
      || !Number.isInteger(body.expires_in) || body.expires_in < 1 || body.expires_in > 600
      || typeof body.access_token !== 'string' || body.access_token.length > 16384
      || !/^[\w-]+\.[\w-]+\.[\w-]+$/u.test(body.access_token)) invalid()
  let claims, kid
  try {
    const [head, payload] = body.access_token.split('.')
    const parsed = decodePart(head)
    if (parsed.alg !== 'RS256' || typeof parsed.kid !== 'string' || !parsed.kid) invalid()
    kid = parsed.kid
    claims = decodePart(payload)
  } catch { invalid() }

  let keys
  try {
    const doc = await requestJson(config.jwks_url, { method: 'GET', headers: { Accept: 'application/json' } })
    if (doc.status !== 200 || !Array.isArray(doc.body?.keys)) unavailable()
    keys = doc.body.keys.filter(key => key?.kid === kid)
  } catch { unavailable() }
  if (keys.length !== 1) invalid()
  // Supply only this call's one fetched key. Unknown kids never trigger a
  // second network request by the shared verifier's refresh logic.
  const verifier = createJwksTokenVerifier({
    jwksUrl: config.jwks_url, issuer: config.issuer, audience: AUDIENCE, clockToleranceSec: 0,
    fetchImpl: async () => ({ ok: true, json: async () => ({ keys }) }), nowMs: now,
  })
  let principal
  try { principal = await verifier.verify(body.access_token) } catch { invalid() }
  if (principal.principalType !== 'service' || principal.principalId !== config.subject_id
      || principal.clientId !== config.client_id || principal.scopes.size !== 1 || !principal.scopes.has(SCOPE)
      || claims.exp - claims.iat !== body.expires_in || !Number.isSafeInteger(claims.exp * 1000)
      || now() >= claims.exp * 1000) invalid()
  return claims.exp * 1000
}
