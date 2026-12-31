// CTR-RP-002. The installer is supplied as a capability by the trusted
// composition, never looked up from a packet, an Agent or shared settings.
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { bindAssignment } from '../../../agent-router/src/assignment-profile.js'
import { resolveTrustedNativeToolPolicy } from '../../../agent-provisioning/src/trusted-native-tool-policy.js'
import { AGENT_ID_RE, UUID_RE, attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
import { originalMethods } from './delegation/registered-original.js'
import { assignmentRelay, requiredSelectors } from './assignment-relay.js'

const registrations = new WeakSet()
const id = x => typeof x === 'string' && UUID_RE.test(x)
const digest = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
const token = x => typeof x === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(x)
const actor = x => typeof x === 'string' && AGENT_ID_RE.test(x)
const positive = n => Number.isSafeInteger(n) && n > 0
const hash = values => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const intentFields = ['workflowInstanceId', 'nodeVisitId', 'dispatchIntentId', 'ownerPrincipalId']
const ids = ['domainId', 'definitionId', 'versionId', 'nodeId', 'ownerPrincipalId']
const names = ['installationId', 'profileId', 'targetRef', 'verificationId']
const digests = ['definitionDigest', 'bundleDigest', 'targetDigest']
const numbers = ['profileVersion', 'grantEpoch', 'targetVersion', 'startsAt', 'expiresAt']
const fields = [...ids, ...names, ...digests, ...numbers, 'agentId', 'cli', 'policy', 'transitions']
const targetFields = ['targetRef', 'targetVersion', 'targetDigest']
const installationFields = fields.filter(k => !targetFields.includes(k))
const requiredMethods = ['enroll', 'verify', 'verifyRuntime', 'unrelated', 'event', 'authorize', 'timeValid']

function requireBound(ok) {
  if (!ok) throw Object.assign(new Error('Assignment not verified'), { code: 'ASSIGNMENT_BINDING_UNAVAILABLE' })
}

function pinned(input, keys = fields) {
  requireBound(input && equal(Object.keys(input).sort(), [...keys].sort()))
  const p = structuredClone(input)
  const valid = (group, check) => group.every(k => !keys.includes(k) || check(p[k]))
  requireBound(valid(ids, id) && valid(names, token) && valid(digests, digest)
    && valid(numbers, positive) && p.startsAt < p.expiresAt && p.expiresAt - p.startsAt <= 86_400_000
    && actor(p.agentId) && typeof p.cli === 'string'
    && isAbsolute(p.cli) && Array.isArray(p.transitions) && p.transitions.length > 0
    && p.transitions.every(id) && new Set(p.transitions).size === p.transitions.length)
  p.policy = resolveTrustedNativeToolPolicy(p.policy, p.agentId)
  requireBound(p.policy && requiredSelectors(p.policy.allowedCalls))
  p.transitions = Object.freeze(p.transitions.sort())
  return Object.freeze(p)
}

export function registeredProfile(profile) {
  if (profile !== undefined) requireBound(registrations.has(profile))
  return profile
}

function requireAuthority(authority) {
  for (const name of requiredMethods) {
    requireBound(typeof authority?.[name] === 'function')
  }
}

export function installAssignmentProfile(input, authority) {
  const pin = pinned(input)
  const configDigest = hash(fields.map(k => k === 'policy' ? pin.policy.policyDigest : pin[k]))
  requireAuthority(authority)
  const readers = originalMethods(pin)
  const checked = readers.length ? [...requiredMethods, ...readers].map(k => [k, authority[k]]) : []
  requireBound(checked.every(([, method]) => typeof method === 'function'))
  // Persistent expiry, clock rollback and revocation are checked by the
  // original installation as well as the in-process high water mark.
  let latest = 0
  function live() {
    if (!checked.every(([k, fn]) => authority[k] === fn)) return false
    const at = Date.now()
    if (at < latest || at < pin.startsAt || at >= pin.expiresAt || authority.timeValid(pin, at) !== true) return false
    latest = at
    return true
  }
  const runtime = () => live() && authority.verifyRuntime(pin, configDigest) === true
  requireBound(runtime())
  const stampFor = i => hash([configDigest, ...intentFields.map(k => i[k])])
  function coordinate({ intent, agentId, generation, stateVersion, stamp }) {
    requireBound(agentId === pin.agentId && intent?.ownerPrincipalId === pin.ownerPrincipalId &&
      intentFields.every(k => id(intent[k])) && stampFor(intent) === stamp &&
      positive(generation) && positive(stateVersion))
    return Object.freeze({
      ...Object.fromEntries(intentFields.map(k => [k, intent[k]])), agentId, generation, stateVersion,
      attemptId: attemptIdFor(intent.nodeVisitId, generation), configDigest, stamp,
    })
  }
  const valid = c => live() && authority.verify(pin, c) === true
  const profile = Object.freeze({
    async select(arg) {
      const { intent, agentId, prior, generation } = arg
      // Unrelated traffic must not depend on the lifetime of the pilot.
      if (prior === undefined && authority.unrelated(pin, Object.freeze({ ...intent }), agentId) === true) return null
      const stamp = stampFor(intent), c = coordinate({ ...arg, stamp })
      if (!runtime() || (prior !== undefined && prior !== stamp)) return
      if (await authority.enroll(pin, c, generation === 1 && prior === undefined) !== true) return
      return valid(c) ? stamp : undefined
    },
    current(arg) { return valid(coordinate(arg)) },
    excludes(origin, agentId) {
      return authority.unrelated(pin, Object.freeze({ workflowInstanceId: origin?.workflowInstanceId,
        nodeVisitId: origin?.nodeVisitId }), agentId) === true
    },
    bind(control, request, binding) {
      const c = coordinate(binding)
      const origin = Object.freeze({ kind: 'workflow_execution', workflowInstanceId: c.workflowInstanceId,
        nodeVisitId: c.nodeVisitId, attemptId: c.attemptId })
      requireBound(request.agentId === c.agentId && request.requestId === c.attemptId &&
        equal(control.messageOrigin, origin) && runtime() && valid(c))
      const current = () => valid(c)
      const event = facts => authority.event(pin, c, Object.freeze(facts)) === true
      bindAssignment(control, Object.freeze({
        agentId: pin.agentId, policy: pin.policy, cli: pin.cli, verifyRuntime: runtime, current, origin, stamp: c.stamp,
        observe: (generation, pid) => event({ kind: 'spawn', generation, pid }),
        closed: (generation, pid, code, signal) => event({ kind: 'close', generation, pid, code, signal }),
        begin: (handle, generation) => event({ kind: 'begin', handle, generation }),
        relay: assignmentRelay(pin, c, authority,
          readers.length ? () => runtime() && current() : current, event),
      }))
    },
  })
  registrations.add(profile)
  return profile
}

// CTR-RP-002. One installation and one verification method. No resource
// lookup by task content. The installer owns the existing protected register:
// readTarget must independently join the dispatch, Visit birth and original;
// enroll must compare-and-register the same target + stamp before planning.
// Rebuild the fixed profile from that register, never from a caller's pin.
export function installAssignmentSelector(input, authority) {
  const base = pinned(input, installationFields)
  requireAuthority(authority)
  const methods = ['verifyInstallation', 'readTarget', ...requiredMethods, ...originalMethods(base)]
  const bound = Object.fromEntries(methods.map(k => [k, authority[k]]))
  requireBound(methods.every(k => typeof bound[k] === 'function'))
  const excluded = (dispatch, agentId) => authority.unrelated === bound.unrelated
    && authority.unrelated(base, Object.freeze(dispatch), agentId) === true
  const installationDigest = hash(installationFields.map(k => k === 'policy' ? base.policy.policyDigest : base[k]))
  let latest = 0
  function active() {
    const now = Date.now()
    if (now < latest || now < base.startsAt || now >= base.expiresAt) return false
    latest = now
    return methods.every(k => authority[k] === bound[k])
      && authority.verifyInstallation(base, installationDigest) === true
  }
  requireBound(active())
  function lookup({ intent, generation, stateVersion, agentId }) {
    requireBound(agentId === base.agentId && intent?.ownerPrincipalId === base.ownerPrincipalId
      && intentFields.every(k => id(intent[k])) && positive(generation) && positive(stateVersion))
    return Object.freeze({ installationDigest, agentId, generation, stateVersion,
      ...Object.fromEntries(intentFields.map(k => [k, intent[k]])) })
  }
  function verified(key) {
    requireBound(active())
    const row = structuredClone(authority.readTarget(base, key))
    requireBound(equal(row?.assignment, key) && positive(row.visitCreatedAt)
      && row.visitCreatedAt >= base.startsAt && row.visitCreatedAt <= Date.now()
      && (row.stamp === null || digest(row.stamp)) && typeof row.dispatched === 'boolean'
      && row.target && equal(Object.keys(row.target).sort(), [...targetFields].sort()))
    return row
  }
  function fixed(arg, stamp, planning) {
    const key = lookup(arg)
    const row = verified(key)
    const first = planning && stamp === undefined
    if (first) requireBound(key.generation === 1)
    else requireBound(digest(stamp) && stamp === row.stamp)
    if (planning) requireBound(row.dispatched === (key.generation > 1))
    const target = Object.freeze({ ...row.target })
    const birth = row.visitCreatedAt
    function matches(expected) {
      try {
        const current = verified(key)
        return current.stamp === expected && current.visitCreatedAt === birth && equal(current.target, target)
          && (!planning || current.dispatched === row.dispatched)
      } catch { return false }
    }
    const profile = installAssignmentProfile({ ...base, ...target }, {
      ...Object.fromEntries(originalMethods(base).map(k => [k, bound[k].bind(authority)])),
      unrelated: () => false,
      timeValid: (p, at) => active() && authority.timeValid(p, at) === true,
      verifyRuntime: (p, d) => authority.verifyRuntime(p, d),
      enroll: (p, c, fresh) => matches(row.stamp) && authority.enroll(p, c, fresh),
      verify: (p, c) => matches(c.stamp) && authority.verify(p, c) === true,
      event: (p, c, e) => authority.event(p, c, e),
      authorize: (p, c, a) => authority.authorize(p, c, a),
    })
    return { profile, prior: row.stamp ?? undefined }
  }
  const selector = Object.freeze({
    async select(arg) {
      try {
        const dispatch = Object.fromEntries(intentFields.map(k => [k, arg.intent[k]]))
        if (arg.prior === undefined && excluded(dispatch, arg.agentId)) return null
        const { profile, prior } = fixed(arg, arg.prior, true)
        return await profile.select({ ...arg, prior })
      } catch { return undefined }
    },
    current(arg) {
      try { return digest(arg.stamp) && fixed(arg, arg.stamp, true).profile.current(arg) } catch { return false }
    },
    excludes(origin, agentId) {
      return excluded({ workflowInstanceId: origin?.workflowInstanceId, nodeVisitId: origin?.nodeVisitId }, agentId)
    },
    bind(control, request, arg) {
      fixed(arg, arg.stamp, false).profile.bind(control, request, arg)
    },
  })
  registrations.add(selector)
  return selector
}
