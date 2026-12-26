---
spec_id: AGENT_CORE_WORKFLOW_CHAIN_EVIDENCE_V1
title: 工作流原案、跟进、处置与恢复的 Core 证据投影
status: accepted
accepted_by: "Codex as expressly delegated maintainer"
accepted_at: "2026-12-26T01:22:16.040756+00:00"
accepted_proposal_head: 7f82de4eed28a4b9cb77fd0c819921305b79c7ba
independent_review_sha256: 0097df0d4b597cdd637e467b9cb5b52c2d47e70a1004f903330592d18ebcbb28
acceptance_scope: "Owner-delegated acceptance after independent review. Effective on main only. No deployment or operational authority."
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: NEW
repository: mayf3/dsh-agent-core
authoring_base: ec4ff1733d8c40b735d0b17f7e49eaa1c6386dce
scope:
  - authorized-offline-workflow-evidence-projection
  - cross-repository-attribution-and-conformance
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_WORKSPACE_SESSION_MODEL_V3
  - AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5
  - AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2
  - AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V2
  - AGENT_CORE_WORKFLOW_GOVERNANCE_CHILD_RETURN_V2
  - AGENT_CORE_WORKFLOW_HUMAN_GATE_PROTOCOL_V1
  - AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1
external_authorities:
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_OWNER_FOLLOWUP_V1
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: interoperates_with
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_ASSISTANCE_DECISION_HANDOFF_V1
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: constrained_by
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_DELEGATION_AND_ESCALATION_AUTHORITY_V1
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: constrained_by
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_EXECUTION_CONTROL_V3
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: depends_on
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V3
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: constrained_by
supersedes: []
superseded_by: null
owners:
  - mayf3
---

# Core 如何证明一张求助单走到了哪一步

**配套验收规范 · 合入主线生效 · 无生产授权。** 目标仓库为 `mayf3/dsh-agent-core`，规范路径为 `docs/specs/AGENT_CORE_WORKFLOW_CHAIN_EVIDENCE_V1.md`。仅在本规范进入实施基线且有相应任务授权后，可实现下述只读投影。

## 1. Goal

对每个开放责任，指出原始失败、实际接收者、当前有权处置者、尚缺哪张回执和最后一项已验证的效果。对每次恢复，说明它由哪一次合法解案授权、消耗了哪一个机会、有没有重新执行效果不明的原操作。验收人必须能从原始来源独立复算。

## 2. Scope and non-goals

新增一项独立决定，规定 Core 如何把授权取得的跨仓事实归属于同案、同轮、同次操作，并判定各项结论的证据是否充分。其产物只供离线验收和调查。保留既有投递、原案、授权、预算、超时、数据保存及读回制度。禁止借此增加线上端点、扩展封闭消息、引入第二个消费账本、调度器或业务状态机、改变 HR 或审批权限。既有功能与合同不符的修复另按已有 authority 路由。

## 3. Authority and dependencies

Core 和 Svc 的提交分别固定在前言的 authoring_base 与 external_authorities。以下定位均相对上述提交。两仓各自拥有各自的行为。

| 约束 | 适用范围 |
|---|---|
| Core 产品架构 §3–5、D-008 | Router、Agent 身份和 Session 归 Core，外部业务事实归业务方。消息不转授执行人身份。 |
| Core Owner Followup V1，下称 OF，CTR-OF-001 至 008 | 覆盖分类、接单、补充复核、期限、原键核对与独立复测。Svc 同名规格中的 CTR-OF 编号单独解释。 |
| Core Owner Obligation V2、Governance Child Return V2、PPR V2 | 受管工作流、治理回流、STOP、原始执行首次准入和未决效果各有专用入口。 |
| Core Human Gate V1，下称 HG，CTR-HG-001 至 008，以及 Svc ADH V1、M5B V1 | 显式转人、独立来源、验证、解案及其关联。Svc Product V17 的 CTR-P14-003 和 Architecture v0.4.11 的 CTR-A48-004 约束其发布事务。 |
| Core Execution Control V5，下称 WEC，CTR-WEC1-004/005/008、CTR-WEC4-009/010、CTR-WEC5-011 至 013，以及 Svc Execution Control V3 的 CTR-SWEC-010 | 既有自动预算、原尝试恢复、拒绝责任与同一凭证的一次消费。 |

