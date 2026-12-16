---
spec_id: AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1
status: accepted
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: NEW
repository: mayf3/dsh-agent-core
authoring_base: 7a778a2ee8a24c5e09cba26d4b95b3a0e8076e87
scope:
  - existing assistance Broker operations for decision routing and custody
  - restricted supplemental Owner follow-up for an open assistance case
  - independent blocker verification before automatic ordinary resolution
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_WORKSPACE_SESSION_MODEL_V3
  - AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5
  - AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2
  - AGENT_CORE_WORKFLOW_ASSIGNEE_TRANSITION_CAPABILITY_V3
  - AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V2
  - AGENT_CORE_WORKFLOW_GOVERNANCE_CHILD_RETURN_V2
  - AGENT_CORE_WORKFLOW_HUMAN_GATE_PROTOCOL_V1
  - AGENT_CORE_WORKFLOW_BROKER_ERROR_PRESERVATION_V1
external_authorities:
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_ASSISTANCE_DECISION_HANDOFF_V1
    revision: c1f41cab4cdf6ddaf69a4e19cffa4cdc602a03d8
    relation: constrained_by
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_DELEGATION_AND_ESCALATION_AUTHORITY_V1
    revision: c1f41cab4cdf6ddaf69a4e19cffa4cdc602a03d8
    relation: constrained_by
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V3
    revision: c1f41cab4cdf6ddaf69a4e19cffa4cdc602a03d8
    relation: constrained_by
supersedes: []
superseded_by: null
owners:
  - mayf3
---

# AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1

## 1. Goal

让仍开放的求助案在首唤结束或 Owner 更换后，按当前权限重新交到能处理它的 Owner 手中。原阻塞有可验证的修复时合法解案，原效果不明时按期交治理，有确切本人决策时才走现有人工门。

## 2. Scope and non-goals

范围仅含现有 Broker 的三项附加操作、对应错误与读回、首唤指引和目标核对、受限的补充复查及独立复测。排除原业务执行权、通用调度器、通用自主开发或升级、生产启用、历史补写、改动旧巡检、重建信任根或授予新权限。首唤、治理子单回流、补充复查与原单恢复分别计证。

## 3. Authority and dependencies

[受控计划](../reports/owner-followup-20261214/PLAN.md) 记录起草依据。前言所列本仓父项均固定在起草基线。D-008 约束真实会话，WEC V5 的 `CTR-WEC1-005` 与 `CTR-WEC1-008` 继续约束首次投递和原执行恢复。PPR V2、GCR V2、Owner V2、Human Gate、Assignee Transition V3 和 Broker 错误契约各自保持原权限及停止条件。未采用 WEC V6 提案或未授权的读回老化处置。

配对依赖 `mayf3/svc-workflow` 的 `SVC_WORKFLOW_OWNER_FOLLOWUP_V1` 在上述外仓基线尚未生效。第 9 节冻结本方所需接口。实施前 MUST 固定并复核两仓各自已接受、已合入的规格及其提交。起草不授予对方实现或生产操作权。

## 4. Current State

`STATE-OF-001` 记录 2026-12-14T22:49:00+08:00 隔离源码核查。前言所列 Core 基线具有首唤、治理回流及普通解案操作，未提供本规格的持续跟进接口。依据为 `OBS-OF-001` 与 `OBS-OF-002`。

## 5. Observations

同一核查时段、环境和两仓提交，直接比对以下源码。

- `OBS-OF-001` 在 `packages/production-runtime/src/workflow-execution-runtime.js` 的 `wakeDomainOwnerAssistance` 中，普通分支按案号生成键。调用前及异常后均检查 `pending/settled`，未比较该记录的 `snapshot.agentId`。`packages/agent-router/src/reconciliation/query.js` 提供目标 Agent 和调用相关键。
- `OBS-OF-002` 在 `packages/broker/src/capabilities/workflow/assistance.js` 中，读操作为 inbox 和 detail，写操作无分类与接单。`packages/broker/src/transport/http.js` 在每次独立执行时生成普通幂等键。配对 Svc 的 `src/http/handlers/decision_handoff.rs` 和 `src/store/postgres/decision_handoff/{publication_keys,custody}.rs` 分别使用分类发布键与接单请求 UUID，提供当前分类读取。

