import { createHash } from 'node:crypto'

export const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']
export const ALLOWED_REQUEST_HEADERS = new Set(['Idempotency-Key'])
const UUID_PATTERN = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/

/** Raised for malformed / mismatched request bindings (client input semantics). */
export class TransportBindingError extends Error {
  constructor(detail) {
    super(detail)
    this.name = 'TransportBindingError'
  }
}

/** Extract `{name}` placeholders from a path template, in order. */
export function extractPathPlaceholders(path) {
  const out = []
  const re = /\{([^}]+)\}/g
  let m
  while ((m = re.exec(path)) !== null) out.push(m[1])
  return out
}

/**
 * Interpolate `{name}` placeholders from pathParams with EXACT-match
 * enforcement (missing / extra / empty params are binding errors) and
 * encodeURIComponent on every value (path-injection prevention). Dot segments
 * ("." / "..") are rejected: URL normalization would otherwise rewrite the
 * manifest-pinned path.
 * @param {string} pathTemplate - e.g. `/api/threads/{threadId}`.
 * @param {Record<string,string>} pathParams - placeholder → value.
 * @returns {string} concrete path with no placeholders left.
 * @throws {TransportBindingError}
 */
export function buildPath(pathTemplate, pathParams) {
  const placeholders = extractPathPlaceholders(pathTemplate)
  const providedKeys = pathParams ? Object.keys(pathParams) : []
  const expected = new Set(placeholders)

  if (placeholders.length === 0) {
    if (providedKeys.length > 0) {
      throw new TransportBindingError(`path "${pathTemplate}" has no placeholders but pathParams were provided: [${providedKeys.join(', ')}]`)
    }
    return pathTemplate
  }
  for (const ph of placeholders) {
    if (!Object.hasOwn(pathParams, ph)) {
      throw new TransportBindingError(`missing path parameter "${ph}" for path "${pathTemplate}"`)
    }
  }
  for (const key of providedKeys) {
    if (!expected.has(key)) {
      throw new TransportBindingError(`undeclared path parameter "${key}" (path "${pathTemplate}" placeholders: [${placeholders.join(', ')}])`)
    }
  }
  let result = pathTemplate
  for (const ph of placeholders) {
    const raw = pathParams[ph]
    if (raw === undefined || raw === null || raw === '') {
      throw new TransportBindingError(`empty value for path parameter "${ph}"`)
    }
    // Dot segments: encodeURIComponent leaves "." and ".." untouched, and
    // Node/WHATWG URL normalization collapses them (e.g. "/a/../b" → "/b").
    // A model-supplied "." / ".." would therefore rewrite the manifest-pinned
    // path — a hard violation of the pinned-path invariant. Fail closed here
    // in the generic binding layer; no URL policy framework needed.
    if (raw === '.' || raw === '..') {
      throw new TransportBindingError(`path parameter "${ph}" must not be a dot segment (got "${raw}")`)
    }
    result = result.replace(`{${ph}}`, encodeURIComponent(String(raw)))
  }
  if (/\{|\}/.test(result)) {
    throw new TransportBindingError(`unresolved placeholders in path "${result}"`)
  }
  return result
}

/**
 * Serialize a query map, omitting undefined/null/'' entries.
 * @param {Record<string, unknown>} [query]
 * @returns {string} query string WITHOUT leading '?', or '' when empty.
 */
export function buildQuery(query) {
  if (!query) return ''
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue
    params.append(key, String(value))
  }
  return params.toString()
}

/**
 * Normalize extra request headers against the allowlist (Idempotency-Key
 * only). Anything else is rejected — no model-controllable header can reach
 * the wire.
 * @param {Record<string,string>} [headers]
 * @returns {Record<string,string>}
 * @throws {TransportBindingError}
 */
export function buildRequestHeaders(headers) {
  const result = {}
  for (const [key, value] of Object.entries(headers || {})) {
    if (!ALLOWED_REQUEST_HEADERS.has(key)) {
      throw new TransportBindingError(`header "${key}" is not allowed (only ${[...ALLOWED_REQUEST_HEADERS].join(', ')})`)
    }
    if (typeof value !== 'string' || value.length === 0 || value.length > 128 || !/^[\x21-\x7e]+$/.test(value)) {
      throw new TransportBindingError(`header "${key}" must be 1-128 visible ASCII characters`)
    }
    result[key] = value
  }
  return result
}

/**
 * Generate an Idempotency-Key in the TRUSTED zone (model uncontrollable).
 * Format satisfies the svc-workflow server contract (1-128 visible ASCII,
 * evidence: svc-workflow/src/http/handlers/mod.rs `idempotency_key`).
 * @param {string} capabilityId - manifest wire id, used as the key prefix.
 * @param {() => number} [clock] - ms epoch; injectable for tests.
 * @param {() => string} [rand] - random fragment; injectable for tests.
 * @returns {string}
 */