**权威界线。** HG 文件头 L4–28 记录 2026-11-09 的接受、复核及权限，正文 L53–56、L446–463 仍有提案期用语，且其外部依赖并未由 Core 自行验收。以正式接受记录限定的消费约束评估，保留这处生命周期文字不一致，提交仓库维护者核清。不得据此放宽受控入口。Core WEC V6、Svc Execution Control V4、双方 Timer Escalation V1 的头部仍为 proposed。HR 只作为可观测旁路分析。该提案不为它们授权。

## 4. Current State

`STATE-CORE-001` 记录 2026-12-26 00:51–00:52 UTC 在本机两个 Git 快照观察到的静态接口和模型。依据为下列五组源码观察。实际启用的分支、送达量和业务结束数均待独立核实。

## 5. Observations

以 `git show <前言提交>:<路径>` 和符号引用检索复核。Core 路径中 `W/` 表示 `packages/production-runtime/src/workflow/`，`A/` 表示 `packages/product-api/src/`。各行沿用第 4 节环境和时间。

| ID | 代码与直接观察 |
|---|---|
| OBS-CORE-001 | Core `A/index.js:409–440` 的分发包含首唤和 HR，`A/workflow-execution-routes.js:274–295` 在首唤接收 OWNER_FOLLOWUP。Svc `src/forum_sync.rs:372–377,1924` 使用首唤地址。 |
| OBS-CORE-002 | Core `W/capability-runtime.js:31–68` 处理配对开关与身份，`packages/production-runtime/src/workflow-execution-runtime.js:159–199` 按 ownerChannels 分支选择受理或 Router 直投。直投 `W/owner-assistance-followup.js:559–612` 可在原键目标命中后返回本次摘要。摘要含 reason，键不含该字段，见 `W/owner-assistance-followup-contract.js:108–125`。 |
| OBS-CORE-003 | Core `W/owner-assistance-followup-contract.js:230–233` 的截止校验要求外层 status 和内层 state 均为 GOV_REQUIRED。调用见 `W/owner-assistance-followup-runner.js:595`。Svc `src/domain/workflow_instance/assistance.rs:11–35` 的 Case 只有四态，`src/store/postgres/workflow_instance_repository/assistance_transaction/query.rs:20–40,472–492` 将 ownerFollowup 独立投影。 |
| OBS-CORE-004 | Core `A/hr-escalation-wakes.js:27–30,66–67,286–307` 的键基于实例、Visit、原因、代次。载荷不含 Case。默认处理 `W/hr-escalation-deliver.js:95–166` 向 HR Agent 投递。Svc `src/store/postgres/decision_handoff.rs:125–133,173–183,206–214` 的三个对象分别缺少 HG-005 的部分版本、主体、原案或序列字段。例如首对象使用 escalatedAt，缺少 escalationEventSequence 和 workflowStateVersion。 |
| OBS-CORE-005 | Core `formal/owner_followup/DispositionGate.lean:139–177,203–208` 在有缺口或到期时拒绝普通自动升级，读回模型将若干证明抽象为布尔量。外部交接模型 `OwnerPendingLiveness.lean`，SHA-256 `a4bbaf9aacf8e8383b5da5831363cf5623daabf49b7820528d8c24e1f53f3df4`，L120–148 将到期映射到转人，L209–236 以卡片处置推进任务。 |

## 6. Claims and assumptions