## 6. Claims and assumptions

`CLM-OF-001` 为 INFERRED。A 的首唤结束、同案移交 B 时，旧键命中可被当成 B 已受理。仅增加工具不会触发新复查。依据 `EVD-OF-001`，无已知相反源码证据。是否曾发生于特定部署未核验。没有假定任一宿主已经可用。

## 7. Evidence relations

`EVD-OF-001` 将 `OBS-OF-001` 与 `OBS-OF-002` 关联至 `CLM-OF-001`，关系为 SUPPORTS。所列提交、函数及环境支持构造控制流反例，实际收件和业务结果仍需隔离执行证据。

## 8. Decisions

裁决权属仓库所有者或获明确授权的维护者。

- `DEC-OF-001` Svc 独占开放案、责任、轮次及截止状态，Core 保留固定首唤，另以当轮目标受理受限任务。拒绝按时钟生成新首唤或给执行人重复派发，两者都无法证明当前 Owner 的处置。
- `DEC-OF-002` 补充任务只有当前 Owner 的预授权窄通道，决策、原操作终止、独立复测和业务提交须分开取证。拒绝按消息文字、最新投影或任意收据字符串放行，避免跨案、越权和重复外部效果。

## 9. Contracts

### CTR-OF-001 — Broker 的分类和接单

`workflow_assistance_read` 在 `workflow.read` 下增加 `decision_routing`，GET `/internal/v1/assistance-cases/{assistanceCaseId}/decision-routing`。`workflow_assistance_action` 在 `workflow.execute` 下增加同名 PUT 和 `custody` PUT，后者在该路径后附 `/{decisionRevision}/custody/{requestId}`。MUST 保持原 Broker 凭据、服务端域角色和可见性判断，拒绝模型提供主体、主机、认证头、幂等头或未声明的参数。不得增加签发证据、指定人选、代答或变更 cohort 的能力。

分类体为 `expectedWorkflowStateVersion`、`expectedDecisionRevision`、`classification`、`evidenceRefs`、`disposition`，仅 `PERSONAL_DECISION` 附 `questionDraft`（`prompt`、`options[{optionId,label,consequence}]`、`recipientDesignationRef`）。其余五类为 `TECHNICAL`、`EFFECT_UNKNOWN`、`THIRD_PARTY_WAIT`、`EXISTING_DECISION`、`UNCLASSIFIED`。版本、非负前修订、证据与处置遵守 Svc 原契约。接单使用正修订和 UUID 请求键，体限 `custodyState=ACCEPTED|WAITING` 及可选 `receiptRef`。操作者必须本人有权且与最新 offer 相符，标签不证明第三方已接手。

### CTR-OF-002 — 原键和不确定结果

仅分类新操作由可信 Broker 以固定版本域、实际凭据 clientId、规范案号、预期工作流版本和前修订的UTF-8 JSON 数组（首项固定为 `workflow_assistance_action.decision_routing.v1`，无空白，版本及修订为数字）派生小写十六进制 SHA-256 发布键。载荷变更不能换键逃避冲突。接单使用原 UUID，自动通道由宿主在发送前固定该键。MUST 对 401 重取凭据、并发、丢回执和重启保留原身份、请求摘要与原键关系，禁止将该策略外推到通用转移或其他写操作。

