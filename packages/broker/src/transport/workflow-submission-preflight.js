/**
 * A same-turn structural diagnostic for the model's first transition. Only
 * ordinary, successful detail reads supply hints. No new request, command
 * allocation, payload rewriting, authorization or receipt interpretation.
 */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const scalar = value => value === null || ['boolean', 'number', 'string'].includes(typeof value)
const safeField = key => /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(key)
  ? 'submissionPayload field ' + key : 'submissionPayload field'
const hex64 = new Set(['^[a-f0-9]{64}$', '^[0-9a-f]{64}$'])

// Only reason about the service's default, inline vocabulary. Older
// dialects can ignore const or all siblings of a reference. Do not resolve
// references or guess which fields an explicitly declared dialect enforces.
function inlineRule(rule) {
  return object(rule) && !['$schema', '$ref', '$dynamicRef', '$recursiveRef', '$vocabulary']
    .some(keyword => Object.hasOwn(rule, keyword))
}

function fieldIssue(rule, value) {
  if (!inlineRule(rule)) return
  if (Object.hasOwn(rule, 'const') && scalar(rule.const) && value !== rule.const) return 'must match the declared constant'
  if (Array.isArray(rule.enum) && rule.enum.every(scalar) && !rule.enum.includes(value)) return 'must match a declared choice'
  if (['string', 'boolean', 'number'].includes(rule.type) && typeof value !== rule.type) return 'expected ' + rule.type
  if (rule.type === 'integer' && !Number.isInteger(value)) return 'expected integer'
  if (rule.type === 'object' && !object(value)) return 'expected object'
  if (rule.type === 'array' && !Array.isArray(value)) return 'expected array'
  if (typeof value !== 'string') return
  // Never compile or execute patterns from a workflow definition.
  if (hex64.has(rule.pattern) && !/^[a-f0-9]{64}$/.test(value)) {
    return 'expected 64 lowercase hexadecimal characters, got length ' + [...value].length
  }
  if (Number.isSafeInteger(rule.minLength) && [...value].length < rule.minLength) return 'below declared minimum length'
  if (Number.isSafeInteger(rule.maxLength) && [...value].length > rule.maxLength) return 'above declared maximum length'
}

function shapeIssue(schema, payload) {
  if (!inlineRule(schema) || schema.type !== 'object' || !object(schema.properties)) return
  if (!object(payload)) return 'submissionPayload must be an object'
  for (const key of Array.isArray(schema.required) ? schema.required : []) {
    if (typeof key === 'string' && !Object.hasOwn(payload, key)) return safeField(key) + ' is required'
  }
  for (const key of Object.keys(payload)) {
    if (!Object.hasOwn(schema.properties, key)) {
      if (schema.additionalProperties === false && !Object.hasOwn(schema, 'patternProperties')) {
        return 'submissionPayload contains an undeclared field'
      }
      continue
    }
    const issue = fieldIssue(schema.properties[key], payload[key])
    if (issue) return safeField(key) + ': ' + issue
  }
}

function liveOrigin(ctx) {
  // A restricted assignment acquires its one write permit before invoking
  // the gateway. Keep both its read and write paths entirely unchanged.
  if (ctx.sourceRpc?.maySend !== undefined) return
  const origin = ctx.workflowProvenance
  if (origin?.kind === 'workflow_execution' && ctx.sourceTurnExecutionId && ctx.agentId
    && ctx.sourceRpc?.sessionId && ctx.sourceRpc.isCurrent?.() === true) return origin
}

function sameTurn(slot, ctx) {
  return slot.turn === ctx.sourceTurnExecutionId && slot.agent === ctx.agentId
    && slot.process === ctx.sourceRpc.processGeneration && slot.session === ctx.sourceRpc.sessionId
}

function compileHints(detail, origin) {
  if (!detail || detail.current_node_visit_id !== origin.nodeVisitId
    || detail.instance?.workflow_instance_id !== origin.workflowInstanceId
    || !Number.isSafeInteger(detail.instance.workflow_state_version)
    || !Array.isArray(detail.outgoing_transitions)) return
  const schemas = new Map()
  for (const edge of detail.outgoing_transitions) {
    if (typeof edge?.transition_id !== 'string' || schemas.has(edge.transition_id)) return
    schemas.set(edge.transition_id, structuredClone(edge.submission_schema))
  }
  return { version: detail.instance.workflow_state_version, schemas }
}

export function createSubmissionPreflight() {
  // Router carries the same private execution provenance object across this
  // turn's RPCs. No caller-supplied key and no process-wide shape reuse.
  const byExecution = new WeakMap()
  const retired = Object.freeze({})

  async function observe(call, context, invoke) {
    const origin = call?.capabilityId === 'workflow_instance_detail' && call.operation === 'read'
      ? liveOrigin(context) : undefined
    if (!origin || call.args?.workflowInstanceId !== origin.workflowInstanceId
      || byExecution.get(origin) === retired) return invoke(call, context)
    const slot = { turn: context.sourceTurnExecutionId, agent: context.agentId,
      process: context.sourceRpc.processGeneration, session: context.sourceRpc.sessionId }
    byExecution.set(origin, slot)
    const reply = await invoke(call, context)
    if (reply?.ok && byExecution.get(origin) === slot && liveOrigin(context) === origin) {
      slot.hints = compileHints(reply.result?.detail, origin)
    }
    return reply
  }

  function diagnose(context, args) {
    const origin = liveOrigin(context)
    if (!origin) return
    const slot = byExecution.get(origin)
    const hints = slot?.hints
    if (hints && sameTurn(slot, context) && args.workflowInstanceId === origin.workflowInstanceId
      && args.expectedWorkflowStateVersion === hints.version) {
      const issue = shapeIssue(hints.schemas.get(args.transitionDefinitionId), args.submissionPayload)
      if (issue) return issue + '. This invocation sent no transition. Correct using the fresh detail only if no earlier send is possible. Otherwise reconcile the original receipt.'
    }
    // Do not hide a receipt, service refusal or unknown outcome on a repeat
    // invocation, even if an intervening read returns a different schema.
    byExecution.set(origin, retired)
  }

  return { observe, diagnose }
}
