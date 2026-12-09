import { createHash } from 'node:crypto'

export const TRANSPORT_MORPHISM_SCHEMA = 'transport-morphism-v1'

export class TransportMorphismError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TransportMorphismError'
    this.code = code
  }
}

function fail(code, message) {
  throw new TransportMorphismError(code, message)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function asBytes(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value, 'utf8')
  fail('INVALID_ARTIFACT_BYTES', 'artifact bytes must be a Buffer, Uint8Array, or string')
}

function assertCoordinate(name, value) {
  if (!value || typeof value !== 'object') fail('INVALID_COORDINATE', `${name} coordinate is required`)
  for (const key of ['workspaceId', 'rootId', 'version']) {
    if (typeof value[key] !== 'string' || value[key].length === 0) {
      fail('INVALID_COORDINATE', `${name}.${key} must be non-empty`)
    }
  }
}

export function createTransportMorphism({ source, bytes, expiresAt, coreSafetyValid = true }) {
  assertCoordinate('source', source)
  const content = asBytes(bytes)
  if (content.length === 0) fail('EMPTY_ARTIFACT', 'artifact bytes must be non-empty')
  if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
    fail('INVALID_EXPIRY', 'expiresAt must be an RFC3339 timestamp')
  }
  return {
    schema: TRANSPORT_MORPHISM_SCHEMA,
    source: { ...source },
    binding: { rootId: source.rootId, version: source.version },
    artifact: { bytes: content, sha256: sha256(content), expiresAt },
    safety: { CoreSafetyValid: coreSafetyValid === true },
  }
}

/**
 * Validate a transport artifact at the point of consumption. This is deliberately
 * pure and filesystem-agnostic: callers provide the bytes read by each workspace.
 * The returned receipt is suitable for an append-only isolation evidence record.
 */
export function validateTransportMorphism({ morphism, bytes, consumer, legalDownstreamWorkspaces = [], now = new Date() }) {
  if (!morphism || morphism.schema !== TRANSPORT_MORPHISM_SCHEMA) {
    fail('SCHEMA_MISMATCH', 'unsupported transport morphism schema')
  }
  assertCoordinate('morphism.source', morphism.source)
  assertCoordinate('consumer', consumer)
  if (!morphism.safety || morphism.safety.CoreSafetyValid !== true) {
    fail('CORE_SAFETY_INVALID', 'CoreSafetyValid must be true')
  }
  if (!morphism.binding || morphism.binding.rootId !== morphism.source.rootId || morphism.binding.version !== morphism.source.version) {
    fail('BINDING_MISMATCH', 'binding must match the source root and version')
  }
  if (consumer.workspaceId === morphism.source.workspaceId) {
    // Source workspace is always legal when it reads its own artifact.
  } else if (!legalDownstreamWorkspaces.includes(consumer.workspaceId)) {
    fail('DOWNSTREAM_NOT_LEGAL', `consumer workspace is not an authorized downstream: ${consumer.workspaceId}`)
  }
  if (consumer.rootId !== morphism.source.rootId || consumer.version !== morphism.source.version) {
    fail('ROOT_VERSION_MISMATCH', 'consumer root/version must match the bound source root/version')
  }
  const content = asBytes(bytes)
  if (content.length === 0) fail('EMPTY_ARTIFACT', 'artifact bytes must be non-empty')
  if (typeof morphism.artifact?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(morphism.artifact.sha256)) {
    fail('INVALID_HASH', 'artifact sha256 must be a lowercase SHA-256 digest')
  }
  const observedHash = sha256(content)
  if (observedHash !== morphism.artifact.sha256) {
    fail('HASH_MISMATCH', `artifact hash mismatch: expected ${morphism.artifact.sha256}, observed ${observedHash}`)
  }
  const at = now instanceof Date ? now.getTime() : Date.parse(now)
  const expiry = Date.parse(morphism.artifact?.expiresAt)
  if (!Number.isFinite(expiry) || at >= expiry) fail('VERSION_EXPIRED', 'artifact version is expired')
  return {
    schema: 'transport-morphism-receipt-v1',
    CoreSafetyValid: true,
    sourceWorkspaceId: morphism.source.workspaceId,
    consumerWorkspaceId: consumer.workspaceId,
    rootId: morphism.source.rootId,
    version: morphism.source.version,
    sha256: observedHash,
    sameSource: consumer.workspaceId === morphism.source.workspaceId,
    sameRoot: consumer.rootId === morphism.source.rootId,
    sameVersion: consumer.version === morphism.source.version,
    readback: 'MATCH',
  }
}