GET 只读最新分类。MUST 先核当前权限、原案、版本与修订。仅在原提交仍可能是当前修订、完整请求及原操作者均可核且当前证据与预期提交相符时，允许一次原键原体 PUT 对账，核对返回修订、原请求对应的分类内容，或接单的案、修订、责任主体、状态和回执。读回非同次、键冲突、无权、证据空缺、超时或被后续修订覆盖均保留 UNKNOWN，禁止换键重发、降级旧协议、虚构历史 GET 或以最新投影证明某次历史提交。其他自动写结果不明只读精确事实，未证不重发。

### CTR-OF-003 — 业务错误和进度

MUST 在对应 capability 和 operation 声明并透传 `decision_routing_guard_failed`、`t3_escalation_locked`、`managed_routing_not_applicable`、`decision_routing_not_found`、`decision_revision_conflict`、`publication_conflict`、`custody_conflict`、`custody_actor_mismatch`、`custody_evidence_incomplete`、`workflow_state_version_conflict`、`assistance_status_conflict`、`unavailable` 和原转移的 `assistance_open`；其中 PUT `/decision-routing` 还须透传 `assistance_case_not_found`（区别于旧接口的 `assistance_case_not_found_or_not_visible`）、`question_draft_required`、`question_draft_forbidden`、`invalid_question_draft`、`recipient_designation_inactive`、`invalid_decision_revision`、`invalid_source_metadata`、`missing_idempotency_key`、`publication_digest`、`storage_error`，PUT `/custody/{requestId}` 还须透传 `invalid_custody_state`、`invalid_custody_receipt`，保留原状态、可用请求标识及脱敏细节。既有 `workflow_assistance_*` manifest 的 `service_unavailable`、`assistance_already_open` 保持原名不变；`assistance_open` 仅指原转移端点错误码，`unavailable` 按对应下游返回透传。未知码仍按旧契约封闭。工具消费者必须检查业务 `ok`、响应结构、目标和权威读回。外层 `isError=false`、HTTP 成功、回执文本或空对象均不构成成功。遇 `409 assistance_open` 时本跟进链停止普通执行唤醒，只处理原案，不改变旧转移调用的授权及错误语义。

### CTR-OF-004 — 首唤与新的受限投递

首唤仍为 `wfassist-<assistanceCaseId>` 的 `inter_agent` 主会话，`GOVERNANCE_CHILD_REVIEW` 和其键不变。首次命中或投递异常后，只有原键、当前解析的目标 Agent 与 Router 记录可核且 `pending/settled` 才能复用。错人或归属不明 MUST 拒绝假确认，不重命名首唤或重放不明请求。指引要求先读原案和 cohort，受管案据实分类、接单，旧案按原权限处理，按治理绑定或实际排障结果办理。删除“不能解决就转人”的指示。

仅在明确配置配对服务身份和受限 Owner 通道时，在同一 loopback 产品 API 额外注册独立的 `POST /workflow-execution/owner-assistance-followups`。首唤与治理回流继续使用 `/workflow-execution/owner-assistance-wakes`，不接收新 phase。禁止降级到原路径。MUST 经原验证器核验签发方、受众、有效期和 `workflow.execute`，另精确匹配可信配置的 Svc 主体、类型和 clientId。仅接受以下闭合对象，四个 ID 为规范 UUID。

```json
{"phase":"OWNER_FOLLOWUP","workflowInstanceId":"<uuid>","nodeVisitId":"<uuid>","assistanceCaseId":"<uuid>","ownerPrincipalId":"<uuid>","round":1,"reason":"RECHECK"}
```

`round` 为整数 1 至 3，`reason` 限 `RECHECK|OWNER_CHANGED|DEADLINE`。补充键唯一为 `wfassist-followup-<assistanceCaseId>-<ownerPrincipalId>-<round>`。仅已核验并持久受理同一封包后返回 HTTP 200 `{"ok":true,"requestId":"<补充键>"}`。其他情况按原错误封装拒绝，缺配置或不可用为 503，身份错误为 401/403，非法输入为 400，同键异体为 409。旧回复不变。

