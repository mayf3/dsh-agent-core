/**
 * @agent-core/broker — Capability manifest argument-schema validation.
 *
 * Validates the closed JSON-schema-ish subset used by capability manifests,
 * including conditional presence (`requiredWhen` / `allowedOnlyWhen`),
 * explicit `nullable` leaves, recursive object properties, and array `items`.
 */
/** JSON-schema-ish leaf types accepted by manifest validation. */
const PROPERTY_TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object', 'null', 'json']

/** Validate one conditional-presence rule (`requiredWhen` / `allowedOnlyWhen`). */
function validateConditionalRule(rule, key, at, siblings) {
  if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
    return `${at}.${key} must be an object { property, equals }`
  }
  if (Object.keys(rule).sort().join(',') !== 'equals,property') {
    return `${at}.${key} must contain only property and equals`
  }
  if (typeof rule.property !== 'string' || rule.property.length === 0) {
    return `${at}.${key}.property must be a non-empty string`
  }
  if (!Object.hasOwn(siblings ?? {}, rule.property)) {
    return `${at}.${key} references undeclared property "${rule.property}"`
  }
  const equalsType = typeof rule.equals
  if ((equalsType !== 'string' && equalsType !== 'number' && equalsType !== 'boolean')
    || (equalsType === 'number' && !Number.isFinite(rule.equals))) {
    return `${at}.${key}.equals must be a finite JSON scalar`
  }
  return null
}

/** Validate one property/leaf/object/array schema node recursively. */
function validatePropertySchemaNode(p, at, siblings) {
  if (p === null || typeof p !== 'object' || Array.isArray(p)) {
    return `${at} must be an object (a JSON-schema-ish leaf)`
  }
  if (p.type !== undefined && !PROPERTY_TYPES.includes(p.type)) {
    return `${at}.type "${p.type}" is not allowed`
  }
  // Broker-side bounds (fail-fast BEFORE any HTTP request): numeric leaves
  // may declare minimum/maximum; a bounds violation reports the leaf's
  // declared `validationError` code (which must exist in the capability's
  // error table — checked below at manifest level).
  for (const bound of ['minimum', 'maximum']) {
    if (p[bound] !== undefined && typeof p[bound] !== 'number') {
      return `${at}.${bound} must be a number`
    }
  }
  if (p.validationError !== undefined) {
    if (typeof p.validationError !== 'string' || !/^[a-z][a-zA-Z0-9_]*$/.test(p.validationError)) {
      return `${at}.validationError "${p.validationError}" must be a lowercase identifier`
    }
    if (p.minimum === undefined && p.maximum === undefined) {
      return `${at}.validationError requires minimum or maximum`
    }
  }
  // `nonBlank: true` (AGENT_CORE_FORUM_MODERATION_CAPABILITIES_V2
  // CTR-FMC-006): a string-leaf-only flag; the mapping layer rejects
  // missing/empty/whitespace-only values locally with invalid_arguments
  // before any token mint or business HTTP call.
  if (p.nonBlank !== undefined) {
    if (p.nonBlank !== true && p.nonBlank !== false) {
      return `${at}.nonBlank must be a boolean`
    }
    if (p.type !== 'string') {
      return `${at}.nonBlank is only allowed on string leaves`
    }
  }
  // `nullable: true` lets an explicitly-null optional closed leaf (such as a
  // non-applicable questionDraft or receiptRef) reach the downstream contract.
  if (p.nullable !== undefined && p.nullable !== true && p.nullable !== false) {
    return `${at}.nullable must be a boolean`
  }
  if (p.pattern !== undefined) {
    if (typeof p.pattern !== 'string') return `${at}.pattern must be a string`
    try {
      new RegExp(p.pattern)
    } catch {
      return `${at}.pattern must be a valid regular expression`
    }
  }
  if (p.minLength !== undefined && (!Number.isInteger(p.minLength) || p.minLength < 0)) {
    return `${at}.minLength must be a non-negative integer`
  }
  for (const ruleKey of ['requiredWhen', 'allowedOnlyWhen']) {
    if (p[ruleKey] === undefined) continue
    const ruleError = validateConditionalRule(p[ruleKey], ruleKey, at, siblings)
    if (ruleError) return ruleError
  }
  if (p.properties !== undefined) {
    if (p.properties === null || typeof p.properties !== 'object' || Array.isArray(p.properties)) {
      return `${at}.properties must be a plain object of property schemas`
    }
    for (const [name, child] of Object.entries(p.properties)) {
      const childError = validatePropertySchemaNode(child, `${at}.properties["${name}"]`, p.properties)
      if (childError) return childError
    }
  }
  if (p.required !== undefined) {
    if (!Array.isArray(p.required) || p.required.some((name) => typeof name !== 'string')) {
      return `${at}.required must be an array of property names`
    }
    for (const name of p.required) {
      if (p.properties === undefined || !Object.hasOwn(p.properties, name)) {
        return `${at}.required references undeclared property "${name}"`
      }
    }
  }
  if (p.additionalProperties !== undefined && p.additionalProperties !== false) {
    return `${at}.additionalProperties may only be false when declared`
  }
  if (p.items !== undefined) {
    if (p.items === null || typeof p.items !== 'object' || Array.isArray(p.items)) {
      return `${at}.items must be an object property schema`
    }
    const itemSiblings = p.items.properties !== undefined
      && p.items.properties !== null && typeof p.items.properties === 'object' && !Array.isArray(p.items.properties)
      ? p.items.properties
      : {}
    const itemError = validatePropertySchemaNode(p.items, `${at}.items`, itemSiblings)
    if (itemError) return itemError
  }
  for (const bound of ['minItems', 'maxItems']) {
    if (p[bound] !== undefined && (!Number.isInteger(p[bound]) || p[bound] < 0)) {
      return `${at}.${bound} must be a non-negative integer`
    }
  }
  if (Number.isInteger(p.minItems) && Number.isInteger(p.maxItems) && p.minItems > p.maxItems) {
    return `${at}.minItems must be <= maxItems`
  }
  if (p.enum !== undefined && (!Array.isArray(p.enum) || p.enum.length === 0)) {
    return `${at}.enum must be a non-empty array`
  }
  return null
}

