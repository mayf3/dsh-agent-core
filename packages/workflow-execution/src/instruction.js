/**
 * @agent-core/workflow-execution/src/instruction.js — the execution prompt
 * (WORKFLOW_AGENT_EXECUTION_V1). Pure: deterministic text from explicit ids.
 *
 * The message is the ONLY thing the target agent receives; provenance also
 * rides the trusted messageOrigin sidecar (never model input). The text
 * carries the exact coordinates and the working rules — including the
 * special semantics that acknowledgments are not facts and that a successful
 * workflow_execute.transition receipt is the only business commitment.
 */

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const ATTEMPT_ID_RE = /^wfeat-[0-9a-f]{24}$/

// The reducer has already checked the resume proof. Forward only the
// current requester's case coordinate, never the history or a policy case.
export function instructionCoordinates(attempt) {
  const { workflowInstanceId, nodeVisitId, dispatchIntentId, attemptId, assistanceResume } = attempt
  const input = { workflowInstanceId, nodeVisitId, dispatchIntentId, attemptId }
  if (attempt.retryReason === 'owner_assistance_resolved' && assistanceResume?.ingress === 'assignee') {
    input.resolvedAssistanceCaseId = assistanceResume.assistanceCaseId
  }
  return input
}

/**
 * Build the deterministic execution instruction for one attempt.
 * @param {object} input
 * @param {string} input.workflowInstanceId
 * @param {string} input.nodeVisitId
 * @param {string} input.dispatchIntentId
 * @param {string} input.attemptId - wfeat-* id (ledger minted).
 * @param {string} [input.resolvedAssistanceCaseId] - exact assignee case consumed by this attempt.
 * @returns {string}
 */
export function buildExecutionInstruction({ workflowInstanceId, nodeVisitId, dispatchIntentId, attemptId, resolvedAssistanceCaseId }) {
  for (const [name, value] of Object.entries({ workflowInstanceId, nodeVisitId, dispatchIntentId })) {
    if (typeof value !== 'string' || !UUID_RE.test(value)) {
      throw new TypeError(`workflow-execution: buildExecutionInstruction ${name} must be a UUID string`)
    }
  }
  if (typeof attemptId !== 'string' || !ATTEMPT_ID_RE.test(attemptId)) {
    throw new TypeError('workflow-execution: buildExecutionInstruction attemptId must be a wfeat-* ledger id')
  }
  if (resolvedAssistanceCaseId !== undefined &&
      (typeof resolvedAssistanceCaseId !== 'string' || !UUID_RE.test(resolvedAssistanceCaseId))) {
    throw new TypeError('workflow-execution: invalid resolved Assistance case id')
  }
  return [
    `[workflow-execution attempt ${attemptId}]`,
    `你有一个到期的 Workflow 节点工作：workflowInstanceId=${workflowInstanceId} nodeVisitId=${nodeVisitId} (dispatchIntentId=${dispatchIntentId})。`,
    '执行要求：',
    `1. 用你自己的 Principal 通过 workflow_instance_detail 读取该实例（workflowInstanceId=${workflowInstanceId}）；读取响应根 detail，确认 detail.current_node_visit_id === ${nodeVisitId}。若不一致，说明该 visit 已不是当前节点：停止执行本指令，不得继续执行旧节点。`,
    ...(resolvedAssistanceCaseId === undefined ? [] : [
      `本次续办只对应 assistanceCaseId=${resolvedAssistanceCaseId}。执行前用自己的 workflow_assistance_read 调用 operation="detail" 读取该案。核对返回的案号、workflowInstanceId、nodeVisitId、currentNodeVisitId 与本次一致，且 status 为 RESOLVED。只使用该案 resolution 核对原阻塞和允许范围，不从会话或旧案推断。若读取失败、对应关系不符或原效果未明，停止执行并报告缺口。解案不授予额外权限。`,
    ]),
    '2. 在同一份新读取的 detail 中，按 detail.current_visit 的节点要求完成实际工作（需要上下文就先读 submission 历史/上下文）。当前访问的分派事实是 detail.current_visit.assignee_principal_id；detail.current_visit.assignee_canonical_agent_id 只是可为空的后继身份链路元数据，不能单独据此判断当前操作者不是 assignee。出口上的 detail.outgoing_transitions[].executable_for_actor 仅供参考，不授予权限或保证操作成功；服务端仍是最终授权判断。',
    '详情读取申请 workflow.read。detail.authorized_actions_status=MISSING_EXECUTE_SCOPE 且 authorized_actions=[] 只说明这次读取没有执行范围。提交和求助分别申请 workflow.execute，各自独立鉴权。不得仅凭该读取结果判定自己无权、身份不符、停止工作或发起求助。ACTIONABLE_NOW 只表示当前访次就绪，不保证写入获准。',
    '按已授权的节点要求和工具范围工作。只在确认当前访次、执行身份、业务意图和交付内容后正式提交，禁止用写入试探权限。求助须有可核实的实际阻塞，说明缺口及需要谁补充什么。结果未明时先核实原操作，不得补发或另开案件。',
    '提交前按本次选中出口的 submission_schema 核对 submissionPayload 的必填项、类型及允许字段。additionalProperties=false 时不得夹带未声明字段。不得用旧版本或未交付的结果充抵本次产物。若缺少可验证的必填证据或与授权冲突，按第 5 步报告阻塞。',
    '3. 用 workflow_execute.transition 正式提交：transitionDefinitionId 逐字复制同一次新鲜 detail 的 detail.outgoing_transitions[].transition_id（禁止从旧消息手打、修补或重建 UUID）；expectedWorkflowStateVersion 取同一份 detail.instance.workflow_state_version。transition 成功回执是唯一交账事实。',
    '4. 「收到」「完成了」这类回复不构成开始或完成事实；只有 transition 成功回执算提交。',
    `5. 若实际无法完成（缺权限/缺信息/被阻塞），不要伪造提交，也不要静默结束：走现有的 Workflow Assistance，用你自己的 Principal（必须是该 visit 的 current assignee）调用 workflow_assistance_request 的 operation="open"，workflowInstanceId=${workflowInstanceId}，currentNodeVisitId=detail.current_node_visit_id（当前 visit），expectedWorkflowStateVersion=同一份新鲜 detail.instance.workflow_state_version，request.message 写真实阻塞（缺什么、为什么无法完成）。只有返回 assistanceCaseId 的成功回执才算 case 已开启。若 workflow_assistance_request 未加载或调用失败，按真实缺口报告实际错误，不得捏造 case 或 HUMAN_REQUIRED，不得改用其他写入口或绕过权限。`,
    '6. 若提交遇到 workflow_state_version_conflict，重新读取实例后按上述规则再试一次；其他错误不要重复提交或反复重试，也不要自动重试。若重读发现 detail.current_node_visit_id 已变化，不得继续执行旧节点。',
  ].join('\n')
}
