---
spec_id: AGENT_CORE_TIMER_ESCALATION_V1
title: Core 侧事件驱动 HR 异常唤醒与不可执行快速反馈
status: proposed
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: NEW
repository: mayf3/dsh-agent-core
authoring_base: 6362486212506e38ec7260794f436f8673abfa19
scope:
  - restricted-hr-escalation-wake-endpoint
  - durable-hr-wake-acceptance
  - execution-unrunnable-fast-feedback
  - bounded-hr-exception-handling
  - legacy-hr-polling-retirement
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_WORKSPACE_SESSION_MODEL_V3
  - AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5
  - AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1
  - AGENT_CORE_WORKFLOW_BROKER_ERROR_PRESERVATION_V1
external_authorities:
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_TIMER_ESCALATION_V1
    revision: 80875d74643c9d2496fc0f908c9f850dd3cabefc
    relation: constrained_by
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_OWNER_FOLLOWUP_V1
    revision: 80875d74643c9d2496fc0f908c9f850dd3cabefc
    relation: constrained_by
supersedes: []
superseded_by: null
owners:
  - mayf3
---

# AGENT_CORE_TIMER_ESCALATION_V1

## 1. 背景与目标

本规格与 `mayf3/svc-workflow` 的 `SVC_WORKFLOW_TIMER_ESCALATION_V1` 配套，规定 Core 侧如何承接来自 `svc-workflow` 的事件驱动 HR 异常唤醒、在命中不可运行 Agent 时快速反馈，并安全淘汰原有的本地 HR Agent 周期轮询机制：

1. **受限 HR 异常唤醒入口**：在 loopback `packages/product-api` 挂载 `POST /workflow-execution/hr-escalation-wakes`，复用既有 `workflowExecutionTokenVerifier` 与可信 Svc 身份核验，落盘持久受理后才返回 HTTP `200`。
2. **不可执行快速上报**：当 `packages/scheduler-router/src/index.js`（`assertRunnable`）或 `packages/production-runtime` 命中 `AGENT_NOT_FOUND` / `AGENT_DISABLED` 时，立即向 `svc-workflow` 的 `POST /internal/v1/workflow-execution/execution-unrunnable` 上报确定性事实。
3. **有界 HR 异常处置与去轮询**：HR Agent 仅在受限异常事件触发时按既有 Broker / Svc 授权与飞书通知通道（`createFeishuDeliver`）执行处置，禁止自行维护本地定时轮询循环或平行状态机。
4. **先证明后编码**：进入 Stage 2 编码前，在 `formal/` 中补齐 HR 异常受理幂等与无重放不变量的 Lean 4 证明并纳入 `formal-proofs` CI。

## 2. 非目标与边界

- 不改变既有 `/workflow-execution/owner-assistance-wakes` 与 `/workflow-execution/owner-assistance-followups` 路径及语义。
- 不允许在 Core 侧重新实现业务 SLA 计时器、续期时钟或伪造 `svc-workflow` 责任状态。
- 不允许从唤醒请求体授予 HR Agent 任何额外权限、绕过 Broker 校验或直接写入数据库。

## 3. 契约规范（`CTR-WTE-001` .. `CTR-WTE-008`）

### CTR-WTE-001 — 受限 HR 异常唤醒入口与鉴权

在 `packages/product-api` 的 loopback 路由中新增 `POST /workflow-execution/hr-escalation-wakes`：
- MUST 复用现有 `workflowExecutionTokenVerifier`，校验 `workflow.execute` scope 及可信 Svc 主体/类型/`clientId` 精确匹配；未授权返回 `401`/`403`，非法方法返回 `405`，带多余 query 参数或非封闭 JSON 载荷返回 `400`。
- 严格校验与 `SVC_WORKFLOW_TIMER_ESCALATION_V1` 一致的封闭请求体字段：`phase = "HR_ESCALATION"`、`workflowInstanceId`、`nodeVisitId`、`ownerPrincipalId`（可为 `null`）、`targetAgentId`（可为 `null`）、`reason`（闭集 `AGENT_NOT_FOUND | AGENT_DISABLED | SLA_EXHAUSTED | OWNER_UNASSIGNED | GOV_ESCALATION`）、`generation`（正整数）、`deadlineAt`（UTC RFC3339）、`requestId`（精确格式 `wfhr-<workflowInstanceId>-<nodeVisitId>-<reason>-<generation>`）。
- 严禁降级到旧的通用聊天/调度路径。

