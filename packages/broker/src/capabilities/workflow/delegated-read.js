import { COMPLETE_BODY_ID } from '../workflow-definition-read/complete-contract.js'

// Child relay mapping only preserves declared capability errors.
export const delegatedReadError = Object.freeze({
  code: 'authOrObsBoundary', description: 'Workflow read authorization was denied or unavailable.',
})

/** Classify the outer invocation before either a LOCAL or an HTTP read.
 * History aggregators also issue detail reads, then continue on gaps.
 */
export function workflowReadAction(call) {
  const id = call?.capabilityId
  if (call?.operation === 'read') {
    if (id === 'workflow_instance_detail') return id
    if (id === 'workflow_current_task_input' || id === COMPLETE_BODY_ID) return 'fresh-read'
  }
  if (id === 'workflow_submission_history' && call.operation === 'list') return 'fresh-read'
  if (id === 'execution_trace_query' || id === 'execution_history_audit_query') {
    if (call.operation === 'node_history'
      || (call.operation === 'query' && call.args?.root === 'workflow_instance')) return 'fresh-read'
  }
  return undefined
}