/**
 * Validate one operation's `arguments` property-schema shape.
 * @param {unknown} value - candidate { properties, required } object.
 * @param {string} at - human path for error messages.
 * @returns {string | null} an error message, or null when valid.
 */
export function validatePropertiesSchema(value, at) {
  if (value === undefined) return null
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `${at} must be { properties, required } or omitted`
  }
  if (value.additionalProperties !== undefined && value.additionalProperties !== false) {
    return `${at}.additionalProperties may only be false when declared`
  }
  const props = value.properties
  if (props !== undefined) {
    if (props === null || typeof props !== 'object' || Array.isArray(props)) {
      return `${at}.properties must be a plain object of property schemas`
    }
    for (const [name, p] of Object.entries(props)) {
      const propError = validatePropertySchemaNode(p, `${at}.properties["${name}"]`, props)
      if (propError) return propError
    }
  }
  const req = value.required
  if (req !== undefined) {
    if (!Array.isArray(req) || req.some((r) => typeof r !== 'string')) {
      return `${at}.required must be an array of property names`
    }
  }

  // R6 (ERROR_PRESERVATION AMENDMENT_1): manifest metadata only — never a
  // model-visible argument property. Fail-closed: only the explicit `true`
  // opt-in is accepted, so a typo can never silently toggle diagnostics.
  if (value.structuralDiagnostics !== undefined && value.structuralDiagnostics !== true) {
    return `${at}.structuralDiagnostics may only be true when declared`
  }

  // Root-level generic co-presence constraints. When any named property is
  // supplied, all named properties must be supplied. The mapping layer applies
  // these groups before a handler (and therefore before credential/token/HTTP
  // work); this validator keeps the manifest metadata closed and canonical.
  const groups = value.allOrNone
  if (groups !== undefined) {
    if (!Array.isArray(groups) || groups.length === 0) {
      return `${at}.allOrNone must be a non-empty array of groups`
    }
    for (const [i, group] of groups.entries()) {
      if (group === null || typeof group !== 'object' || Array.isArray(group)) {
        return `${at}.allOrNone[${i}] must be an object`
      }
      if (!Array.isArray(group.properties) || group.properties.length < 2 || group.properties.some((name) => typeof name !== 'string' || name.length === 0)) {
        return `${at}.allOrNone[${i}].properties must be an array of at least 2 property names`
      }
      const seen = new Set()
      for (const name of group.properties) {
        if (seen.has(name)) return `${at}.allOrNone[${i}].properties contains duplicate "${name}"`
        seen.add(name)
        if (props === undefined || !Object.hasOwn(props, name)) {
          return `${at}.allOrNone[${i}] references undeclared property "${name}"`
        }
      }
      if (typeof group.validationError !== 'string' || !/^[a-z][a-zA-Z0-9_]*$/.test(group.validationError)) {
        return `${at}.allOrNone[${i}].validationError "${group.validationError}" must be a lowercase identifier`
      }
    }
  }
  return null
}