### CTR-WTE-002 — 安装私有目录原子持久受理与防重

Core MUST 在安装私有目录中为 `HR_ESCALATION_WAKE` 维护带版本的原子持久化受理存储（复用 `CTR-OF-005` 的原子排他落盘与 `fsync` 先于 ACK 原则）：
- 落盘并同步成功后才返回 HTTP `200 {"ok":true,"requestId":"<精确requestId>"}`。
- 同键（`requestId`）同主体同体幂等复用已受理记录，不新开 HR 任务；同键异体返回 `409`；存储不可用或损坏返回 `503` 并保留待核记录。
- 禁止用进程内 `Set`/`Map` 替代持久化去重；禁止在受理记录中写入凭据、私密正文或原始模型输出。
- 跨并发与进程重启仅允许一个有效处理者，启动恢复扫描必须接续“已受理未派发”的异常记录。

### CTR-WTE-003 — `scheduler-router` 与运行时不可执行快速反馈

当 `packages/scheduler-router/src/index.js` 的 `createRouterInvoker`（`assertRunnable`）或 `packages/production-runtime` 在执行受管工作流任务时命中确定性 `AGENT_NOT_FOUND` 或 `AGENT_DISABLED`：
- MUST 立即构造带确定性 `idempotencyKey`（绑定 `workflowInstanceId`、`nodeVisitId`、`targetAgentId`、`errorCode`）的结构化载荷，调用 Svc 的 `POST /internal/v1/workflow-execution/execution-unrunnable`。
- 上报失败时仅在有限重试与有界超时（单次 <= 5s）内退避；收到 Svc 明确的 `409`（旧 Visit/终态）立即停止重试并记录对账日志，严禁静默吞掉错误或退化为高频重试循环。

### CTR-WTE-004 — 有界 HR 异常处理与权限围栏

HR Agent 收到已持久受理的 `HR_ESCALATION` 事件后：
- MUST 先通过自身合法授权向 Svc 回读当前实例与 Visit 状态，确认异常仍然有效；若原案已恢复、已终结或 `generation` 已过期，立即停止执行并记为无需处置。
- 仅允许调用已授权的 Broker / Svc 治理或指派能力，单次唤醒受有限步数与最长 5 分钟轮次超时约束，拒绝跨案操作与未授权写操作。
- 严禁通过唤醒正文推断或自授权限。

### CTR-WTE-005 — 非轮询不变量

Core 侧 `packages/scheduler` 与 `packages/scheduler-router` MUST NOT 为 HR Agent 注册或恢复全量扫描所有执行人的周期轮询任务。日常任务推进完全由 `svc-workflow` 的 `EXECUTION_KICK` / `OWNER_ASSISTANCE_WAKE` / `OWNER_FOLLOWUP` 与本规格的 `HR_ESCALATION_WAKE` 事件驱动。

### CTR-WTE-006 — 飞书通知与业务权威分离

若 HR 处置流程通过 `createFeishuDeliver`（`feishu.reply`）向人工或负责人发送异常告警卡片，通知送达结果与业务状态变更加以严格分离记录：通知发送成功不等于异常已解决或任务已完成，不得以卡片送达回执代替 Svc 权威状态读回。

### CTR-WTE-007 — 可观测性与脱敏审计

持久化受理日志、快速反馈记录与 HR 处置结果 MUST 保留 `requestId`、`workflowInstanceId`、`nodeVisitId`、`reason`、`generation` 与脱敏状态摘要，供运维排查与端到端对账；禁止记录 Bearer Token、密钥或未脱敏对话正文。

### CTR-WTE-008 — 三阶段迁移与旧 HR 轮询下线