| ID | 判定与边界 |
|---|---|
| CLM-CORE-001 | **SUPPORTED，合同与实现漂移。** 双方 OF 接受了独立跟进地址。现在两端复用同一旧地址，即使互通也不能满足原合同。截止校验会拒绝合法的双层状态，是否运行该 runner 另验。 |
| CLM-CORE-002 | **INFERRED，可构造的反例。** 直投分支先受理 RECHECK，再给相同案、人、轮提交不同原因。若 Router 原记录仍可复用，该分支没有从旧记录核对封包摘要的证据。不能把新摘要回显认作原封包防重。 |
| CLM-CORE-003 | **SUPPORTED，语义冲突。** 把到期直接映射到转人，与 OF-007 和 HG-001 冲突。将统一返工上界用于拒绝新合法解案，也改变 WEC V5 L724–733 明示的授权语义。冲突来自拟议方案与已接受约束，未见两仓 OF 在这两点作出相反裁决。 |
| CLM-CORE-004 | **SUPPORTED，证据缺口。** HR 受理不能推出某案已转人。仅凭当前 Svc 三个对象不能复原 HG-005 的全部封闭条件。现有模型中的 proof 布尔量需要对应的来源见证。 |

## 7. Evidence relations

证据均以第 4–5 节的版本、时间、方法和文件位置为准。静态读取只支持相应断言，不能代替故障注入或运行验收。

| ID | 来源 → 目标 | 关系与局限 |
|---|---|---|
| EVD-CORE-001 | OBS-CORE-001、003 → CLM-CORE-001 | SUPPORTS。对照 Core OF-004/006 与 Svc OF-005/007，限定分发和状态类型。 |
| EVD-CORE-002 | OBS-CORE-002 → CLM-CORE-002 | SUPPORTS。以走直投且原记录存在为条件，须做 ACC-CORE-002。 |
| EVD-CORE-003 | OBS-CORE-005 → CLM-CORE-003 | SUPPORTS。对照第 3 节接受条款，外部模型没有产品效力。 |
| EVD-CORE-004 | OBS-CORE-004、005 → CLM-CORE-004 | SUPPORTS。限所列消息与对象，保留另有受权来源的可能。 |

## 8. Decisions

本次接受只覆盖以下两项证据投影决定。

- **DEC-CORE-001** 按事实来源和因果关联输出相互独立的结论。拒绝用单一进度级别推导前后步骤，以免将消息受理解释成责任接手或交付。
- **DEC-CORE-002** 每项正结论均提供可独立回查的精确见证。重复采集相同证据保持结果不变。证据遗漏或相互冲突时保留缺口，禁止报告产生控制效果。

## 9. Contracts

下文 MUST 约束的是 Core 证据投影器对结论的判定。业务动作的授权与失败语义逐项沿用第 3 节原权威。

### CTR-CORE-001 — 坐标与事实边界

投影器 MUST 只接收现有权限范围内的脱敏事实。每份报告绑定 `schemaVersion=1,runId,environment,coreCommit,svcCommit,scope,cut,sourceCoverage`。scope 固定可核验域、时间窗、操作种类和预期对象集来源。全链验收必须有非空原案基准集和正控。案件、跟进轮次、业务尝试与问题修订分别列出分母，不能按消息条数代替。cut 记录各来源独立的版本、序列上界或快照引用，禁止用跨机时间戳建立全序。sourceCoverage 对每一来源记录范围、页尾、缺口及完整性依据。

每条事件记录 `source,sourceRef,kind,observedAt,subject,parents,proofRefs`。sourceRef 是该来源的不可变定位，parents 是可核查的前序引用。时间采用 UTC RFC3339。结构化事件只在报告内使用，禁止向原封闭协议追加字段。

