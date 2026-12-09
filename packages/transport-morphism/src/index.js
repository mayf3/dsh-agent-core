import { createHash } from 'node:crypto'

export const TRANSPORT_MORPHISM_SCHEMA = 'transport-morphism-v1'

// Architecture note: this module implements two contracts on top of the
// digest-preserving transport morphism below:
//   1. Control-plane thinning — workflow messages may only carry a bounded
//      lightweight artifact reference; inline content and oversized payloads
//      are structurally rejected. Formal counterpart: the thin control-plane
//      slice of mayf3/primitives#38 (merged at e46a165).
//   2. Content-addressed artifact exchange — artifact bodies live in a
//      controlled store keyed by SHA-256; reads are bound to the source root
//      instance and re-verify content identity on every read. Formal
//      counterpart: the artifact-exchange soundness slice of the same model.
// Error codes and API names intentionally stay plain engineering terms.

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

function assertExpiry(name, value) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    fail('INVALID_EXPIRY', `${name} must be an RFC3339 timestamp`)
  }
}

export function createTransportMorphism({ source, bytes, expiresAt, coreSafetyValid = true }) {
  assertCoordinate('source', source)
  const content = asBytes(bytes)
  if (content.length === 0) fail('EMPTY_ARTIFACT', 'artifact bytes must be non-empty')
  assertExpiry('expiresAt', expiresAt)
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

// ---------------------------------------------------------------------------
// Contract 1: control-plane thinning.
// A workflow message may carry only the bounded reference structure below;
// inline bodies and oversized serialized payloads are hard-rejected.
// ---------------------------------------------------------------------------

export const CONTROL_PLANE_MAX_BYTES_DEFAULT = 4096

export const CONTROL_PLANE_REFERENCE_FIELDS = Object.freeze([
  'artifactId',
  'workbenchId',
  'sha256',
  'rootInstanceId',
  'rootVisitId',
  'version',
  'sizeBytes',
  'mediaType',
])

const INLINE_BODY_FIELDS = Object.freeze([
  'body',
  'bodyBase64',
  'content',
  'bytes',
  'data',
  'payloadBase64',
])

function canonicalJson(value, depth = 0) {
  if (depth > 16) fail('INVALID_REFERENCE', 'reference nesting is too deep')
  if (Array.isArray(value)) return value.map((item) => canonicalJson(item, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalJson(value[key], depth + 1)]),
    )
  }
  return value
}

function findInlineBodyField(value, depth = 0) {
  if (depth > 16 || !value || typeof value !== 'object') return null
  for (const key of Object.keys(value)) {
    if (INLINE_BODY_FIELDS.includes(key)) return key
  }
  for (const key of Object.keys(value)) {
    const hit = findInlineBodyField(value[key], depth + 1)
    if (hit) return hit
  }
  return null
}

/**
 * Validate that a payload is a thin control-plane artifact reference.
 *
 * Rules:
 * - only the allowlisted reference fields may appear at the top level;
 * - no inline content carrier (body/bodyBase64/content/bytes/data/payloadBase64)
 *   may appear anywhere in the structure;
 * - the canonical JSON serialization must fit within `maxBytes`
 *   (default CONTROL_PLANE_MAX_BYTES_DEFAULT).
 *
 * Returns `{ ref, canonicalJson, bytes, maxBytes }` on success; throws
 * TransportMorphismError otherwise.
 */
export function validateControlPlaneReference(ref, { maxBytes = CONTROL_PLANE_MAX_BYTES_DEFAULT } = {}) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    fail('INVALID_REFERENCE', 'control-plane reference must be a plain object')
  }
  if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes <= 0) {
    fail('INVALID_REFERENCE', 'maxBytes must be a positive integer')
  }
  const inlineHit = findInlineBodyField(ref)
  if (inlineHit) {
    fail('INLINE_BODY_FORBIDDEN', `inline content field "${inlineHit}" is forbidden in control-plane payloads`)
  }
  for (const key of Object.keys(ref)) {
    if (!CONTROL_PLANE_REFERENCE_FIELDS.includes(key)) {
      fail('CONTROL_PLANE_FIELD_NOT_ALLOWED', `field "${key}" is not part of the control-plane reference allowlist`)
    }
  }
  if (typeof ref.artifactId !== 'string' || ref.artifactId.length === 0) {
    fail('INVALID_REFERENCE_FIELD', 'artifactId must be a non-empty string')
  }
  if (typeof ref.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(ref.sha256)) {
    fail('INVALID_REFERENCE_FIELD', 'sha256 must be a lowercase SHA-256 digest')
  }
  if (ref.version !== undefined && (typeof ref.version !== 'string' || ref.version.length === 0)) {
    fail('INVALID_REFERENCE_FIELD', 'version must be a non-empty string when present')
  }
  if (ref.sizeBytes !== undefined && (typeof ref.sizeBytes !== 'number' || !Number.isInteger(ref.sizeBytes) || ref.sizeBytes < 0)) {
    fail('INVALID_REFERENCE_FIELD', 'sizeBytes must be a non-negative integer when present')
  }
  const canonical = JSON.stringify(canonicalJson(ref))
  const byteLength = Buffer.byteLength(canonical, 'utf8')
  if (byteLength > maxBytes) {
    fail('CONTROL_PLANE_PAYLOAD_TOO_LARGE', `control-plane payload is ${byteLength} bytes, over the ${maxBytes} byte bound`)
  }
  return { ref, canonicalJson: canonical, bytes: byteLength, maxBytes }
}

