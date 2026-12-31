// CTR-RP-003. Constrain the existing Broker calls, never mint a grant or
// rewrite an operation. Only the installer understands the target resource.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { UUID_RE } from '../../../workflow-execution/src/attempt-identity.js'

import { matchesOriginal, originalRelay, originalTool } from './delegation/registered-original.js'

const reads = { workflow_instance_detail: 'read', workflow_submission_history: 'list',
  workflow_assistance_read: 'detail' }
const writes = { workflow_assistance_request: 'open', workflow_execute: 'transition' }
const required = { ...reads, ...writes }
const taskInput = 'workflow_current_task_input'
const supported = { ...required, [taskInput]: 'read', [originalTool]: 'read' }
const deny = id => ({ ok: false, error: { code: id === originalTool ? 'access_denied' : 'ASSIGNMENT_OPERATION_DENIED' } })
const key = input => createHash('sha256').update(JSON.stringify(input)).digest('hex')

export function requiredSelectors(selectors) {
  return selectors.every(({ toolName, argumentEquals }) =>
    Object.hasOwn(supported, toolName) && same(argumentEquals, { operation: supported[toolName] })) &&
    Object.keys(required).every(name => selectors.some(s => s.toolName === name))
}

const tuple = ['workflowInstanceId', 'expectedNodeVisitId', 'expectedWorkflowStateVersion', 'expectedContextRevisionId']
const uuid = s => typeof s === 'string' && UUID_RE.test(s)
const sha = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)

// CTR-CIB-002 allows an unbound discovery read in the general Broker. A
// restricted assignment already has a Visit and may never discover another.
function matchesCurrentInput(pin, c, a) {
  if (!pin.policy.allowedCalls.some(s => s.toolName === taskInput && same(s.argumentEquals, { operation: 'read' }))
    || !tuple.every(k => Object.hasOwn(a, k)) || a.expectedNodeVisitId !== c.nodeVisitId
    || a.expectedWorkflowStateVersion !== c.stateVersion || !uuid(a.expectedContextRevisionId)) return false
  const only = keys => Object.keys(a).every(k => tuple.includes(k) || k === 'view' || keys.includes(k))
  if (!Object.hasOwn(a, 'view') || a.view === 'input') {
    if (!only(['submissionIds'])) return false
    if (!Object.hasOwn(a, 'submissionIds')) return true
    if (typeof a.submissionIds !== 'string') return false
    const ids = a.submissionIds.toLowerCase().split(',')
    return ids.length <= 8 && ids.every(uuid) && new Set(ids).size === ids.length
  }
  return a.view === 'body' && only(['bodyKind', 'bodyId', 'expectedBodySha256', 'offset'])
    && uuid(a.bodyId) && sha(a.expectedBodySha256)
    && (a.bodyKind === 'SUBMISSION_PAYLOAD' || (a.bodyKind === 'CURRENT_DETAIL' && a.bodyId === c.nodeVisitId))
    && (!Object.hasOwn(a, 'offset') || (Number.isSafeInteger(a.offset) && a.offset >= 0))
}

// The installation target is an independently verified original, not the
// serialized task body. Svc checks membership and the current Context; check
// the returned coordinates before releasing any bytes to the original turn.
function boundResult(pin, c, a, result) {
  if (result?.view !== (a.view ?? 'input') || !same(result.binding, {
    workflow_instance_id: c.workflowInstanceId, definition_version_id: pin.versionId,
    node_visit_id: c.nodeVisitId, workflow_state_version: c.stateVersion,
    context_revision_id: a.expectedContextRevisionId,
  })) return false
  if (a.view === 'body') {
    const b = result.body
    return b?.kind === a.bodyKind && b.id === a.bodyId && b.sha256 === a.expectedBodySha256
      && b.offset === (a.offset ?? 0)
  }
  const detail = result.detail_body
  return detail?.kind === 'CURRENT_DETAIL' && detail.id === c.nodeVisitId && sha(detail.sha256)
    && Array.isArray(result.submissions) && result.submissions.every(s =>
      s?.workflow_instance_id === c.workflowInstanceId && uuid(s.submission_id)
      && s.body?.kind === 'SUBMISSION_PAYLOAD' && s.body.id === s.submission_id && sha(s.body.sha256))
}