### CTR-OF-005 — 宿主权限与持久受理

MUST 通过既有 Principal 精确解析确定目标，并从受控安装方预登记的本人通道查验当前 Principal、Agent 与授权的对应关系。poller 只用于解析，信封字段、消息、模型、普通可见性和凭据存在均不能产生委托。通道只用该 Owner 自有身份和授予的 Broker 能力。无真实绑定、身份漂移、停权或不可用则拒绝新受理，已受理项保留可核查失败。不得伪造原执行上下文、开启新会话、绕过既有 Session 规则或继承他人权限。

Core 仅在安装私有目录持久保存有版本的受限投递记录。MUST 原子排他登记，落盘并同步成功后才 ACK。记录封包、目标和服务身份、状态、步骤、精确键/请求摘要及脱敏结果引用。禁止写入凭据、私密正文或原始模型输出。并发及重启只允许一个有效处理者。同键同身份同体仅复用有效受理，不新开任务。空记录、解析失败、冲突或存储不可确认拒绝并保留待核。启动扫描必须接续已受理而尚未写的任务，逐写前先持久记录意图，提交可核后才标明结果。写中崩溃或超时仅按 `CTR-OF-002` 对账，后续轮也必须检查同案未决意图，不可跨轮覆盖。保留去重事实，禁止自动清账、用进程内 Set 替代或将其当业务权威。

### CTR-OF-006 — 有界的当前责任

Svc 按原案创建时间加 15 分钟启动定期复查，间隔 15 分钟，换人可提前，换人不重置预算。第 3 轮或原案创建后 60 分钟达到上限。首次发现已经超期可直接发截止轮。最终轮由 Svc 在原案持久置 `GOV_REQUIRED` 并向有权 Owner 收件箱提供处置入口。Core 不另计时、续期或伪造责任。

受理后及每次写前 MUST 通过本人的 `workflow_assistance_read.detail` 核对当前授权、案、实例、当前访问、`OWNER_PENDING`、`workflowStateVersion`、`requestCommandId`、`decisionCohort` 和 `ownerFollowup`。后者含 `ownerPrincipalId,round,reason,state,deadlineAt,nextCheckAt`，时间为 RFC3339，下一次可为空。读回 `detail.ownerFollowup.round` MUST 接受整数 `0..3`（原案待首查期为 `round=0`，仅作投影展示，不触发补充轮执行）；HTTP 投递请求体与受限执行轮次仍限定为 `1..3`。相同 Owner、轮次、原因的 `PENDING` 或已受理转 `WAITING` 仅在截止前办理普通轮。`DEADLINE` 仅接受匹配的 `GOV_REQUIRED`。缺字段、旧版本、不一致或终态停止自动写，禁止扫 timeline 推断。不得将 M5 分类 cohort 与受管 Owner 工作流身份混淆。

受限宿主每轮最多六次结构化建议，每步限单个同案操作或停止。所有 I/O 必须有有限超时，单轮最长五分钟，超时终止后拒绝迟到建议。可用读为原案、其当前分类和本人收件箱的同案项。写仅限本规格分类、接单、普通 `resolve` 和既有 `escalate_to_human`，每轮每种写至多一次，原键对账另按 `CTR-OF-002`。写前重新核权并比对建议依据的版本和修订，变化即停止。拒绝自由调用、其他案、`workflow_execute`、转派、冒充治理审查及任意 payload 供权。已有 STOP、受管效果描述符、Owner 义务、治理绑定、PPR、GCR 或待核旧写要求专门路径时，保留原路径，禁止本通道降级代办。

### CTR-OF-007 — 分类、截止与本人决定

