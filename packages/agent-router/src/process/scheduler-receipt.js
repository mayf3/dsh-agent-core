/** Trusted Scheduler receipt selection; never a message-owned timeout override. */
const deploymentReceiptValues = new WeakMap()
const scheduledBudgets = new WeakMap()

export function bindDeploymentReceipt(deadlines, explicitReceiptMs) {
  deploymentReceiptValues.set(deadlines, explicitReceiptMs)
  return deadlines
}

export function deploymentReceiptFor(deadlines) {
  return deploymentReceiptValues.get(deadlines)
}

/** Called only by the Scheduler bridge after validating its selected Job payload. */
export function createScheduledReceiptBudget(request, { defaultMs, overrideMs }) {
  for (const value of [defaultMs, ...(overrideMs === undefined ? [] : [overrideMs])]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('invalid Scheduler receipt budget')
  }
  const token = Object.freeze({})
  scheduledBudgets.set(token, Object.freeze({
    agentId: request.agentId, sessionId: request.sessionId,
    occurrenceId: request.occurrenceId, runId: request.runId, requestId: request.requestId,
    defaultMs, overrideMs,
  }))
  return token
}

export function scheduledReceiptDeadline(proc, sessionId, opts) {
  const budget = scheduledBudgets.get(opts?.scheduledReceiptBudget)
  if (!budget) return proc.deadlines.promptReceiptTimeoutMs
  const correlation = opts?.callerCorrelation
  if (budget.agentId !== proc.agentId || budget.sessionId !== sessionId
      || ['occurrenceId', 'runId', 'requestId'].some(key => budget[key] !== correlation?.[key])) {
    throw new TypeError('Scheduler receipt budget identity mismatch')
  }
  return budget.overrideMs ?? proc.schedulerDeploymentReceiptMs ?? budget.defaultMs
}

// Private to one Scheduler invocation, including its route attempts.
// No turn secret, job text or command arguments are received back from the child.
const scheduled = new WeakMap()
const byTurn = new WeakMap()
const tag = 'workflow-create/v1'
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const header = new RegExp('^' + tag + ' (' + uuid + ') (' + uuid + ')$')
const reject = () => ({ ok: false, error: { code: 'invalid_arguments', detail: 'Invalid scheduled workflow binding or repeat create.' } })
const coords = ['occurrenceId', 'runId', 'requestId']
// Known state conflicts from the existing workflow command error table.
// A duplicate idempotency key is a lookup problem, not a proven rejection.
const refusedConflicts = new Set([
  'version_not_published', 'assistance_open', 'source_node_terminal', 'definition_version_revoked',
  'workflow_state_version_conflict', 'transition_not_applicable', 'return_policy_exhausted',
  'already_cancelled', 'instance_archived', 'instance_not_terminal', 'already_archived', 'active_activation_exists',
])
function rejected(error) {
  const code = error?.code
  const status = error?.status
  if (['command_still_processing', 'idempotency_conflict', 'mutation_outcome_unknown'].includes(code)) return false
  if (status === 409) return refusedConflicts.has(code)
  if (status === undefined) return code === 'invalid_arguments'
  return Number.isInteger(status) && status >= 400 && status < 500 && ![408, 425, 429].includes(status)
}

// The gateway forwards Svc JSON verbatim. Transport success cannot
// acknowledge a different operation, an incomplete reply or a wrong instance.
const canonicalId = new RegExp('^' + uuid + '$')
const isId = x => typeof x === 'string' && canonicalId.test(x)
const positive = x => Number.isSafeInteger(x) && x > 0 && x <= 2147483647
function acknowledged({ operation, args }, reply) {
  const r = reply?.result
  if (reply?.ok !== true || reply.error != null || !r || typeof r !== 'object' || Array.isArray(r)
    || !isId(r.workflowInstanceId) || !positive(r.workflowStateVersion) || !positive(r.eventSequence)) return false
  if (operation === 'create_instance') {
    return r.workflowStateVersion === 1 && r.eventSequence === 1
      && isId(r.currentContextRevisionId) && isId(r.currentNodeVisitId)
      && r.returnPolicyEscalation == null && r.sourceNodeVisitId == null && r.submissionId == null
  }
  if (r.workflowInstanceId !== args?.workflowInstanceId) return false
  if (operation === 'cancel_instance' || operation === 'archive_instance') return typeof r.replayed === 'boolean'
  if (operation !== 'transition' || !positive(args.expectedWorkflowStateVersion)) return false
  // A limit-reaching RETURN atomically adds an assistance event on the new visit.
  const extra = r.returnPolicyEscalation
  return isId(r.currentContextRevisionId) && isId(r.currentNodeVisitId) && isId(r.sourceNodeVisitId)
    && r.sourceNodeVisitId !== r.currentNodeVisitId && (r.submissionId == null || isId(r.submissionId))
    && (extra == null || (isId(extra.assistanceCaseId) && extra.reason === 'RETURN_POLICY_EXHAUSTED'))
    && r.workflowStateVersion === args.expectedWorkflowStateVersion + (extra == null ? 1 : 2)
}