| subject | 绑定与辨识 |
|---|---|
| 案件 R | `(domainId,workflowInstanceId,nodeVisitId,assistanceCaseId)`，全部 UUID。请求另绑 requestCommandId 与原 Event。消息未带域时从受权原案核回，禁止靠 Visit 相同推断。 |
| 跟进 F | `(R,domainOwnerPrincipalId,eligibilityEpoch,round)`，附 reason、deadlineAt、原封包摘要与服务主体。任命变更、当前资格 eligibilityEpoch、见证授权 authorityEpoch 分开记录。代次由可信绑定或其原子核验回执证明，不从 HTTP 正文补造。 |
| 本人问题 | `questionId=escalationEventId`，与 R 共同构成完整问题键 Q=(R,escalationEventId)，另绑 sourceRevision、指定人和 designationEpoch。分类 decisionRevision、问题 sourceRevision 与 workflowStateVersion 分列，禁止互换。 |
| 原始执行 | `(workflowInstanceId,nodeVisitId,dispatchIntentId,assigneePrincipalId,attemptId,requestId,generation)`，原执行 requestId=attemptId，另记 baseline、originalOperationRef、attemptRef。执行代次、Router 进程代次与授权 epoch 分列。 |
| HR 异常 | `(workflowInstanceId,nodeVisitId,reason,generation)`，保留实际 requestId 与摘要。缺 Case 关联时只归到异常，不编造 R。 |

证据缺字段给出缺失项，原始事实仍可独立存在。不得用空串、默认版本或请求回显凑齐坐标。

### CTR-CORE-002 — 首唤和补充跟进的受理

投影器 MUST 分开记录 `INITIAL_WAKE, FOLLOWUP_ACCEPTED, FOLLOWUP_PROCESSED, GOVERNANCE_CHILD_REVIEW`。初始键为 `wfassist-<caseId>`。普通首唤检查 inter_agent、当前目标、canonical main 和确切 Router 受理记录。已选受管 INTAKE 时遵守 WEC4-009 的专用工作流，禁止同时认可裸消息为第二次办理。

跟进只认 OF-004 的独立 `POST /workflow-execution/owner-assistance-followups`，原封包 {phase,workflowInstanceId,nodeVisitId,assistanceCaseId,ownerPrincipalId,round,reason} 与服务身份逐项核验。其键为 `wfassist-followup-<caseId>-<ownerPrincipalId>-<round>`。认证、受限 Owner 绑定、相同主体同键同体、排他落盘及同步在 ACK 之前均有证据，才能判受理合规。200 与精确 requestId 只证明对端声称受理。业务拒绝、未执行和执行中断另列。异体 409、缺配置或存储不可确认 503、身份错误 401/403、非法输入 400，各按原协议记录。并发重复原件只认一次受理。发生受理后写中断，须查同案持久写意图及原回执，后轮不得覆盖未知前轮。

### CTR-CORE-003 — 跟进判定和责任连续性

MUST 同时核 R、原命令、当前 Visit、Owner 及资格代次、版本和授权读回。同一 Owner 有效代次下的普通复核最早在上轮 ACK 后 15 分钟。Owner 更换可提前，旧 ACK 不转移，硬截止无需等 ACK。复核 WAITING 与业务处置等待分列。普通轮只接受 Case=OWNER_PENDING、责任为 PENDING 或 WAITING、同轮同人同原因且未到期。投影轮 0 不执行。截止轮是 Case=OWNER_PENDING、责任为 GOV_REQUIRED、reason=DEADLINE、nextCheckAt=null。不得要求 Case 出现第五态。受管 Owner、治理绑定、待 REVIEW、STOP 和专属 effect 保留原分支。M5 分类资格与受管工作流身份分别判定。

按 Svc 原 t+15 分钟起查、第 3 轮或 t+60 分钟先到即交接，已超期可首轮直接截止。Svc 投递重试与责任轮次分计，最多三次尝试，后两次间隔下界分别为 15 秒和 60 秒。Core 每轮最多六次结构化建议、每类写至多一次、最长五分钟，原键对账按 OF-002 另计。迟到 ACK、换人再换回、失权、旧修订不得恢复旧轮资格。发生 `409 assistance_open` 时跟进只处理原案。

必须区分到期、收件箱可发现、接单和已处置。GOV_REQUIRED 仅说明责任到期，仍需核实当前权利人、原案入口、缺口与下一可执行核查。没有合法负责人则保留 AUTHORITY_MISSING。终止普通复查不终止原责任。接手须有同案同修订的真实 ACCEPTED 或原合同承认的接纳回执。WAITING 须有责任人与释放条件，单独列为等待。

