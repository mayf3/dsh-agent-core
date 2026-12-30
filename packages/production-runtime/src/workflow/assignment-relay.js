// CTR-RP-003. Constrain the existing Broker calls, never mint a grant or
// rewrite an operation. Only the installer understands the target resource.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { UUID_RE } from '../../../workflow-execution/src/attempt-identity.js'

const reads = { workflow_instance_detail: 'read', workflow_submission_history: 'list',
  workflow_assistance_read: 'detail' }
const writes = { workflow_assistance_request: 'open', workflow_execute: 'transition' }
const supported = { ...reads, ...writes }
const deny = () => ({ ok: false, error: { code: 'ASSIGNMENT_OPERATION_DENIED' } })
const key = input => createHash('sha256').update(JSON.stringify(input)).digest('hex')

export function requiredSelectors(selectors) {
  return selectors.every(({ toolName, argumentEquals }) =>
    Object.hasOwn(supported, toolName) && same(argumentEquals, { operation: supported[toolName] })) &&
    Object.keys(supported).every(name => selectors.some(s => s.toolName === name))
}

function matches(pin, c, input) {
  const { capabilityId: tool, operation, args } = input
  if (!Object.hasOwn(supported, tool) || operation !== supported[tool] || !args || typeof args !== 'object') return false
  if (tool === 'workflow_assistance_read') {
    return typeof args.assistanceCaseId === 'string' && UUID_RE.test(args.assistanceCaseId)
  }
  if (args.workflowInstanceId !== c.workflowInstanceId) return false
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
    const authorized = () => current() && matches(pin, c, input) && key(input) === action.inputDigest &&
      authority.authorize(pin, c, action) === true
    if ((write && writePending) || !matches(pin, c, input)) {
      record({ kind: 'denied', handle, index, inputDigest: action.inputDigest })
      return deny()
    }
    if (!record({ kind: 'request', ...action })) return deny()
    if (!authorized()) {
      record({ kind: 'refused', ...action })
      return deny()
    }
    if (write) writePending = true
    let reply, sentKey
    const maySend = commandKey => {
      if (!authorized()) return false
      if (!write) return commandKey === undefined
      if (typeof commandKey !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(commandKey)) return false
      if (sentKey !== undefined) return sentKey === commandKey
      if (!record({ kind: 'dispatch', ...action, commandKey })) return false
      sentKey = commandKey
      return authorized()
    }
    try {
      reply = await invoke(maySend)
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