`MANAGED` 采用最新路由，尚无路由只认明确的 `decision_routing_not_found`。技术性或效果未知的处置引用当前原案和 Svc 的 `requestCommandId`，不得把该求助命令号冒充原业务执行凭证。自动技术解案前须核本案有效技术分类和真实接单主体、状态及回执。`LEGACY`（明确非受管）和 `UNKNOWN`（出生归属不可证）不补录出生，不强塞受管分类。两者仅在原普通解案合法且满足 `CTR-OF-008` 时可自动解案。不得将缺少字段当作明确的 `UNKNOWN`。

本人详情和收件箱可另含同级 `ownerFollowupGap`，包括 `kind=NO_DISPOSITION|DELIVERY_UNKNOWN|AUTHORITY_MISSING|SOURCE_UNVERIFIED` 与 `nextAction=RECONCILE|RESTORE_AUTHORITY|REVIEW_OR_BIND`，仅供定位。截止或操作证据不足时，MUST 将有权 Owner、原案、访问、缺失证据、截止、已知旧操作引用及下一项合法核查与 Svc 原案责任关联。原执行 `evicted`、无记录、效果不明或无外部对账时，禁止普通重放。到期在既有 Owner 收件箱可查并由当前有权方核对历史、依法使用原治理入口或转入有据的本人决策，不再空转相同检查。缺少该权威承接事实须报未闭环。禁止自行创建新的通用治理系统。

自动转人仅允许 `MANAGED` 的当前 `PERSONAL_DECISION`，明确问题、选项后果和当前合法指定接收人，由 Svc 依据独立权威、来源及四类事实重验后提交。Core 无签发、代答、补造或跳过门禁权。`LEGACY` 原有人工规则保留于原路径。`UNKNOWN` 转人不通时保留核对归属的治理项。计时、无人接单、模型能力不足、历史失联本身都不能产生本人专属决定。只有权威读回 `HUMAN_REQUIRED` 才记录已请求本人，人工送达、回答、解案及完成分别记录。

### CTR-OF-008 — 独立复测与原任务恢复

受限通道自动普通 `resolve` 前 MUST 由可信宿主从独立来源复测原失败条件。绑定 `workflowInstanceId,nodeVisitId,assistanceCaseId,ownerPrincipalId,round,requestCommandId,decisionCohort,expectedWorkflowStateVersion,decisionRevision`，无修订时明确标记。另从受信原执行记录核定 `originalOperationRef,attemptRef,termination`。独立复测者须与建议者分离，来源及授权角色由安装方预先绑定，回执必须可核、逐项匹配、`checkedAt ≤ now < expiresAt`、原阻塞已解除，原尝试已终止且有独立无效果或已对账事实。缺配置、过期、任意自报引用、错案、异版本、失联或待核均不能放行。使用前重新检查当前绑定、终止与证据有效性。复测本身不得重放业务效果。

权威解案只解除求助阻塞。仅原有执行通道在其既定恢复门全满足时才可推进，包含适用的 WEC V5 原尝试精确终止与 Svc 恢复证据，禁止将 `evicted` 或 `never_existed` 当成 `settled`。已确认原效果存在时只对账，禁止再次制造相同效果。业务提交须核对真实权威事件、目标访问及交付回执。未取得原目标的独立验收保持未完成，不能用唤醒、分类、接单、解案或恢复可派发代替。

## 10. Acceptance

所有行使用实际代码，记录命令、两端源码及生效规格提交、配置摘要、测试环境、脱敏输入和独立读回。禁止以旧单直接操作、手写成功响应、手工补数据库提交、人工解案或模拟状态机代替端到端验收。故障注入须注明边界。未取得必需事实为 INCONCLUSIVE，不能放行。