### CTR-CORE-004 — 原效果和自动解案

MUST 将执行终止和外部效果分为两项。后者只凭原操作权威判为已发生、已证明未发生、已核对或未知。原操作、原尝试、请求求助的命令号分别绑定。丢回执、evicted、普通 404、无日志或进程终止均不足以证明未发生。未决原业务效果只能按原键读回，禁止换键重做或借新轮绕过。分类和接单仅有 OF-002 明确的有条件一次原键原体 PUT 对账例外，禁止将其外推到 resolve、升级或原业务。

对受限通道的普通自动 resolve，MUST 验 OF-008 的独立复测来源、原失败已消除、建议者与复测者分离、全量绑定、`checkedAt ≤ now < expiresAt`、使用前重核、原尝试已终止且无效果或已对账。MANAGED 另验有效 TECHNICAL、真实接单、回执与最新修订。LEGACY 和明确 UNKNOWN 仍需原普通解案合法，缺 cohort 字段不能据此归类。已确认效果不得重复制造。独立复测不等于 Svc 已提交 resolve。

首次未准入恢复单独按 PPR-003 取证。须证明原 writer 在所有路径的发送前持久意图约束、完整重放无投递记录、确切 Router 关联从未调用、无执行和已派工具、原七元组与基线不变，才能归为同一 attempt 的首次准入。它不能用于已发生投递的原尝试。

### CTR-CORE-005 — 转人、答复和合法解案

MUST 独立判定 `HUMAN_REQUESTED, NOTIFICATION_DELIVERED, ANSWER_VERIFIED, CASE_RESOLVED, RESOLVED_FROM_ANSWER`。适用于普通自动跟进的转人资格仅来自 MANAGED 的有效 PERSONAL_DECISION、问题及后果、合法指定、Svc 核验的独立来源与实际受保护升级写。计时、HR 接收、Owner 失联与普通技术问题都不产生该资格。保留已有合法旧案的独立处置。

按 HG-005 原封闭对象分别核显式升级、验证和解案关联。每项均核 R、Q、适用修订及真实身份。通知另验渠道送达。答复核原消息、渠道、实名验证、指定关系和唯一胜出语义。拒绝同样占用修订，不能当同意。独立合法解案可单列 CASE_RESOLVED。有 verificationReceiptId 到同 Q、同一 resolver、原 resolutionCommandId 与 resolutionEventId 的权威关联才认因果。受管 REVIEW 还须真实 STARTED effect、原 slot、授权、CAS 及成功回执，无法证明则保留未决。原 24 小时从升级时刻起算，已验证答复、已读、重启和换版均不重置。逾期未解需核 Svc 的持久提醒责任，不能从到期推定解案。

### CTR-CORE-006 — 一次恢复的精确凭证

MUST 单列 `RESUME_EVIDENCE, RESUME_PLANNED, DELIVERY_STARTED, ROUTER_ADMITTED, BUSINESS_ACCEPTED`。按 WEC1-008，最新前驱必须已知投递、终态 NEEDS_REVIEW/run_ended_no_submission 且 Router 新鲜核验为 settled。原始 baseline 为前驱落盘的 preDeliveryWorkflowStateVersion。用原 intent、前驱 ID 和 baseline 查 Svc 的 owner-assistance-resume-evidence，核相同 ACTIVE 身份、当前非终态 Visit、无开放案、assignee、原请求与解案、当前版本 v。必须有

`baseline < requestEventSequence < resolutionEventSequence ≤ v = prePlanVersion = finalValidatedVersion`。

DTO 的 ownerPrincipalId 指 activation 的 assignee。普通入口核 requester=assignee 及 reason、lastAttemptId 均为 null。策略入口核原始持久 lastAttemptId 等于前驱、原因是 ATTEMPTS_EXHAUSTED 或 STALE_LOOP_EXHAUSTED。RTH 拒绝责任不得充当恢复凭证。真人关联恢复还须 HG-006 对应的原关联证据。