export function scheduledCommands(req) {
  // Only the first, complete line of the stored job can opt in. Never parse
  // model replies or untrusted tool text, never grant authority from this pin.
  const text = req.message
  const boundary = typeof text === 'string' ? text.indexOf('\n') : -1
  const pin = typeof text === 'string' && text.split(/\s/, 1)[0] === tag
    ? header.exec(text.slice(0, boundary).replace(/\r$/, '')) : undefined
  if (pin !== undefined && (!pin || boundary < 0 || !text.slice(boundary + 1).trim()
    || ![req.agentId, req.sessionId, req.jobId, ...coords.map(k => req[k])].every(x => typeof x === 'string' && x)
    || !/^sha256:[0-9a-f]{64}$/.test(req.payloadHash))) throw new TypeError('Invalid scheduled workflow binding')
  const counters = { toolErrors: 0, attempted: 0, succeeded: 0, rejected: 0, unknown: 0 }
  const token = Object.freeze({})
  const identity = Object.fromEntries(['agentId', 'sessionId', ...coords].map(k => [k, req[k]]))
  let createUsed = false
  let closed = false
  scheduled.set(token, {
    identity,
    noteError() { if (!closed) counters.toolErrors++ },
    async execute(input, send) {
      counters.attempted++
      let request = input
      if (closed) return reject()
      if (pin && input.operation === 'create_instance') {
        const args = input.args
        // Only the explicit placeholder or the exact pinned value may bind.
        // Never silently redirect a concrete call to another version or domain.
        if (createUsed || args?.domainId !== pin[1] ||
          ![pin[2], '@scheduled'].includes(args.definitionVersionId)) {
          counters.rejected++
          return reject()
        }
        createUsed = true // before await, even if the response is lost
        request = { ...input, args: { ...args, definitionVersionId: pin[2] } }
      }
      let result
      try {
        result = await send(request)
        return result
      } finally {
        if (acknowledged(request, result)) counters.succeeded++
        else if (result?.ok === false && result.result == null && rejected(result.error)) counters.rejected++
        else counters.unknown++
      }
    },
  })
  return {
    token, message: pin ? text.slice(boundary + 1) : text,
    finish() {
      closed = true
      scheduled.delete(token)
      if (!pin && !counters.attempted && !counters.toolErrors) return undefined
      const pending = counters.attempted - counters.succeeded - counters.rejected - counters.unknown
      return Object.freeze({ ...counters, unknown: counters.unknown + pending, ...(pin && { launchOnly: true }) })
    },
  }
}

export function scheduledCommandBinder(proc, sessionId, opts) {
  if (opts?.scheduledCommands === undefined) return
  const scope = scheduled.get(opts.scheduledCommands)
  if (!scope || scope.identity.agentId !== proc.agentId || scope.identity.sessionId !== sessionId
    || coords.some(k => scope.identity[k] !== opts.callerCorrelation?.[k])) {
    throw new TypeError('Scheduled command identity mismatch')
  }
  return execution => byTurn.set(execution, scope)
}

// The Router has already scoped, sequenced and deduplicated this session event.
// An error block is a negative observation only. Never parse its prose or
// conflate the tool count with the number of rejected service commands.
export function noteScheduledToolResult(execution, event) {
  const scope = byTurn.get(execution)
  if (!scope || !execution.receiptMessageSeen || execution.laterTurnStartSeen || execution.terminalEvent
    || execution.currentTurnNumber === undefined || execution.currentTurnNumber !== event.data?.turn) return
  const blocks = event.data?.message?.content
  if (Array.isArray(blocks) && blocks.some(b => b?.type === 'tool-result' && b.isError === true)) scope.noteError()
}

export function relayScheduledCommand(proc, execution, input, send) {
  if (input.capabilityId !== 'workflow_execute') return send(input)
  const scope = byTurn.get(execution)
  if (scope) {
    if (execution.settled || execution.unknownMarked || execution.workflowProvenance) return reject()
    return scope.execute(input, send)
  }
  if (!execution && [...(proc.executions?.values() ?? [])].some(e => byTurn.has(e))) return reject()
  return send(input)
}
