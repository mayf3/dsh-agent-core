import { createJwksTokenVerifier } from '../../product-api/src/scheduler-auth.js'
import { base64, check, string, uuid } from '../../workflow-trace-source/src/wire.js'

const permissions = Object.freeze({
  FULL: 'trace.causal.read trace.inspect trace.payload.read trace.session.full',
  SUMMARY: 'trace.inspect',
  CAUSAL: 'trace.causal.read trace.inspect trace.payload.read',
  STRUCTURE: 'trace.causal.read trace.inspect',
})

export function scopesFor(view, { structureOnly = false, exportAllowed = false } = {}) {
  check(['FULL', 'SUMMARY', 'CAUSAL'].includes(view) && (!structureOnly || view === 'CAUSAL'), 'RESTRICTED')
  const required = permissions[structureOnly ? 'STRUCTURE' : view]
  return exportAllowed ? [...required.split(' '), 'trace.export'].sort().join(' ') : required
}

/** Credentials and verified JWTs never leave the trusted calling process.
 * Ticket issuance is not a permission to see an instance or a source. */
export function machineTickets({ issuer, jwksUrl, fetchImpl, obtain, clock = Date.now }) {
  check(issuer === 'auth-service' && typeof obtain === 'function' && typeof fetchImpl === 'function')
  const origin = new URL(jwksUrl)
  check(origin.protocol === 'https:' && origin.origin + '/.well-known/jwks.json' === jwksUrl)
  const { verify } = createJwksTokenVerifier({ issuer, audience: 'workflow-trace', jwksUrl, fetchImpl,
    clockToleranceSec: 0, nowMs: clock })
  const seen = new Set()
  return async function acquire({ actorPrincipalId, clientId, agentId, view }) {
    const required = scopesFor(view)
    const token = await obtain(required)
    const principal = await verify(token)
    check(principal.principalType === 'agent' && principal.principalId === uuid(actorPrincipalId) &&
      principal.clientId === string(clientId) && principal.agentId === string(agentId) &&
      [...principal.scopes].join(' ') === required, 'NOT_FOUND_OR_DENIED')
    // Extract only the signed lifetime after the existing V1 direct verifier.
    const { iat, exp, nbf, jti } = JSON.parse(base64(token.split('.')[1]))
    check(!seen.has(jti) && exp - iat === 600 && nbf <= iat && clock() < exp * 1000, 'NOT_FOUND_OR_DENIED')
    seen.add(jti)
    return Object.freeze({ issuedAt: iat * 1000, expiresAt: exp * 1000 })
  }
}