WEC4-010 的锁内快照、锁外两项采集、重获同锁回放并终检、单次持久 attempt_planned 缺一不可。原账本的同一追加同时生成 N+1 和消费一次许可。变更或不明时本次零计划、零消费、零投递。不得据本地锁宣称跨库原子性。计划后未记 delivery_started 的崩溃只按 WEC1-008 的同 attempt 恢复例外查验，须正面 never_existed、无归属执行痕迹、相同 ACTIVE 身份及基线、新鲜 Principal 解析与发送前持久意图。已有 delivery_started 不走此例外。

授权只消费一次，自动预算不重置。恢复后再无提交，下一代必须有新基线之后的新案和授权。业务验收须另核真实目标、提交与独立交付回执。

### CTR-CORE-007 — HR 旁路及协议降级

MUST 将 HR 的 `REQUESTED, ACCEPTED, ROUTER_ADMITTED, HANDLED` 分开。对实际观察到的 `wfhr-<instance>-<visit>-<reason>-<generation>`，分别查原请求、持久受理、实际目标回执与授权处理结果。缺失当前 Visit、代次或权威状态只保留已知事实。HR 通知、飞书送达不得替代有权处置、本人卡、答复或恢复。Timer 仍为提案时只报告实测事实与权限缺口，不颁发 Timer 实施合规结论。

缺少配对接口、封闭对象、配置或原始证据时显式报告缺项。不得以旧路径、论坛、聊天、代理代签、另一种令牌、空缓存或臆造字段补齐。保留原业务错误码与所属调用方向，分开诊断 Svc 入站、Svc→Core 和 Personal→Svc。

### CTR-CORE-008 — 可复算性与证据缺口

MUST 对每项结论输出 `subject,claim,verdict,witnessRefs,missing,conflicts,cut`。verdict 取 PROVEN、REFUTED 或 UNKNOWN。反证和正证并存时标明冲突且保持 UNKNOWN，若已有两笔唯一键下的不同有效受理，则“至多一次”本身已被反驳。重复采集同一 sourceRef、同一内容幂等。不同来源引用不得仅凭内容相同合并。旧快照只支持当时的历史命题。未覆盖的页、无权读取、缺失来源或乱序未收齐均不能被当作零条。断言某范围内零次或至多一次须有该范围完整覆盖或相应可核的强制唯一性依据。

独立复核者须能在同等授权下从脱敏原始引用重算。报告不含凭据、正文、原始模型输出或可直接使用的验证材料。禁止回写业务、消费许可、删除原证据或自动下发命令。

**命题局部性。** 每个 claim 先固定主体、原生事实种类、来源集合、授权范围与 cut。取 E 中由原始键、直接父引用、既定的完整性清单和共享授权依赖递归确定的最小闭包 E_p。闭包规则在判定前锁定，不得按期望结论删证。共享依赖的冲突传到所有使用者，无关案件的冲突不得污染本案。无法证明依赖完整或同一不可变引用对应不相容的值时，相应正命题保持 UNKNOWN。已核独立反证可以推翻全称命题，不要求读完与反证无关的页。两份镜像若指同一原生受理，只能算一次；原生身份不明不得按条数推双受理。必须保留原报告披露边界。并行 Trace 提案不在生效依赖中，不授予额外读取权限。

**形式化义务。** 以下 E 限于上述 E_p，π 为投影，⊔ 为按来源与不可变引用合并且保留冲突，T 为对应真实执行的所有可行补全。要求对任意可实现的 E 证明以下性质，真实实现精化均待证。抽象层证明不能替代实际实现的精化检查。

