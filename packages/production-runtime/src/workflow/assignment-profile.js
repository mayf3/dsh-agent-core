// CTR-RP-002. The installer is supplied as a capability by the trusted
// composition, never looked up from a packet, an Agent or shared settings.
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { bindAssignment } from '../../../agent-router/src/assignment-profile.js'
import { resolveTrustedNativeToolPolicy } from '../../../agent-provisioning/src/trusted-native-tool-policy.js'
import { AGENT_ID_RE, UUID_RE, attemptIdFor } from '../../../workflow-execution/src/attempt-identity.js'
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

function requireBound(ok) {
  if (!ok) throw Object.assign(new Error('Assignment not verified'), { code: 'ASSIGNMENT_BINDING_UNAVAILABLE' })
}

function pinned(input) {
  requireBound(input && equal(Object.keys(input).sort(), [...fields].sort()))
  const p = structuredClone(input)
  requireBound(ids.every(k => id(p[k])) && names.every(k => token(p[k])) && digests.every(k => digest(p[k]))
    && numbers.every(k => positive(p[k])) && p.startsAt < p.expiresAt && p.expiresAt - p.startsAt <= 86_400_000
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

export function installAssignmentProfile(input, authority) {
  const pin = pinned(input)
  const configDigest = hash(fields.map(k => k === 'policy' ? pin.policy.policyDigest : pin[k]))
  for (const name of ['enroll', 'verify', 'verifyRuntime', 'unrelated', 'event', 'authorize', 'timeValid']) {
    requireBound(typeof authority?.[name] === 'function')
  }
  // Persistent expiry, clock rollback and revocation are checked by the
  // original installation as well as the in-process high water mark.
  let latest = 0
  function live() {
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
        relay: assignmentRelay(pin, c, authority, current, event),
      }))
    },
  })
  registrations.add(profile)
  return profile
}