export function createIdempotencyKey(capabilityId, clock = Date.now, rand = () => Math.random().toString(36).slice(2, 10)) {
  const prefix = String(capabilityId).replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return `ik-${prefix}-${clock()}-${rand()}`
}

/**
 * Validate a manifest's optional deterministic idempotency-key binding.
 * `true` keeps the legacy generated key; a descriptor derives a publication
 * key from trusted credential identity plus bounded declared arguments.
 * @param {unknown} http - candidate http binding block.
 * @param {string} at - human path for error messages.
 * @param {object} properties - the operation's declared argument schemas.
 * @returns {string | null} an error message, or null when valid.
 */
export function validateIdempotencyKeyBinding(http, at, properties) {
  const spec = http?.idempotencyKey
  if (spec === undefined || typeof spec === 'boolean') return null
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    return `${at}.idempotencyKey must be a boolean or a derivation descriptor`
  }
  if (Object.keys(spec).sort().join(',') !== 'derive,domain,fields') {
    return `${at}.idempotencyKey descriptor must contain only derive, domain, and fields`
  }
  if (spec.derive !== 'sha256-json-array-v1') {
    return `${at}.idempotencyKey.derive must be "sha256-json-array-v1"`
  }
  if (typeof spec.domain !== 'string' || spec.domain.trim().length === 0) {
    return `${at}.idempotencyKey.domain must be a non-empty string`
  }
  if (!Array.isArray(spec.fields) || spec.fields.length === 0) {
    return `${at}.idempotencyKey.fields must be a non-empty array`
  }
  const declared = properties && typeof properties === 'object' ? properties : {}
  const seen = new Set()
  for (const [index, field] of spec.fields.entries()) {
    const fieldAt = `${at}.idempotencyKey.fields[${index}]`
    if (!Array.isArray(field) || field.length !== 2
      || typeof field[0] !== 'string' || field[0].length === 0
      || !['uuid', 'integer'].includes(field[1])) {
      return `${fieldAt} must be [argumentName, "uuid" | "integer"]`
    }
    if (seen.has(field[0])) return `${fieldAt} duplicates argument "${field[0]}"`
    if (!Object.hasOwn(declared, field[0])) return `${fieldAt} references undeclared argument "${field[0]}"`
    const declaredType = declared[field[0]]?.type
    if (field[1] === 'uuid' && declaredType !== undefined && declaredType !== 'string') {
      return `${fieldAt} declares uuid for non-string argument "${field[0]}"`
    }
    if (field[1] === 'integer' && declaredType !== undefined && declaredType !== 'integer') {
      return `${fieldAt} declares integer for non-integer argument "${field[0]}"`
    }
    seen.add(field[0])
  }
  return null
}

/**
 * Derive a lowercase hex SHA-256 publication key from a fixed version domain,
 * the ACTUAL credential clientId, and ordered declared arguments. The UTF-8
 * JSON array has no whitespace; UUID arguments are canonical lowercase and
 * integer arguments remain JSON numbers. Body changes cannot change this key.
 * @param {object} spec - validated http.idempotencyKey descriptor.
 * @param {{ clientId: string }} credential - trusted identity seam credential.
 * @param {object} args - validated model arguments.
 * @returns {string} 64-character lowercase hex SHA-256 digest.
 * @throws {TransportBindingError}
 */
export function createDerivedIdempotencyKey(spec, credential, args) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)
    || spec.derive !== 'sha256-json-array-v1'
    || typeof spec.domain !== 'string' || spec.domain.trim().length === 0
    || !Array.isArray(spec.fields) || spec.fields.length === 0
    || typeof credential?.clientId !== 'string' || credential.clientId.trim().length === 0) {
    throw new TransportBindingError('invalid derived idempotency key specification')
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new TransportBindingError('derived idempotency key arguments must be an object')
  }
  const values = [spec.domain, credential.clientId]
  for (const field of spec.fields) {
    if (!Array.isArray(field) || field.length !== 2
      || typeof field[0] !== 'string' || field[0].length === 0) {
      throw new TransportBindingError('invalid derived idempotency key field')
    }
    const [name, kind] = field
    if (!Object.hasOwn(args, name)) throw new TransportBindingError(`derived idempotency key argument "${name}" is missing`)
    const raw = args[name]
    if (kind === 'uuid') {
      if (typeof raw !== 'string' || !UUID_PATTERN.test(raw)) {
        throw new TransportBindingError(`derived idempotency key argument "${name}" must be a UUID`)
      }
      values.push(raw.toLowerCase())
    } else if (kind === 'integer') {
      if (!Number.isSafeInteger(raw)) {
        throw new TransportBindingError(`derived idempotency key argument "${name}" must be a safe integer`)
      }
      values.push(raw)
    } else {
      throw new TransportBindingError(`derived idempotency key argument "${name}" has an unsupported kind`)
    }
  }
  return createHash('sha256').update(JSON.stringify(values), 'utf8').digest('hex')
}