| ID | Contracts | Method | Environment | Required evidence | Expected result | Failure condition |
| --- | --- | --- | --- | --- | --- | --- |
| ACC-OF-001 | CTR-OF-001, CTR-OF-002, CTR-OF-003 | 经现有网关分别读写，丢 ACK、重启、替换载荷或修订，切换权限，重放原键 | Core Broker、真实 Svc HTTP 和临时 PG | 两次键及载荷摘要、原操作者、路由及接单提交行、获准读回和错误外层/内层 | 同一提交至多一次，正反例保留 409、422、503 的已知业务码，失权或过时停止 | 新键补写、伪造历史 GET、冒认提交、错误扁平化或外层成功掩盖拒单 |
| ACC-OF-002 | CTR-OF-004, CTR-OF-005 | A 首唤 settled 后换 B，交叉调用旧版和新旧路径，验证错人、未授权调用、同轮并发、落盘前后及写中中断后重启 | 原 Router、真实 API 与隔离私有目录 | 原键目标、服务/Owner 绑定、受理日志、重启读回、执行次数 | B 只有本人轮次可受理，空回执不算受理，已受理未执行可接续，不明写只对账 | 错 ACK、跨人复用、重复执行、遗失已接任务、凭据外泄或旧入口失效 |
| ACC-OF-003 | CTR-OF-003, CTR-OF-005, CTR-OF-006, CTR-OF-007 | 持久发现已送达开放案，换人、旧轮迟到、Owner 兼任执行人、409、治理绑定及 STOP | 真实配对服务、PG、隔离 Owner 通道 | 轮次、截止、收件箱、受限操作和普通唤醒计数 | 只核本案，预算不重置，过期转有权治理，无额外普通重投 | 仅留下本机标签、授权旁路、跨案调用或无限轮询 |
| ACC-OF-004 | CTR-OF-001, CTR-OF-006, CTR-OF-007 | 跑独立的受管本人决策，撤销、错绑、缺一事实及旧案反例 | 实际 Broker、Svc 合法独立来源入口、PG，无真实外发 | 新鲜来源、问题摘要、接收人、升级命令和授权读回 | 正例进入 HUMAN_REQUIRED 且无代答，反例拒绝 | 测试直插签发、自动升级旧案、只凭截止转人或以请求代交付 |
| ACC-OF-005 | CTR-OF-001, CTR-OF-006, CTR-OF-007, CTR-OF-008 | 四个脱敏场景分别跑一受管案、一个无出生但可复测案、两个旧执行已失联案，另测错绑、过期、未终止及自报回执 | 两端真实实现、隔离 PG、受控业务复测与原执行通道 | 原错误和复测原件、Owner 处置、解案事件、恢复准入、原单提交及交付，或治理责任、缺口和零重放计数 | 可核且合法的路径须实际解案并至少一单完成原任务。失联无权威证据的两案截止交治理并保留未完成 | 跳过复测、用第 3 轮算完成、未知重放、所有正常路径仅停在解案或无交付权威 |

## 11. Alternatives and disposition

`ALT-OF-001` 拒绝替换首唤键、重发普通执行、扫描时间线猜命令号和模拟签发人工证据。`DEC-OF-001` 与 `DEC-OF-002` 分别保留现有兼容边界和独立验收。未建立额外轮询或另一份业务状态机。

## 12. Migration, compatibility, and rollback

新增受限通道默认关闭。安装方必须核实独占目标为精确配对版本、受信绑定和隔离回归均通过才可在授权环境启用。切换版本前先停发并排空投递，未决写留待对账。缺少新接口的任一端保持显式不可用，禁止把旧版本响应映射成成功，现有普通读写和首唤仍遵循旧授权。停用时先停止新跟进，保留原案与受理文件，复查在途未知，不触发重派、清账或修改权限。回退后未识别记录保留，恢复兼容版本后按同键和原权限核查。生产另需明确授权。

## 13. Open questions

无待定规范条款、部分替代或未决权威冲突。宿主安装、来源注册、配对合入和隔离验收均需独立证据，此提案不证明其中任何一项已完成。本规格已由仓库所有者 `mayf3` 于 2026-12-16 接受；宿主安装、来源注册、双端合入主干和 Stage 2 隔离验收仍须在实施阶段提供独立证据。
