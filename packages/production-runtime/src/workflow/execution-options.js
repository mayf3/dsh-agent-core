export const WORKFLOW_STALE_NO_PROGRESS_MS_ENV = 'DSH_WORKFLOW_STALE_NO_PROGRESS_MS'
export const WORKFLOW_MAX_ATTEMPTS_PER_VISIT_ENV = 'DSH_WORKFLOW_MAX_ATTEMPTS_PER_VISIT'
export const WORKFLOW_RETRY_DELAY_MS_ENV = 'DSH_WORKFLOW_RETRY_DELAY_MS'
export const WORKFLOW_EXECUTION_SESSION_MODE_ENV = 'WORKFLOW_EXECUTION_SESSION_MODE'

// PPR V2 CTR-WAE-004 and E6 bind every admission and recovery to main.
// Never move an explicitly configured non-main target into another session.
export function resolveWorkflowSessionMode(config) {
  const raw = config?.sessionMode ?? process.env[WORKFLOW_EXECUTION_SESSION_MODE_ENV] ?? 'main'
  if (raw !== 'main') {
    throw new TypeError(`workflow-execution-runtime: sessionMode must be 'main' (got ${JSON.stringify(raw)})`)
  }
  return raw
}

/** Positive-integer env resolution; undefined/'' → fallback, garbage → fail loud. */
export function resolvePositiveInt({ configValue, envValue, fallback, name }) {
  const raw = configValue ?? envValue
  if (raw === undefined || raw === '') return fallback
  const parsed = typeof raw === 'number' ? raw : (/^\d+$/.test(String(raw).trim()) ? Number.parseInt(String(raw), 10) : NaN)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new TypeError(`workflow-execution-runtime: ${name} must be a positive integer (got ${JSON.stringify(raw)})`)
  }
  return parsed
}

/**
 * WORKFLOW_STALE_REENTRY_V1 CTR-SRE-002 threshold wiring: explicit config
 * wins, then the env, then the 1h default. Fail-loud on a non-positive-
 * integer (a silently-degraded threshold would be an invisible policy
 * change). Callers SHOULD keep it above the router's turn deadline so the
 * unknown marking always precedes any stale evaluation.
 */
export function resolveStaleNoProgressThresholdMs({ configValue, envValue } = {}) {
  const raw = configValue ?? envValue
  if (raw === undefined || raw === '') return 3_600_000
  const parsed = typeof raw === 'number' ? raw : (/^\d+$/.test(String(raw).trim()) ? Number.parseInt(String(raw), 10) : NaN)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new TypeError(`workflow-execution-runtime: stale threshold must be a positive integer (got ${JSON.stringify(raw)})`)
  }
  return parsed
}
