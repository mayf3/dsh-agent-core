// CTR-RP-002/003. Trusted, installed capabilities travel by reference only.
// No data from an ingress request can manufacture or serialize this seal.
import { isDeepStrictEqual as same } from 'node:util'
import { resolveTrustedNativeToolPolicy } from '../../agent-provisioning/src/trusted-native-tool-policy.js'
import { canonicalRouteIdentity } from './route-chain.js'

const seals = new WeakMap()
const admitted = new WeakSet()
const observed = new WeakSet()
const blocked = () => { throw Object.assign(new Error('Assignment binding unavailable'), { code: 'ASSIGNMENT_BINDING_UNAVAILABLE' }) }

export function bindAssignment(control, scope) {
  if (seals.has(control) || !same(scope.origin, control.messageOrigin) || scope.current() !== true) blocked()
  seals.set(control, scope)
}

export function transferAssignment(control, opts, agentId) {
  const scope = seals.get(control)
  if (!scope) return
  if (agentId !== scope.agentId || !same(scope.origin, opts.messageOrigin)
      || scope.origin.attemptId !== opts.callerCorrelation?.requestId || scope.current() !== true) blocked()
  seals.set(opts, scope)
}

export function acquireAssignment(opts, wanted) {
  const scope = seals.get(opts)
  if (scope) seals.set(wanted, scope)
  return wanted
}

// Never turn an existing, narrower process restriction into a broader one.
export function selectAssignment(wanted, agentId, config) {
  const scope = seals.get(wanted)
  if (!scope) return
  if (agentId !== scope.agentId || scope.current() !== true) blocked()
  const policy = resolveTrustedNativeToolPolicy(scope.policy, agentId)
  if (!policy || (config.nativeToolPolicy && !policy.allowedCalls.every(call =>
    config.nativeToolPolicy.allowedCalls.some(c => c.toolName === call.toolName
      && (!c.argumentEquals || same(c.argumentEquals, call.argumentEquals)))))) blocked()
  const processConfig = { ...config, nativeToolPolicy: policy }
  seals.set(processConfig, scope)
  return {
    ...wanted, processConfig,
    routeIdentity: JSON.stringify([canonicalRouteIdentity(processConfig), scope.stamp, scope.origin.attemptId]),
  }
}

export function attachAssignment(proc, config) {
  const scope = seals.get(config)
  if (!scope) return
  if (proc.agentId !== scope.agentId || seals.has(proc) || !same(proc.nativeToolPolicy, scope.policy)
      || scope.current() !== true) blocked()
  seals.set(proc, scope)
}

export function assignmentCli(proc, fallback) {
  const scope = seals.get(proc)
  if (!scope) return fallback()
  if (scope.current() !== true || scope.verifyRuntime() !== true) blocked()
  return scope.cli
}

export function hasAssignment(object) { return seals.has(object) }

export function assignmentSlotIdle(slot) {
  if (slot === undefined) return true
  const p = slot.processRef
  return slot.state === 'READY' && p?.state === 'READY' && p.exit === undefined &&
    p.turnInFlight === false && p.turnQueueEntries?.length === 0 && p.executions?.size === 0 &&
    p.activeUnknownFences?.size === 0 && !p.deliveryTransportFailed
}

export function observeAssignment(proc, child) {
  const scope = seals.get(proc)
  if (!scope) return
  // Register before initialization, including the native process exit.
  if (observed.has(proc)) return
  if (!Number.isSafeInteger(child?.pid) || child.pid < 1 || scope.current() !== true) blocked()
  const generation = proc.processGeneration, pid = child.pid
  if (scope.observe(generation, pid) !== true) blocked()
  observed.add(proc)
  // The installation sees no process, stream or writer handle.
  child.once('close', (code, signal) => {
    try { scope.closed(generation, pid, code, signal) } catch { /* missing proof never clears */ }
  })
}

export function assertAssignmentPrompt(proc, opts, execution) {
  const scope = seals.get(proc)
  if (!scope && !seals.has(opts)) return
  if (!scope || seals.get(opts) !== scope || !observed.has(proc) || admitted.has(proc) || proc.agentId !== scope.agentId
      || !same(scope.origin, opts?.messageOrigin) || !same(scope.origin, execution.workflowProvenance)
      || opts?.callerCorrelation?.requestId !== scope.origin.attemptId
      || proc.initializeEvidence?.nativeToolPolicy?.policyDigest !== scope.policy.policyDigest
      || scope.current() !== true || scope.begin(execution.handle, proc.processGeneration) !== true) blocked()
  admitted.add(proc)
}

// Gate the actual parent handoff, retaining the original trusted RPC source.
// The recorder has no execute capability. A late or ambiguous call cannot
// mint a second write, even if the transport did not return its reply.
export function invokeAssignment(proc, execution, input, invoke) {
  const scope = seals.get(proc)
  if (!scope) return invoke()
  if (!admitted.has(proc) || !execution || execution.settled === true || execution.unknownMarked
      || proc.state !== 'READY' || proc.exit !== undefined || scope.current() !== true
      || proc.agentId !== scope.agentId || !same(execution.workflowProvenance, scope.origin)) blocked()
  return scope.relay(execution.handle, input, invoke)
}

// One prompt per installation-bound generation. Use the original lifecycle
// and wait for settlement, never substitute an elapsed timeout for exit.
export function retireAssignment(proc) {
  if (!seals.has(proc)) return
  setImmediate(() => {
    if (proc.state !== 'READY' || proc.turnInFlight || proc.turnQueueEntries?.length ||
        proc.executions.size !== 0 || proc.activeUnknownFences?.size) return
    Promise.resolve(proc.shutdown()).catch(() => {})
  })
}