1. `π(E ⊔ E)=π(E)`，同一命题依赖闭包、同一 cut 下任意采集次序给出相同结论。
2. 对可信且一致的证据，要求 `PROVEN(p) ⇒ T(E) ≠ ∅ ∧ ∀τ∈T(E), p(τ)`，对于 REFUTED 则将 p 换成其否定。补全允许实现偏离规范，禁止把待验不变量作为输入假设。若存在结论相反的两种补全，且观察不能排除其中任何一种，则 p 必须是 UNKNOWN。冲突或无可行补全时禁止空真。
3. 相同 resolve 的关联计划数至多一。证明需落到原账本拒绝重用 Case、前驱和代次的条件。给定有限个不同合法授权 U，归因于这些授权的恢复计划数至多为 |U|。不假设所有未来授权有限。
4. 仅在来源最终可读、范围固定且采集公平、有效见证最终齐备的前提下，证明稳定事实最终可判。永久缺证时只承诺明确指出缺口，不能保证本人回答或业务完成。

## 10. Acceptance

以下是待执行的验收定义。各项使用同一组隔离基线与候选，固定精确版本、迁移、时钟、授权主体和操作范围。注入故障须位于注明的实际边界，禁止直写业务表伪造成功。每次保存运行命令、退出码、脱敏回执、权威前后读回及独立复算结果。正控未真的到达目标时不能用负例的零计数通过。缺必需证据为 INCONCLUSIVE。

| ID | Contracts | Method | Environment | Required evidence | Expected result | Failure condition |
|---|---|---|---|---|---|---|
| ACC-CORE-001 | CTR-CORE-001, CTR-CORE-008 | 同 Visit 依次产生两案，交错两域、两修订和迟到读取，打乱采集顺序 | 隔离 Svc/PG、Core 原账本 | 原事件序列、授权范围、两份 cut 与引用清单 | 各案、修订和代次独立，同 cut 重算一致 | 串案、以时间补证或改变结论 |
| ACC-CORE-002 | CTR-CORE-002, CTR-CORE-007 | 首唤后换人，旧路径提交新 phase，同轮同键并发，改 reason，分别注入 401、缺少配对配置，受理落盘前后中断并重启 | 真实 loopback API、Router、受限通道与独立私有目录 | 请求摘要、目标、持久顺序、ACK 和进程恢复读回 | 逐条比较离线投影与原账判定。独立路径仅一次持久受理，异体 409、旧路拒绝新 phase、失配不得成功 | 直投冒充持久处理、错人复用、先 ACK 后落盘 |
| ACC-CORE-003 | CTR-CORE-003 | 第 1 轮已到期、第 3 轮提前截止、A→B→A、迟到 ACK、首唤未决、409、STOP 分别执行 | 配对服务、隔离 PG 与可控时钟 | 两层状态、轮次、资格代次、授权收件箱、写与普通重投计数 | 有权者可定位原案，截止无新普通轮，失权及专属分支无普通写 | 以第五态拒绝截止读回、重置预算或擅自转人 |
| ACC-CORE-004 | CTR-CORE-004 | 首次准入前中断、原效果已发生但回执丢失、仅证进程终止、独立复测过期及可核修复各一案，另测分类原键对账 | 真实 Broker、Svc 与受控外部效果接收端 | 原键、发送意图、Router 关联、操作与复测回执、接单事实、效果计数 | 首次准入仅一次，未知保留待核，已发生零重做，正控合法解案 | 把 evicted 当无效果、换键、同人自证或跳过复测 |
| ACC-CORE-005 | CTR-CORE-005 | 合法本人决定全程、并发相反回答、撤权、拒绝、无 link 独立解案、受管缺 effect、已答未解满 24h | 隔离真实 Svc、身份验证、渠道与 Personal，不触达真实用户 | 三个 HG 对象、当版赢家、Owner 命令、通知及到期责任 | 仅同题同版有一胜出语义，合法关联可追溯，拒绝不产生默认同意 | 缺字段仍声称已验、假关联、提前清除责任 |
| ACC-CORE-006 | CTR-CORE-006 | 两个进程竞争同一许可，锁外采集后变更版本或前驱，另案并行，计划前后及发送前后分别崩溃 | 两个真实 Core worker、Router、隔离 PG | 原始 baseline、序列、终检、账本追加与投递记录 | 一笔计划消费，漂移零消费，符合条件仅同一 attempt 补首次投递，无关案可推进 | 新基线替代旧证、重用旧案、重复投递、把计划记作完成 |
| ACC-CORE-007 | CTR-CORE-007, CTR-CORE-005 | 回放已获授权的 HR 受理但无处置证据、旧 Visit、缺代次及仅有渠道 ACK 的脱敏事实 | 离线真实受理记录与独立授权读回 | HR 四阶段和缺项，原案及 Q 单列 | 仅确认可核阶段，不产生授权、卡或任务 | 由 HR 键拼出 Case 或以交付通知推定解案 |
| ACC-CORE-008 | CTR-CORE-008, CTR-CORE-006 | 对同一证据重复、乱序、截断、冲突、移除末页。A 有两次独立受理，B 有同引用冲突，另测 A 的镜像及 A、B 共用授权冲突。正例从修复贯通解案、恢复和交付 | 离线复算器、隔离真实原业务路径 | 两次独立复算、覆盖证明、验收者真实回执 | 逐项比对 verdict。A 的唯一性 REFUTED，B UNKNOWN，镜像不重复计，相关共享冲突均 UNKNOWN。完整正例有独立业务验收，缺页保留未知，冲突列明 | 空输入全绿、泄露敏感材料或用恢复冒充验收 |