与 `SVC_WORKFLOW_TIMER_ESCALATION_V1` 第 4 节 `CTR-WTE-008` 同步推进：
1. **Phase 1**：Core 挂载 `/workflow-execution/hr-escalation-wakes` 与快速反馈客户端，默认开关关闭；
2. **Phase 2**：在试点域开启快速反馈与事件驱动 HR 通道，同时禁用该域旧 HR 定时轮询配置；
3. **Phase 3**：全量切换后移除旧 HR 周期轮询作业定义，保留配置级回滚能力。

## 4. 形式化建模前置要求

在 Stage 2 编码前，须在 `formal/workflow-execution/` 新增 Lean 4 证明模块（如 `HrEscalationFence.lean`）并纳入 `.github/workflows/formal-proofs.yml`，机器证明：
1. **受理先于 ACK 与同键防重**：不存在未落盘即返回 `200` 或同键异体被覆写的转移路径。
2. **过期 `generation` 零副作用**：回读状态已终结或 `generation` 落后时，HR 处置状态机只能进入只读停止态。

## 5. 验收矩阵（`ACC-WTE-001` .. `ACC-WTE-006`）

与 `SVC_WORKFLOW_TIMER_ESCALATION_V1` 一一对应，全部使用真实双端代码、真实 loopback HTTP 与隔离私有目录/PG 执行。

| ID | 覆盖契约 | 验收方法 | 环境 | 必需证据 | 预期结果 | 失败条件 |
| --- | --- | --- | --- | --- | --- | --- |
| ACC-WTE-001 | CTR-WTE-001, CTR-WTE-002 | 向 `/workflow-execution/hr-escalation-wakes` 并发发送合法、未授权、错 scope、同键重放、同键异体与磁盘故障请求，并模拟落盘后崩溃重启 | 真实 `product-api` + 隔离私有目录 | HTTP 状态码、持久化文件快照、重启恢复日志与处理次数 | 合法请求仅一次受理并可重启续跑；未授权 401/403、异体 409、存储错 503 | 假 ACK、重复执行、内存去重或凭据落盘 |
| ACC-WTE-002 | CTR-WTE-003 | 在 `scheduler-router` 触发真实 `AGENT_NOT_FOUND` 与 `AGENT_DISABLED`，核查对 Svc `/execution-unrunnable` 的即时上报及 409 止停 | 真实 Core + 真实 Svc + 隔离 PG | 上报请求/响应脱敏日志、Svc Outbox 行与重试次数 | 秒级上报成功，同键幂等，遇 409 立即停止 | 静默吞错、无限重试或未触发 Svc 升级 |
| ACC-WTE-003 | CTR-WTE-004 | HR 收到事件后分别测试有效异常、已恢复实例、过期 `generation` 与越权建议 | 真实双端 + 隔离 HR 通道 | Svc 回读快照、Broker 拒绝日志与 HR 执行记录 | 有效异常在有界步数内合规处置；过期/终态/越权立即停止 | 越权写入、跨案操作或对已恢复案重复处置 |
| ACC-WTE-004 | CTR-WTE-005 | 检查运行期 scheduler 配置与活跃正常任务全程 HR 唤醒计数 | 真实 Core + Svc 隔离域 | 调度器注册清单与全程 HR 入口计数 | 无 HR 全量轮询任务，正常任务期间 HR 唤醒为 0 | 存在隐式 HR 轮询或正常期误唤醒 |
| ACC-WTE-005 | CTR-WTE-006, CTR-WTE-007 | 触发飞书告警投递并核对脱敏审计日志与业务状态分离 | 真实 Core + 隔离通知接收端 | 脱敏审计记录、通知回执与 Svc 状态读回 | 通知送达与业务闭环分别记录，日志零凭据泄露 | 以送达冒充业务解决或日志泄密 |
| ACC-WTE-006 | CTR-WTE-008 | 配合 Svc 完成 Phase 1→2 灰度开启与回滚演练 | 隔离域双端 | 配置快照、切换前后对比与回滚验证 | 关闭旧轮询后异常事件 100% 可达，回滚干净无残留 | 切换断链或回滚失败 |