function matches(pin, c, input) {
  const { capabilityId: tool, operation, args } = input
  if (!Object.hasOwn(supported, tool) || operation !== supported[tool] || !args || typeof args !== 'object') return false
  if (tool === originalTool) return matchesOriginal(pin, args)
  if (tool === 'workflow_assistance_read') {
    return typeof args.assistanceCaseId === 'string' && UUID_RE.test(args.assistanceCaseId)
  }
  if (args.workflowInstanceId !== c.workflowInstanceId) return false
  if (tool === taskInput) return matchesCurrentInput(pin, c, args)
  if (Object.hasOwn(reads, tool)) return true
  if (args.expectedWorkflowStateVersion !== c.stateVersion) return false
  return tool === 'workflow_execute' ? pin.transitions.includes(args.transitionDefinitionId)
    : args.currentNodeVisitId === c.nodeVisitId
}

export function assignmentRelay(pin, c, authority, current, record) {
  let writePending = false, index = 0
  return async (handle, input, invoke) => {
    const { capabilityId, operation } = input
    const action = Object.freeze({ handle, index: ++index, capabilityId, operation, inputDigest: key(input),
      assistanceCaseId: input.args?.assistanceCaseId, transitionDefinitionId: input.args?.transitionDefinitionId })
    const write = Object.hasOwn(writes, capabilityId)
    const reading = capabilityId === taskInput
    const authorized = () => current() && matches(pin, c, input) && key(input) === action.inputDigest &&
      authority.authorize(pin, c, reading
        ? Object.freeze({ ...action, coordinates: Object.freeze({ ...input.args }) }) : action) === true
    if ((write && writePending) || !matches(pin, c, input)) {
      record({ kind: 'denied', handle, index, inputDigest: action.inputDigest })
      return deny(capabilityId)
    }
    if (!record({ kind: 'request', ...action })) return deny(capabilityId)
    if (!authorized()) {
      record({ kind: 'refused', ...action })
      return deny(capabilityId)
    }
    if (capabilityId === originalTool) {
      const result = await originalRelay(pin, c, authority, input.args, authorized, invoke)
      try {
        const tracked = record({ kind: 'reply', ...action, result: result.ok ? 'observed' : 'unknown',
          outputDigest: key(result) })
        return tracked && result.ok && authorized() ? result : deny(capabilityId)
      } catch { return deny(capabilityId) }
    }
    if (write) writePending = true
    let reply, sentKey, readSource
    const maySend = (commandKey, sourceCurrent) => {
      if (!authorized()) return false
      if (!write) {
        if (commandKey !== undefined) return false
        if (reading) {
          if (typeof sourceCurrent !== 'function' || (readSource && readSource !== sourceCurrent)) return false
          readSource = sourceCurrent
        }
        return true
      }
      if (typeof commandKey !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(commandKey)) return false
      if (sentKey !== undefined) return sentKey === commandKey
      if (!record({ kind: 'dispatch', ...action, commandKey })) return false
      sentKey = commandKey
      return authorized()
    }
    try {
      const result = await invoke(maySend)
      if (reading && result?.ok !== false && (result?.ok !== true || readSource?.() !== true || !authorized()
        || !boundResult(pin, c, input.args, result.result))) return deny()
      reply = result
      return reply
    } finally {
      // No output text or tokens are forwarded. A disconnection or a failed
      // publication leaves the original request unresolved, never reissued.
      // A negative Broker envelope includes lost and malformed responses.
      // Even success requires an independent service-side receipt.
      const result = reply?.ok === true && (!write || sentKey) ? 'observed' : 'unknown'
      record({ kind: 'reply', ...action, result, ...(sentKey ? { commandKey: sentKey } : {}),
        outputDigest: reply === undefined ? null : key(reply) })
    }
  }
}