// ---------------------------------------------------------------------------
// Contract 2: content-addressed artifact exchange.
// Bodies live in a controlled in-memory store keyed by SHA-256 (never inside
// a workflow message). Reads re-verify root-instance binding, version
// freshness and content identity on every access.
// ---------------------------------------------------------------------------

/**
 * Create an isolated artifact exchange.
 *
 * putArtifact({ artifactId, source, version, bytes, mediaType, expiresAt })
 *   stores the body under its SHA-256 and returns a thin control-plane
 *   reference suitable for workflow messages.
 *
 * getArtifact(reference, { consumer, now })
 *   hard-rejects EMPTY_ARTIFACT, ROOT_MISMATCH (cross-root-instance reads),
 *   VERSION_MISMATCH (stale version), VERSION_EXPIRED (expired version) and
 *   HASH_MISMATCH (tampered store), and returns the bytes on success with
 *   readback: 'MATCH'.
 */
export function createArtifactExchange({ now: defaultNow = () => new Date() } = {}) {
  const entries = new Map()

  function resolveNow(now) {
    if (now === undefined) return defaultNow().getTime()
    if (now instanceof Date) return now.getTime()
    const parsed = Date.parse(now)
    if (Number.isNaN(parsed)) fail('INVALID_EXPIRY', 'now must be a Date or RFC3339 timestamp')
    return parsed
  }

  function putArtifact({ artifactId, source, version, bytes, mediaType, expiresAt }) {
    if (typeof artifactId !== 'string' || artifactId.length === 0) {
      fail('INVALID_REFERENCE_FIELD', 'artifactId must be a non-empty string')
    }
    if (!source || typeof source !== 'object') fail('INVALID_COORDINATE', 'source is required')
    if (typeof source.workspaceId !== 'string' || source.workspaceId.length === 0) {
      fail('INVALID_COORDINATE', 'source.workspaceId must be non-empty')
    }
    if (typeof source.rootInstanceId !== 'string' || source.rootInstanceId.length === 0) {
      fail('INVALID_COORDINATE', 'source.rootInstanceId must be non-empty')
    }
    if (typeof version !== 'string' || version.length === 0) {
      fail('INVALID_REFERENCE_FIELD', 'version must be a non-empty string')
    }
    assertExpiry('expiresAt', expiresAt)
    const content = asBytes(bytes)
    if (content.length === 0) fail('EMPTY_ARTIFACT', 'artifact bytes must be non-empty')
    const digest = sha256(content)
    const reference = {
      artifactId,
      workbenchId: source.workspaceId,
      sha256: digest,
      rootInstanceId: source.rootInstanceId,
      rootVisitId: source.rootVisitId,
      version,
      sizeBytes: content.length,
      mediaType,
    }
    // The generated reference must itself satisfy the thinning contract.
    validateControlPlaneReference(reference)
    entries.set(digest, {
      bytes: content,
      artifactId,
      workbenchId: source.workspaceId,
      rootInstanceId: source.rootInstanceId,
      rootVisitId: source.rootVisitId,
      version,
      mediaType,
      expiresAt,
      sizeBytes: content.length,
    })
    return reference
  }

  function getArtifact(reference, { consumer, now } = {}) {
    const checked = validateControlPlaneReference(reference)
    const ref = checked.ref
    const entry = entries.get(ref.sha256)
    if (!entry) fail('ARTIFACT_NOT_FOUND', `no artifact stored under ${ref.sha256}`)
    if (ref.rootInstanceId !== entry.rootInstanceId) {
      fail('ROOT_MISMATCH', 'reference root instance does not match the stored artifact')
    }
    if (!consumer || typeof consumer !== 'object') fail('INVALID_COORDINATE', 'consumer is required')
    if (typeof consumer.rootInstanceId !== 'string' || consumer.rootInstanceId.length === 0) {
      fail('INVALID_COORDINATE', 'consumer.rootInstanceId must be non-empty')
    }
    if (consumer.rootInstanceId !== ref.rootInstanceId) {
      fail('ROOT_MISMATCH', `consumer root instance ${consumer.rootInstanceId} is not the source root instance ${ref.rootInstanceId}`)
    }
    if (ref.version !== entry.version || (consumer.version !== undefined && consumer.version !== ref.version)) {
      fail('VERSION_MISMATCH', 'consumer or reference version does not match the stored artifact version')
    }
    const at = resolveNow(now)
    const expiry = Date.parse(entry.expiresAt)
    if (!Number.isFinite(expiry) || at >= expiry) fail('VERSION_EXPIRED', 'artifact version is expired')
    if (entry.bytes.length === 0) fail('EMPTY_ARTIFACT', 'stored artifact bytes are empty')
    const observedHash = sha256(entry.bytes)
    if (observedHash !== ref.sha256) {
      fail('HASH_MISMATCH', `stored artifact hash mismatch: expected ${ref.sha256}, observed ${observedHash}`)
    }
    return {
      bytes: entry.bytes,
      sha256: observedHash,
      sizeBytes: entry.sizeBytes,
      artifactId: entry.artifactId,
      version: entry.version,
      readback: 'MATCH',
    }
  }

  return { putArtifact, getArtifact, entries }
}
