/**
 * AGENT_CORE_AGENT_SESSION_MESSAGING_V1 R4 — exact-allowlist validation of
 * the optional trusted message-source sidecar. The sidecar is a
 * control-plane argument (never model input): every field is allowlisted,
 * the object is frozen (detach) before it travels, malformed metadata is
 * rejected fail-loud, and unknown control fields never forward. Callers
 * that omit the sidecar keep the historical `source:{kind:'user'}`.
 *
 * WORKFLOW_AGENT_EXECUTION_V1 adds exactly ONE second trusted shape — the
 * runtime-owned workflow execution provenance produced by the workflow-
 * execution engine (workflowInstanceId/nodeVisitId/attemptId are UUIDs /
 * ledger-minted ids, never caller claims). Any other kind stays rejected.
 */
export function validateMessageOrigin(controlOpts) {
  if (controlOpts === undefined || controlOpts === null) return undefined
  if (typeof controlOpts !== 'object' || Array.isArray(controlOpts)) {
    throw new TypeError('agent-router: deliver control options must be an object')
  }
  for (const key of Object.keys(controlOpts)) {
    if (key !== 'messageOrigin') {
      throw new TypeError(`agent-router: deliver control option "${key}" is not allowlisted`)
    }
  }
  const origin = controlOpts.messageOrigin
  if (origin === undefined) return undefined
  if (origin === null || typeof origin !== 'object' || Array.isArray(origin)) {
    throw new TypeError('agent-router: messageOrigin must be an object')
  }
  if (origin.kind === 'workflow_execution') {
    const keys = Object.keys(origin)
    if (keys.length !== 4
      || !keys.includes('workflowInstanceId') || !keys.includes('nodeVisitId') || !keys.includes('attemptId')) {
      throw new TypeError('agent-router: workflow_execution messageOrigin must be exactly { kind, workflowInstanceId, nodeVisitId, attemptId }')
    }
    for (const field of ['workflowInstanceId', 'nodeVisitId']) {
      if (typeof origin[field] !== 'string' || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(origin[field])) {
        throw new TypeError(`agent-router: messageOrigin.${field} must be a UUID string`)
      }
    }
    if (typeof origin.attemptId !== 'string' || !/^wfeat-[0-9a-f]{24}$/.test(origin.attemptId)) {
      throw new TypeError('agent-router: messageOrigin.attemptId must be a wfeat-* ledger attempt id')
    }
    return Object.freeze({
      kind: 'workflow_execution',
      workflowInstanceId: origin.workflowInstanceId,
      nodeVisitId: origin.nodeVisitId,
      attemptId: origin.attemptId,
    })
  }
  const originKeys = Object.keys(origin)
  if (originKeys.length !== 3
    || !originKeys.includes('kind') || !originKeys.includes('sourceAgentId') || !originKeys.includes('correlation')) {
    throw new TypeError('agent-router: messageOrigin must be exactly { kind, sourceAgentId, correlation }')
  }
  if (origin.kind !== 'inter_agent') {
    throw new TypeError('agent-router: messageOrigin.kind must be "inter_agent" or "workflow_execution"')
  }
  if (typeof origin.sourceAgentId !== 'string' || !/^agt_[A-Za-z0-9_-]+$/.test(origin.sourceAgentId)) {
    throw new TypeError('agent-router: messageOrigin.sourceAgentId must be an exact agt_* id')
  }
  if (typeof origin.correlation !== 'string' || origin.correlation === '') {
    throw new TypeError('agent-router: messageOrigin.correlation must be a non-empty opaque string')
  }
  return Object.freeze({ kind: origin.kind, sourceAgentId: origin.sourceAgentId, correlation: origin.correlation })
}
