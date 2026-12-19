import { X509Certificate } from 'node:crypto'
import { checkServerIdentity } from 'node:tls'
import { deny, digest, sha256 } from './protocol.js'

export const LOCAL_ISSUER_ORIGIN = 'https://127.0.0.1:14431'
const anchors = new WeakMap()
const serverAuth = '1.3.6.1.5.5.7.3.1'

// Only the authorization digest persists. Keep the single parsed CA tied
// to this exact load, never a caller field or shared TLS configuration.
export function bindIssuerCA(config, bytes) {
  const ca = new X509Certificate(bytes)
  if (!ca.ca || !ca.checkIssued(ca) || !ca.verify(ca.publicKey)
      || ca.toString().trim() !== bytes.toString('utf8').replaceAll('\r\n', '\n').trim()
      || Date.now() < ca.validFromDate.getTime() || Date.now() >= ca.validToDate.getTime()) deny()
  config.pin = digest([config.pin, sha256(ca.raw)])
  anchors.set(config, ca)
}

function verifyServer(host, peer, ca) {
  const invalid = new Error('Unapproved inquiry TLS peer')
  try {
    if (host !== '127.0.0.1' || checkServerIdentity(host, peer)) return invalid
    const leaf = new X509Certificate(peer.raw)
    const lifetime = leaf.validToDate.getTime() - leaf.validFromDate.getTime()
    if (leaf.ca || leaf.subjectAltName !== 'IP Address:127.0.0.1' || !leaf.keyUsage?.includes(serverAuth)
        || !(lifetime > 0 && lifetime <= 86400000) || !leaf.checkIssued(ca)
        || !leaf.verify(ca.publicKey)) return invalid
  } catch { return invalid }
}

export function issuerTLS(config, url, method) {
  if (config.auth_origin !== LOCAL_ISSUER_ORIGIN) return {}
  const ca = anchors.get(config)
  if (!ca || !(method === 'POST' && url === LOCAL_ISSUER_ORIGIN + '/oauth/token'
      || method === 'GET' && url === LOCAL_ISSUER_ORIGIN + '/.well-known/jwks.json')) deny()
  return {
    ca: ca.toString(), minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
    checkServerIdentity: (host, peer) => verifyServer(host, peer, ca),
  }
}
