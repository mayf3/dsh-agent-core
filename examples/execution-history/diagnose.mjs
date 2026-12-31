// Local analysis only. The caller owns source access, attribution of the
// independent review, and collection of the four original observations.
import { sourceReadRevision as digest, stableStringify } from '../../packages/execution-history/src/boundary.js'
import { readSlice } from './source.mjs'

const sequence = ['REJECT', 'PASS', 'REJECT', 'PASS']
const same = (a, b) => stableStringify(a) === stableStringify(b)
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
const nonempty = v => record(v) && Object.keys(v).length > 0
const known = v => typeof v === 'string' && v.trim() === v && v.length > 0
  && !/^(?:outcome_unknown|unknown|uncertain|unverified|unavailable|pending|missing|null|undefined|n\/a)$/i.test(v)
const name = v => known(v) && /^[a-z][a-z0-9_-]{0,63}$/i.test(v)
const sha = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const allTrue = v => nonempty(v) && Object.values(v).every(x => x === true)
const measured = v => known(v) || typeof v === 'boolean' || Number.isFinite(v)
const settings = ({ model, task, environment }) => ({ model, task, environment })

// Equal key sets, scalar leaves only. A replaced subtree or array cannot be
// disguised as one changed setting. Segments cannot contain a path delimiter.
function differences(a, b, path = []) {
  if (measured(a) && measured(b) && typeof a === typeof b) return a === b ? [] : [path]
  if (!nonempty(a) || !nonempty(b) || !same(Object.keys(a).sort(), Object.keys(b).sort())) {
    throw new Error('incomparable settings')
  }
  return Object.keys(a).flatMap(key => {
    if (!name(key)) throw new Error('invalid setting name')
    return differences(a[key], b[key], [...path, key])
  })
}

function trialsComparable(rows) {
  const first = rows[0]
  return rows.every(row => {
    const { trace, observation, checks, model, task, environment } = row
    if (!nonempty(model) || typeof model.called !== 'boolean' || !known(model.kind)
      || !nonempty(task) || !nonempty(environment) || !nonempty(observation)
      || !['input', 'demand', 'material', 'gate'].every(k => sha(task[k]) && task[k] === first.task[k])) return false
    if (!allTrue(checks) || !same(checks, first.checks) || checks.preserved !== true
      || !Object.values(observation).every(measured)
      || !['write', 'network', 'subprocess'].every(k => observation[k] === false)
      || !Number.isSafeInteger(observation.exitCode) || observation.exitCode < 0
      || (observation.exitCode === 0) !== (row.outcome === 'PASS')) return false
    if (!Array.isArray(trace) || !trace.length || trace.length !== first.trace.length) return false
    for (const [i, step] of trace.entries()) {
      if (!Array.isArray(step) || step.length !== 2 || !name(step[0]) || !measured(step[1])
        || step[0] !== first.trace[i][0]) return false
    }
    return true
  })
}

function independent(review, input) {
  const identity = v => known(v) && /^[a-z0-9_-]+$/i.test(v)
  return record(review) && review.verdict === 'PASS' && identity(review.author)
    && identity(review.reviewer) && review.author.toLowerCase() !== review.reviewer.toLowerCase()
    && allTrue(review.checks) && sha(review.evidenceSha256) && review.evidenceSha256 === evidenceDigest(input)
}

// Bind the exact authorized read and observations, not just a report ID, which
// omits the viewer and trial data. A digest is not proof of reviewer identity.
export function evidenceDigest({ pages, workflowInstanceId, agentId, layer, trials }) {
  return digest({ pages, workflowInstanceId, agentId, layer, trials })
}

export function diagnose(input, review) {
  const limits = {
    sourceStatus: 'UNVERIFIED', fullTrace: false, modelQuality: null,
    externalWrite: false, changeAllowed: false, promotion: 'DISABLED',
  }
  const hold = reason => ({ ...limits, status: 'HOLD', reason, next: 'HOLD' })
  let source
  try {
    source = readSlice(input)
  } catch {
    return hold('UNVERIFIED_TRACE')
  }
  limits.sourceStatus = 'SERVICE_SLICE'
  limits.gaps = source.dispatchMissing ? ['LEGACY_UNSEALED', 'DISPATCH_UNOBSERVED'] : ['LEGACY_UNSEALED']
  try {
    const { layer, trials } = input
    if (layer !== 'WORKBENCH_OPERATION') return hold('OUT_OF_SCOPE')
    if (!Array.isArray(trials) || trials.length !== 4) return hold('INCOMPLETE_CROSSOVER')
    if (!independent(review, input)) return hold('NO_INDEPENDENT_REVIEW')
    if (trials.some(t => t.effect !== 'READ_ONLY')) return hold('RECONCILE_FIRST')
    if (!same(trials.map(t => t.outcome), sequence)) return hold('NOT_REPRODUCIBLE')
    if (!trialsComparable(trials)) return hold('MISSING_GUARD_EVIDENCE')
    const [a, b, c, d] = trials
    if (!same(settings(a), settings(c)) || !same(settings(b), settings(d))
      || !same(a.trace, c.trace) || !same(b.trace, d.trace)) return hold('DRIFT')
    // Input and checked material must belong to this instance's original
    // submissions. No inference from title, event proximity, or terminal state.
    if (!source.payloads.some(p => p.requirementSha256 === a.task.demand)
      || !source.payloads.some(p => p.artifactSha256 === a.task.material)) return hold('UNBOUND_TRIALS')
    const changes = differences(settings(a), settings(b))
    if (changes.length !== 1) return hold('CONFOUNDED')
    const [path] = changes
    const [axis] = path
    const first = a.trace.findIndex((step, i) => step[1] !== b.trace[i][1])
    if (first < 0) return hold('NO_LOCALIZED_DIFFERENCE')
    if (trials.some(t => t.model.called)) {
      const refs = new Set(trials.map(t => t.observation.modelEvidenceSha256))
      if (review.checks.modelEvidence !== true || refs.size !== trials.length || ![...refs].every(sha)
        || !trials.every(t => t.model.called && Number.isSafeInteger(t.observation.modelCalls)
          && t.observation.modelCalls > 0)) return hold('MODEL_NOT_OBSERVED')
    } else if (axis === 'model' || trials.some(t => t.observation.modelEvidenceSha256 !== undefined
      || (t.observation.modelCalls !== undefined && t.observation.modelCalls !== 0))) {
      return hold('MODEL_NOT_OBSERVED')
    }
    return {
      ...limits, status: 'CONTROLLED_COMPARISON', axis, field: path.join('.'),
      firstDifference: a.trace[first][0], operationIndex: first, sequence: [...sequence],
      evidence: review.evidenceSha256, next: 'REVIEW_ONLY', claim: 'LOCAL_CONTRAST_ONLY',
    }
  } catch {
    return hold('INVALID_EVIDENCE')
  }
}
