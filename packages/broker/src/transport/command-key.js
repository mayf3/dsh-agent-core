import { createDerivedIdempotencyKey, createIdempotencyKey, TransportBindingError } from './binding.js'

// One command slot per client, activation and generation. Keep the opaque
// attempt ID in the body: same coordinates with a contradictory attempt
// must conflict at the service. No consumer clock, epoch or caller input
// can decide the authenticated client. This is only the runtime operation.
const exhausted = {
  derive: 'sha256-json-array-v1',
  domain: 'workflow.execution.exhausted.v1',
  fields: [
    ['workflowInstanceId', 'uuid'], ['nodeVisitId', 'uuid'],
    ['dispatchIntentId', 'uuid'], ['attemptCount', 'integer'],
  ],
}

// A native receipt read addresses the exact same authenticated slot as creation.
export function exhaustionKey(credential, args) {
  return createDerivedIdempotencyKey(exhausted, credential, args)
}

const commandRoute = Object.freeze({
  create_instance: [1, ''],
  transition: [2, '/{workflowInstanceId}/transitions'],
  cancel_instance: [3, '/{workflowInstanceId}/cancel'],
  archive_instance: [4, '/{workflowInstanceId}/archive'],
})
const generic = {
  derive: 'sha256-json-array-v1', domain: 'workflow.execute.v1',
  fields: [['workflowInstanceId', 'uuid'], ['nodeVisitId', 'uuid'], ['dispatchIntentId', 'uuid'], ['ordinal', 'integer']],
}

// Called only from the parent dispatch branch. Missing coordinates never
// select the legacy random-key path, even on an internal authentication retry.
export async function dispatchedKey(dispatch, manifest, operation, http, clientId) {
  try {
    if (!dispatch.current() || manifest.id !== 'workflow_execute' || http.target !== 'svc-workflow'
      || http.method !== 'POST' || http.idempotencyKey !== true || !Object.hasOwn(commandRoute, operation)
      || manifest.requiredScopes?.length !== 1 || manifest.requiredScopes[0] !== 'workflow.execute') return
    const [ordinal, suffix] = commandRoute[operation]
    if (http.path !== '/internal/v1/workflow-instances' + suffix) return
    const position = await dispatch.position(clientId)
    if (position?.ordinal !== ordinal || !dispatch.current()) return
    return { key: createDerivedIdempotencyKey(generic, { clientId }, position),
      initialGeneration: position.initialGeneration === true }
  } catch { return undefined }
}

export function commandKey(manifestId, operation, http, credential, args, clock, rand) {
  const spec = http.idempotencyKey
  if (spec === undefined || spec === false) return undefined
  if (spec !== true) return createDerivedIdempotencyKey(spec, credential, args)
  if (manifestId === 'workflow_execution_escalation' && operation === 'create'
    && http.target === 'svc-workflow' && http.method === 'POST'
    && args?.reason === 'ATTEMPTS_EXHAUSTED'
    && ['lastAttemptId', 'attemptCount', 'dispatchIntentId'].every(k => Object.hasOwn(args, k))) {
    if (typeof args.lastAttemptId !== 'string' || !args.lastAttemptId.trim()
      || args.attemptCount < 1 || !credential.clientId.trim()) {
      throw new TransportBindingError('incomplete exhaustion identity')
    }
    return exhaustionKey(credential, args)
  }
  // Legacy bodies omit optional evidence. Preserve their existing binding.
  return createIdempotencyKey(manifestId, clock, rand)
}