## 11. Alternatives and disposition

- **ALT-CORE-001，拒绝。** 一条状态链由 ACK 自动推到完成。它区分不了已受理未办理、已答未解和已解未恢复。
- **ALT-CORE-002，拒绝。** 按 Case 或 Visit 统一去重。它会合并不同代次、操作与修订，也无法关联缺少 Case 的 HR 异常。
- **ALT-CORE-003，保留。** 复用原有判定与恢复机制。新增投影只回答这些行为有没有可审计证据。

## 12. Migration, compatibility, and rollback

只对授权的只读副本或脱敏回执执行版本 1 投影。先以相同封闭样本离线并行复算，再由独立复核者核对差异。历史缺项保持 UNKNOWN，未支持的版本隔离报告，不回填、不重放。回退时停止生成新报告，保留既有审计记录及其版本，业务入口、未决意图、原凭证与计时均不变。跟进的实际启停另按双方 OF 第 12 节和独立授权执行。

## 13. Open questions

本投影没有待定判定规则。实际可达性仍需证明，特别是配对入口、受限处理器的启动与续办、HG 的三种权威读回和 managed REVIEW 的合法后继。缺口只限制依赖它的证明。若要保留复用路由、让时间产生人工授权或截断新合法授权，须由各自权威仓库另行裁定完整后继，不能用本投影改写原约束。

```text
schema_version = 2
SPEC_GOVERNANCE_MODE = AUTHOR
AUTHORITY_ACTION = NEW
AUTHORITY_OWNERSHIP = resolved
ROUTE_STAGE = AUTHORITY_AUTHORING
SPEC_ID = AGENT_CORE_WORKFLOW_CHAIN_EVIDENCE_V1
STATUS = accepted
PRIMARY_PARENT_AUTHORITY = AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1
EXTERNAL_AUTHORITIES = frontmatter.external_authorities
PLAN_LEVEL = EXEC_PLAN
ASSURANCE_LEVEL = CONTROLLED
DOCS_FIRST_REQUIRED = YES
AUTHORITY_ACCEPTED_IN_BASE = NO
IMPLEMENTATION_AUTHORITY = contracts
PRODUCTION_APPLY_AUTHORITY = none
OPEN_OWNER_DECISIONS = NONE
NORMATIVE_TBD = NONE
UNRESOLVED_AUTHORITY_CONFLICT = NONE
PARTIAL_SUPERSESSION = NONE
CONTRACT_COUNT = 8
CONTRACTS_WITH_ACCEPTANCE = 8
AUTHORING_READY_FOR_REVIEW = YES
IMPLEMENTATION_ALLOWED = NO
MERGE_READY = NO
OPERATION_ALLOWED = NO
NEXT_ACTION = FINAL_HEAD_REVIEW
```
