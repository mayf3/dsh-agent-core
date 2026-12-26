---
spec_id: AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1
status: accepted
accepted_by: "Codex Root as expressly delegated maintainer for Workflow Trace"
accepted_at: "2026-12-26T01:54:36.251963+00:00"
accepted_proposal_head: 1da66f18db371108d4cf145f70c5123b6057e4bf
independent_review_sha256: 0f25da5432c93d60f6f955ceb4b74b2465e0994f8a407c49dcfe60f76474c41a
acceptance_base: d2d47a87ab2cf87e84dcbe107cfce29ff5c46bc4
acceptance_scope: "Effective upon merger to main. Only contracts within this document's authority. No production apply, new live grants or private-history access."
spec_kind: program
authority_level: governing_spec
implementation_authority: none
production_apply_authority: none
authority_action: NEW
candidate_base: ec4ff1733d8c40b735d0b17f7e49eaa1c6386dce
date: "2026-12-26"
scope:
  - workflow-trace independent read and evidence infrastructure
  - cross-source coverage and causal attribution protocol
  - protected capture profile and authorized disclosure profile
  - conformance gates for trace producers and readers
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_WORKSPACE_SESSION_MODEL_V3
  - SCHEDULER_OCCURRENCE_OUTCOME_V3
  - AGENT_CORE_HARDENING_PROGRAM_V1
  - AGENT_CORE_EXECUTION_HISTORY_QUERY_V1
  - AGENT_CORE_SESSION_CENTRIC_EXECUTION_TRACEABILITY_V1
  - AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5
  - AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2
  - AGENT_CORE_AGENT_SESSION_MESSAGING_V2
  - AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V1
  - AGENT_CORE_WORKFLOW_GOVERNANCE_CHILD_RETURN_V2
  - AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V2
  - AGENT_CORE_OWNER_INQUIRY_V1
  - WEBSITE_HUMAN_WORKFLOW_INQUIRY_V1
  - DSH_MCP_NATIVE_CONVERSATION_V1
external_authorities:
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_VISIT_ACTIVATION_IMPL_V3
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: interoperates_with
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_EXECUTION_CONTROL_V3
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: interoperates_with
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_GOVERNANCE_CHILD_RETURN_V2
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: interoperates_with
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V3
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: interoperates_with
  - repository: mayf3/auth-service
    authority_id: EXECUTION_HISTORY_AUTH_CONTRACT_V1
    revision: a6d09ab5f2736262adbb74d4c92bb10affbbc9bb
    relation: constrained_by
supersedes: []
superseded_by: null
owners:
  - repository-maintainers
---

# Workflow Trace V1 · 从一个实例 ID 取得所有参与 Agent 的完整历史

> **交付目标**　获授权的 Debug、治理、优化 Workflow 只传 `workflowInstanceId`。一次调用获得执行因果图、每个参与会话从创建到截点的完整记录、逐次重试和工具输入输出，以及可独立复核的完整性报告。能定位失败的那一次，也能判断“是否还有一次没有被看见”。
>
> **状态**　独立基础设施项目的组合约束。下文的接口、采集约束与验收门槛均为目标设计。当前部署没有这项保证。本文不授权实现、生产操作、数据复制或授予新权限。

## 1. Goal

一个常见问题是「节点第二次成功前，第一次调用工具究竟发出了什么，出错后哪个 Agent 看到了什么，又触发了谁？」调用方不应猜 Agent、遍历 homes、申请数据库连接、拼接时间窗或自行处理翻页。

```text
GOAL = 一个实例 ID → 可验证的执行图 + 全部参与会话 + 可核对的原始证据
SUCCESS_OUTCOME = 合法完整样本逐对象、逐字节取齐，任一必需项缺失、错连或不可读时零误报完整
```

**给使用者的保证。** 在受保护运行域和可读保留期内，对有完整授权的请求，返回每一条已对外显现或已被受信边界接收的、属于契约范围的记录。判为完整必须有正证。无法证明时返回能安全披露的部分、缺口和下一步读法。不能用业务成功、回执存在、记录数看起来足够或“覆盖率 99%”代替证明。

**读者速查**　从 CTR-WTI-001 看调用方式，CTR-WTI-005 看谁算参与者，CTR-WTI-006 至 009 看数据在哪里留存，CTR-WTI-010 至 012 看如何证明已取全，CTR-WTI-013 看权限，§10 看故障验收。

**三个直接用途。** Debug 能从失败结果定位当次实际入参、上游消息与重试差异。治理能区分未消费、未启动、已执行但结果未知及已获业务回执。优化能对同一口径的执行样本聚合，逐条追到原证，并单列缺失样本，防止只统计最后成功的一代。

## 2. Scope and non-goals

### In scope

- 新建逻辑独立的 Trace 服务边界。标准读接口及 SDK、受控的证据存储、适配器协议、覆盖检查器、可重建索引、授权和访问审计、修复与验收工具统一版本。可同进程部署，读服务可以单独停机、扩容和重建。
- 两个同步视图。**执行图**仅含本实例的真实参与关系及其显式执行分支。**会话全集**含上述参与会话从起点至同一截点的全部历史，含早于本次执行的上下文、归档和压缩前内容。两者共用事件 ID。参与某次任务不会使该 Agent 的所有其他会话自动入选。
- 从创建请求、节点激活、所有代次、模型与工具、子任务、求助与恢复，到业务提交、拒绝、通知及收尾。区分当前快照与最终快照。给遗留数据提供同形的尽力读取和缺口说明。
- “完整”的内容域涵盖源系统可观测的应用层请求、内容、结果、错误与状态变化，包括工具实际接收和发出的数据。明确定义永远不属于该域的传输密钥、授权凭据、模型内部未公开推理及不可观测的第三方内部计算。禁止把本来属于该域的缺失内容临时改列为域外。

### Out of scope

- Trace 不裁决业务结果、不调度、不恢复、不自动重试写操作、不作 Agent 记忆库。下游分析只能提出诊断或建议。任何行动仍走独立的业务命令和现行授权。
- 不替换 Svc、Core、DSH、Auth 的原始事实或权限，不把本机调查的数据库读法产品化。不承诺还原未被历史写端保存的字节、无标识的外部沟通或没有被接入的系统内部行为。
- 不把操作者想到的所有“可能有关”的工作都计入实例。要求进入受保护执行的链路显式登记。无法界定影响范围时，相关实例不能取得完整结论。

## 3. Authority and dependencies

```text
PRIMARY_PARENT_AUTHORITY = AGENT_CORE_PRODUCT_ARCHITECTURE_V1
IMPLEMENTATION_AUTHORITY = none
EXTERNAL_AUTHORITIES = frontmatter.external_authorities
AUTHORITY_CONFLICT = NONE (independent surface)
```

| 事实与所有者 | 已有边界 | 本项目要求后续独立确立的能力 |
|---|---|---|
| Core 产品与运行域 | [架构](../AGENT_CORE_PRODUCT_ARCHITECTURE_V1.md)、[Hardening](AGENT_CORE_HARDENING_PROGRAM_V1.md)、[D-008](../decisions/AGENT_WORKSPACE_SESSION_MODEL_V3.md)、[D-009](../decisions/SCHEDULER_OCCURRENCE_OUTCOME_V3.md) | 隔离的读取与核验组件、生产者清册、受保护执行准入、逻辑会话与历次轨迹的映射 |
| Core 查询与通信 | [EH V1](AGENT_CORE_EXECUTION_HISTORY_QUERY_V1.md) §4 限制跨 Agent 正文及消费方，[SCT V1](AGENT_CORE_SESSION_CENTRIC_EXECUTION_TRACEABILITY_V1.md) 约束可达性，[ASM V2](AGENT_CORE_AGENT_SESSION_MESSAGING_V2.md) 管理投递 | 独立 Broker 能力和授权。旧查询、消费禁令、截断语义及 ACL 原样保留。调度和执行引擎不读 Trace |
| Core 执行 | [WEC V5](AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5.md)、[PPR V2](AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2.md)、[GCR V2](AGENT_CORE_WORKFLOW_GOVERNANCE_CHILD_RETURN_V2.md)、[Owner Workflows V2](AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V2.md)、[原生工具策略](AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V1.md) | 将准入前失败、每次派发、恢复和回执纳入采集协议。保护模式下的阻断语义须由写端另行立规 |
| Svc | frontmatter 固定版本的 Visit、执行控制、治理子流程及 Owner Workflows V3 契约。Svc 持有定义、Visit、命令、事件、提交和业务状态 | 新增按实例读取的稳定快照及写入清单、历史发送记录、入口关联。Core 无权直接规定 Svc 存储 |
| DSH 与调用适配器 | DSH 原生日志拥有会话内容。Core 的会话投影和遥测仅作辅助 | 需 Harness 自有契约覆盖原生消息、模型、进程、工具及子任务的实际边界，和部署版本一致 |
| Auth 与来源策略 | 外部 EH 授权仅约束旧权限。[Owner Inquiry](AGENT_CORE_OWNER_INQUIRY_V1.md)、[Website Inquiry](WEBSITE_HUMAN_WORKFLOW_INQUIRY_V1.md)、[原生会话](DSH_MCP_NATIVE_CONVERSATION_V1.md) 各有独立限制 | 需新的资源、目的、授权、撤销及出口控制。来源禁存、限读或限期的规则优先 |

本文只给出组合契约。跨仓接口名均为提议。未获各自仓库接受前一律按能力不可用处理。拟议的 WEC V6、Svc Execution Control V4 和 Business Result Projection V1 不作为现行依据。凡改变既有 accepted 行为，须由所属仓库先完成相应整份继任及原子反链，不能凭此文局部覆盖旧约。本项目后续各实施 Spec 需绑定当时确切版本，逐项说明与本文的对应关系。

## 4. Current State

- **STATE-WTI-001**　截至 2026-12-26，本机 Core 运行目录对应 `41ca33391`，Svc 报告 `ecac11c2`。部分精确链已经存在。两端分母不同，部分主会话只能从归档命中。观察窗口内没有建立跨源一致快照。依据 OBS-WTI-001、002。
- **STATE-WTI-002**　同日 Core 候选基线为 frontmatter 的 `candidate_base`。现有读取以有界投影为主。调用方仅持现有 audit 权限时无权获取其他 Agent 的正文。依据 OBS-WTI-003、004。
- **STATE-WTI-003**　同日检查的 Harness 源码 `514ab7b0029141b88c807704764d0d3e1eea1da4` 仅作采集点分析，未证明与生产二进制一致。依据 OBS-WTI-005。

## 5. Observations

OBS-WTI-001 至 004 的时间、环境、计数口径和复核方法见[本次调查记录](../investigations/WORKFLOW_TRACE_COVERAGE_20261226.md)。源码路径以对应仓库为根。

| ID | 方法和直接结果 |
|---|---|
| OBS-WTI-001 | 对照同一组 217 个实例的 Svc 激活与 Core 计划。正向 669/669 计划可关联，反向 742 个 Intent 中 637 个有计划。105 个差项含其他关闭路径。 |
| OBS-WTI-002 | 629 条投递按原生消息及来源精确复核，独立会话命中 155/155，主会话在现行文件命中 0/474，纳入两类归档后命中 428/474。其余 46 条在此读取范围未知。 |
| OBS-WTI-003 | 对 [Workflow 关联](../../packages/execution-history/src/correlate/workflow-root.js#L78) 与[会话读取](../../packages/execution-history/src/loaders/session-journal.js#L134)做离线重放。24 个多代 Visit 最新代与首条投递代次不同，原生消息 ID、工具结果在不同读取器投影不一致。 |
| OBS-WTI-004 | 核对 EH §4 和本机 Auth 资源清单。现行跨 Agent 内容受限，所见运行清单无 execution-history 受众。未实际签发或使用令牌。 |
| OBS-WTI-005 | 静态检查 Harness 的 `packages/session/session-telemetry/src/coordinator.ts:139–193`、`packages/core/agent-loop/src/tool-calls.ts:149–288`、`packages/core/tools/src/index.ts:1474–1652`、`packages/core/session/src/repair.ts:19–131`。首片遥测、按计划提交的并行结果、最终展示和修复补写均可能不同于实际执行。 |
| OBS-WTI-006 | 静态检查上述 Svc 版本的 `query_dispatch_intents.rs:97–128` 及 `migrations/0004_workflow_events.sql`、`0005_command_audit.sql`、`0027_execution_control_v1.sql`。当前可派发集合有条件过滤，命令摘要和 outbox 当前计数均无法给出逐次原始正文。 |

## 6. Claims and assumptions

| ID | 支持状态 | 判断及不确定性 |
|---|---|---|
| CLM-WTI-001 | SUPPORTED · EVD-WTI-001 | 只从成功投递或活动会话向外查会漏项。105 个差项不能直接定性为 105 次丢派。 |
| CLM-WTI-002 | SUPPORTED · EVD-WTI-002 | 即使抓到了所有行，按 Visit 取第一条回执或只读投影也会错连或丢失信息。样本不能外推全量错误率。 |
| CLM-WTI-003 | INFERRED · EVD-WTI-003 | 在现有权限与数据条件下不能保证跨 Agent 全文。部署的实际签发能力另验。 |
| CLM-WTI-004 | OPEN_ASSUMPTION | 参与执行的所有入口可被受信准入点约束，能独立枚举注册者，源端如实记录并保存约定字节。当前没有此保证。必须用 §10 挑战，在不满足处拒发完整凭据。 |

## 7. Evidence relations

| ID | 来源 → 目标 | 关系、强度和边界 |
|---|---|---|
| EVD-WTI-001 | OBS-WTI-001、002、006 → CLM-WTI-001 | SUPPORTS。调查 §2 双向集合与 Svc 基线可直接反证单向查询。时间窗差异和不可见归档仍在。 |
| EVD-WTI-002 | OBS-WTI-003、005 → CLM-WTI-002 | SUPPORTS。基线离线反例及 Harness 代码定位。不能证明任一线上工具确实执行或每个版本都丢失。 |
| EVD-WTI-003 | OBS-WTI-004 → CLM-WTI-003 | SUPPORTS。规范可确定读权限边界，运行清单只能支持推断。源码与部署版本分开取证。 |

未发现足以撤销上述反例的证据。固定样本通过一次对账对 CLM-WTI-004 不构成充分支持。

## 8. Decisions

本仓采纳下列组合约束，其他来源各自决定是否具备相应能力。默认值见 §13。

| ID | 选择与依据 | 未采纳 |
|---|---|---|
| DEC-WTI-001 | 独立 Trace 读服务加各源本地持久采集。只读派生图可重建，按来源保管原证。跨仓只传稳定引用与受控数据。 | ALT-001、002 |
| DEC-WTI-002 | 以源系统清册、准入预留和完成清单形成分母，逐对象双向核对。受保护域先留证再放行，读服务离线不影响写入。O1 | ALT-003 |
| DEC-WTI-003 | 一次按实例读取，默认同时要求因果图和整场会话。单独给混合主会话的历史授权，其他上下文不能反向扩大参与图。O2 | ALT-004 |
| DEC-WTI-004 | 按来源允许范围保留分阶段字节，区分精准归因、内容可用、访问许可、传输完成、最终性及业务结果。O3 | ALT-005 |

## 9. Contracts

下列 MUST 表示后续实现取得本项目符合性结论的必要条件。每项由 §10 同号 ACC 检验。文中的短 ID、路径形状及片段均为合成示例。

### CTR-WTI-001 · 一次调用和两种视图

Broker 新能力 `workflow_trace`、SDK `workflowTrace.read` 和供人使用的查看器 MUST 共用同一协议。唯一必填业务参数如下。

```json
{"workflowInstanceId":"159d2ea5-0e81-4b46-bd49-47dcdc56a701"}
```

1. 从受信调用上下文取得主体、租户、环境、授权目的与消费端。只接受一个合法实例 UUID 及可选枚举 `view=FULL|CAUSAL|SUMMARY`，默认 `FULL`。禁止让模型填 Agent、任意来源、权限、路径、凭据或通用查询条件。同一上下文无法唯一定位根时拒绝。
2. 一次 `read` 建立快照，返回可迭代的包与 `finished` 结果。标准 SDK MUST 自动跟随来源页、图页、会话页和对象分片，校验后给出最终回执。小包可一次返回。大包默认送入受控读取器，调用者可遍历、按索引跳转或在受控计算中流式处理。无需手工续页，内存有界。上下文窗口装不下时，Agent 只收到有界目录、缺口及同一包内的类型化句柄，读完目录不能声称已消费全部内容。受控读取器另提供 `inspect(handle)` 按目录项返回事件、正文片及下一句柄，`consume(handle)` 对所指包执行完整流式接收并返回校验回执。句柄由服务签发，绑定调用主体、当前调用会话、用途、授权代、视图、快照、对象范围、位置及期限，只作定位。两种操作均不需补传任何其他 ID，执行同一出口检查。
3. `FULL` 包含执行图和会话全集。`CAUSAL` 只取本次执行直接关联的内容和上下文引用。`SUMMARY` 仅结构、状态与安全摘要。缩小到单轮、单工具、指定代次的读取沿用原快照，单次局部视图永不能出具 FULL 交付回执。权限不足时保留所求范围标记并显式受限，禁止偷偷切换成较小目标。
4. 核心返回结构如下。内部核对表与调用者可见投影分离。表中集合通过包内引用流式展开。读取任一事实可反查来源，读取任一来源可查所有消费它的图边。

| 区块 | 必备信息 |
|---|---|
| `manifest` | schema、root、requestedView、profile、snapshotId、cut、finality、版本、复核截止期、可见性、各分区页表及验证材料 |
| `execution` | 原始请求、定义版本、全部 Visit/激活/命令/事件/上下文/提交、计划代次、运行、重试、求助和业务回执，有类型的边 |
| `participants` | 每个 Agent 的所有参与角色、获准的 SessionRef 与代次、进入原因、关联消息/轮次集合。未创建会话的候选及原因另列 |
| `sessions` | 从创建起的有序事件、轮次、模型步骤、嵌套调用、各阶段正文引用、上下文和执行归属标签 |
| `objects` | 正文、媒体、附件、过程输出的分片和变换关系。大对象不能用预览代替 |
| `coverage` | 各维结论、来源与对象级差集、原因、可修复性、未结项、业务结果独立字段、核验清单 |
| `receipt` | 请求与投影绑定、交付字节与成员核验、EOF、结论和失效查询句柄 |

例如，在已授权的治理任务中，`workflowTrace.read({workflowInstanceId})` 返回受控包。先按 `execution` 中的 Visit 找到失败代次，从其投递边跳到 `sessions` 中确切的消息和轮，再沿该轮的 invocationId 取工具输入、输出及下一次模型请求。在 `finished` 通过前分析只能标作暂定。无需向 Svc、DSH 或存储分别索取访问密钥。

默认查看器先显示“可否取全、还缺哪里”，按 Visit 展开全部代次，点击一次尝试跳到该条原生消息及所在完整会话。展示重试原因、原始输出与实际模型输入的差异。查看器与优化任务不得用另一套启发式算法补链。

### CTR-WTI-002 · 事实身份与边

事件不可变，纠错只能追加版本或撤销关系。所有标识 MUST 带隐式隔离域 `tenant/environment/sourceNamespace`。根键为域内 `workflowInstanceId`。跨边界只允许受信运行时随请求携带不可由模型覆盖的关联封套，包含 `rootSet, parentEventIds, launchId, operationId, attemptOrdinal, producerEpoch, schemaVersion`。跨实例增加根须有来源的显式关联事实与授权。禁止跨租户或跨环境拼接。创建前 rootSet 可为空，但必须有原始入口及预留 ID。创建后按来源原子映射回接。来源关联字段须经受信边界校验，文本中的 UUID 和外来追踪头无效。

| 实体 | 规范身份和反查约束 |
|---|---|
| 原始请求 | `ingressNamespace, ingressRequestId` 及真实来源消息或 API 请求。`creates` 边在创建回执中绑定实例及原始命令。计划任务、系统触发、人工和 Agent 发起都要给出起点类型 |
| Workflow | 实例、不可变 definition revision、`nodeVisitId`、`activationId`、`commandId`、`(instanceId,eventSequence)` 分命名空间。相同节点可多次来访 |
| 派发尝试 | 以 `instanceId, nodeVisitId, dispatchIntentId, ownerPrincipalId, generation, attemptId` 共同核验。`generation` 从 1 起，按源账本取值 |
| 会话 | 原生 `SessionRef=(agentId,sessionId)`。另存受信的 logicalSession、trajectoryEpoch、workspace 身份及原生头，区分同名复用和改名归档。代次不能改变原 SessionRef 的含义 |
| 消息与轮 | `SessionRef, trajectoryEpoch, nativeMessageId` 及 `nativeTurnId`。多条消息可进入同一轮。展示 ID、请求 ID、去重键、回执句柄、原生 ID 各自保留 |
| 操作与尝试 | `operationId` 定位逻辑动作，`invocationId` 定位一次真实调用，`parentInvocationId` 关联嵌套，`retryOf` 和单调序号关联重试。上游重新发出相同参数仍是新操作，除非来源显式标为同一操作 |
| 来源事件 | `sourceId, streamId, writerEpoch, sourceSeq, itemOrdinal` 唯一。附 schema、事实类型、获取方式、来源定位、源提交版本、时间值及单位、父 ID 集、内容引用。跨写者按因果偏序，墙钟只辅助展示 |

每条边 MUST 给出 `kind, from, to, ruleVersion, sourceEventIds, grade`。只有针对该边类型核验完整原生联合键、双方来源、方向及基数后才能标 `EXACT`。缺原生消息 ID 时以来源事件键和 itemOrdinal 保留独立记录，不据此认定跨端因果。另有充分证据，经冻结无歧义规则复算且完整核验时才标 `DERIVED_EXACT`。`UNRESOLVED`、`CONFLICT`、`SYNTHETIC` 不能提升为精确因果。回放和展示可以重复引用同一事件，计数只算一次。时间相近、同 Agent、同名 main、同节点、内容相等、路径相似或最新一条都不成立。

### CTR-WTI-003 · Workflow 侧的独立全集

Svc 适配器 MUST 由事实所有者在租户可见性边界内提供 `openInstanceSnapshot / readPartition / seal` 语义。面向验证器的清单涵盖**历史全体**，包括零记录分区、已关闭和不可再次调度的行。仅有调用方可见的子集时必须给出限制信号。未证明全域时不能生成全域结论。入口、命令尝试、回执、审计、outbox 各有独立于业务 stateVersion 的追加序列，在同一事务一致截点取水位。同版本重投或拒绝也须计入。Core 只能通过受控接口读取。

- 同一 Svc 快照列出创建请求及响应、流程定义与变更、各 Visit、负责人历史、输入和上下文修订、激活及资格变化、派发/提醒/取消、暂停、依赖、求助、人工操作、提交、转换、退回、终态、通知与投递尝试。保存每次命令入口及结果，区分初次、幂等重放、拒绝、无变化和未获响应。保存原始允许正文、规范化请求及回执，`request_hash` 无法替代正文。
- 原始发起者请求 → 经验证的创建命令 → 创建结果的实例与事件序号 → 对应业务事件。创建前由预留的 launchId 绑定，创建提交与关联须在同一本地事务中落盘，响应丢失也可反查。没有用户消息的合法系统根给出 `origin=SYSTEM` 和系统触发证据，不伪造用户。原始对话不可关联时列 `ORIGIN_UNRESOLVED`。
- 命令对事件是 0..N，复合命令按每个实例的效果分别列边。同一原始命令的重放即便使用新的 ingressRequestId 和 launchId 也只连 `replayOf` 边，不另建 creates，不覆盖原父因，不增加业务事件。事件必须有原生实例与序号，精确桥须查验命令回执和目标事件。HTTP 200、`wakeApplied=false`、观测到的 stateVersion 或 submission 数量均不能单独证明某次执行产生了业务变化。
- DISPATCH_INTENT 的 activationId 对应 dispatchIntentId，逐一列创建、关闭及原因。逐 Visit 保留 0..N 次尝试。RETURN 后的新 Visit 不可合并。outbox 要有初始义务、每次发送、重投、对端确认或未知，当前 count/lastError 只作对照。

### CTR-WTI-004 · 每次计划、投递、执行和结果

Core 适配器 MUST 在同一边界内反向枚举准入记录、被阻断的候选、账本全代事件、Router、运行和通信记录，含已压缩、移交和归档的段。用 [attemptIdFor](../../packages/workflow-execution/src/attempt-identity.js#L27) 逐代复算，核验同一计划的身份组及前后代连接。仅当[该版本首代编码](../../packages/workflow-execution/src/ledger-plan.js#L32)明确省略 generation 时解码为 1，同 Visit 后续新计划须核验连续代次和合法重入证据。缺代、断代或重复身份冲突时禁止按出现顺序重编。每次提升、重派、调度唤醒、执行恢复都保留原义与原因。

1. 对每个 Intent 分类为仍待消费、已阻止、已有计划、经源端封闭证实未启动或未知。终止原因与所有消费方的未消费证明共同成立才允许最终零计划。仅见“已流转”不能证明没有执行。无 Intent 的手工或系统路径给出对应来源和准入记录。
2. 对每个计划分别列 Principal 解析及每次重试、预留、投递围栏、实际调用、接受/拒绝、目标、原生入队、插入、轮开始与结束、协调和最终处置。计划可无投递，投递可无轮次，一轮可有多个输入。只有正式 [工作流投递路径](../../packages/workflow-execution/src/engine.js#L122) 使用 `requestId=attemptId`。原始用户请求另存。核验同代 agent、session、message、provenance、request 和回执，禁止以历史第一条回执填最新代。
3. 对每次执行分列 `admission, delivery, sessionCreated, turn, toolExecution, effect, businessCommit`。各态需对应来源。执行成功仍可能未提交。无法获知外部效果时显式 `OUTCOME_UNKNOWN`。回执缺失即使能在目标端找到原生消息也必须保留该缺口。无会话结论要求明确的准入前终止证明或原生未创建证明，单纯找不到文件一律未知。
4. 所有层的 retry 分开编号。业务重访、计划换代、同代解析重试、Router 物理发送、模型尝试、工具尝试、HTTP 重发、队列重投与只读回查均不可互相抵消。保留每次触发者、理由、退避、时限、去重判定、可观测输入和结果。重读合成结果不得冒充首个响应。

### CTR-WTI-005 · 参与者闭包与跨工作流边界

从根的起点、全部历史义务、源端登记的执行者和反向引用本实例的独立清单同时开始。MUST 反复查至没有新增参与边或欠查分区。对每个新事实按以下规则处理，按类型化身份去重，防环且保留多父边。

| 关系 | 是否扩展执行图 |
|---|---|
| 创建者、被派发者、主动操作本实例的 Agent、代办/人工入口、调度 occurrence、显式登记的系统执行者 | 是。即使没有 attempt_planned 或未回执也需核验。人和系统如无 Agent 会话只列来源 |
| 受信 agent_session_send、转交、答复、追问、审批、异步回调、子 Agent、外部执行器及后续唤醒 | 是。分别记录发送端操作、接收端确认与消费。子 Agent 保留 delegation、父调用、子会话代次、每个 activation/run、返回与续作 |
| 求助、治理子流程、责任移交、解案、恢复 | 按 case、父实例、Visit、请求与解决事件、子实例及回传的原生关系展开。按来源约束验证关系数量和方向。区分原计划续投、同 Visit 新代、独立审核唤醒及新 Visit。原计划续投保留 requestId 和代次，新计划才按对应 Visit 的账本取代次。物理尝试分别计数，不能覆盖原尝试。分别核验责任记录、本人决定及业务恢复的独立来源。送达不能替代本人决定。GCR V2 不因遍历能力获得嵌套权 |
| 为执行而显式派生的子 Workflow | 沿执行所有权向下展开其执行闭包并标明子实例。反查子实例只给父边和发起调用，不能据此取得兄弟或整个父流程 |
| 仅等待的依赖、共同业务对象、复合命令的其他效果 | 只保留精确的关联与本次实际消费的结果。若另有明确委托才扩展。禁止把等待 DAG 全部视为参与者 |
| 完整会话中的无关轮、引述的历史、fork 复制的前缀、另一个 Debug Workflow 事后读取 | 仅作上下文或独立访问审计，不得从这些记录递归引入其他 Agent。事后分析不会使已封口的执行无限延长 |

每个执行事件对根有 `DIRECT / SHARED / CONTEXT_ONLY / UNRESOLVED` 关系。混合轮必须展示多个输入及所有可证明父边，保留共享标记，成本不重复相加。若来源无法划分工具归属则保留共享的已知因果或显式未知，不得按“最近一次触发”独占。跨实例共享不能越过另一实例的授权。外部 Agent 只回报结论、没有会话协议时列 `UNINSTRUMENTED_PARTICIPANT`。

### CTR-WTI-006 · 整场会话与模型实际所见

对每个参与会话 MUST 从来源登记的创建端点读取到 CTR-WTI-010 截点，校验会话头、归属、每次代切换和首尾序号。长驻 main 按 D-008 的逻辑会话展开至历次轨迹，即使原生 ID 改变。代切换以 reset/迁移事实为准。独立任务会话不扩展成 Agent 的其他会话。参与时间、每代范围、实际消费的上下文和本次之外的轮次分别显示。新建受保护工作流复用一段缺失旧轨迹的 main，整场结论仍然有缺口。

- 规范序列涵盖创建、seed、用户、Agent 间消息、可披露的指令和注入、附件、入队及 splice、turn/start、每步模型请求与响应、可见流片段、工具、审批、取消、中断、turn/end、回复和投递。每个原生事件给出来源位置与原始允许的内容。保留排队、失败及尚未开始的记录。
- 原生 `user/message.data.id` 与 `agent/inbox/spliced.data.inserted[].id` 按不同事件关联同一消息，不能重复计数。对照头、来源、目标、当时代次及精确 turn。解析原生数值时间并保留单位。多输入或冲突时须有显式关系。仅靠相邻顺序无法唯一解析时不得猜。
- 每步模型请求在发送边界保存实际输入序列、角色和顺序、可见系统与开发者指令、工具清单及版本、模型与配置、被引用内容、上下文裁剪及缓存指针的可还原快照。记录每次 provider 尝试的参数、开始、收到的可见增量、结束/失败、用量和返回 ID。失败流与成功流分开，禁止只存首片或最后一次。未知用量不可补零。
- 压缩、摘要、工具结果裁剪、修复、回放必须保存前后允许内容、变换版本及 `sourceEventSeqs` 等对应关系。保留当时真实模型输入和此前完整原史两条序列。fork 的继承前缀引用固定的父版本与范围，不能重算执行或再次计费。未获父内容授权的引用不能借 fork 读取。
- 原生记录、遥测、协调读取、推断和崩溃补写分层。修复器生成的工具结果与结束事件标 `SYNTHETIC`，不证明实际运行或副作用。没有原始正文时，摘要、预览、可变文件路径或缓存键均不能填补它。

### CTR-WTI-007 · 工具与所有实际 I/O

每个逻辑调用 MUST 留下阶段序列。每个阶段给出 `stage, invocationId, ordinal, status, inputRefs, outputRefs, errorRef, transform, sourceEventId`。阶段不适用需由确定的路径规则解释。空字节串、JSON null、无返回、过程未启动、脱敏和丢失是不同值。

| 阶段 | 必须捕获的事实 |
|---|---|
| 生成 | 模型原始工具名、原始参数片段及拼接字节、解析结果，含非法 JSON、被中断生成、call ID 与步骤 |
| 策略与准备 | 校验、默认值、授权/审批、拒绝或修改、选中的工具与实现版本、实际交给执行体的参数、允许的输入文件版本及 stdin |
| 实际执行 | 每次真正进入执行体、嵌套工具、沙盒/子进程、Broker 和远端尝试、排队与取消。保留计划序号和实际开始/完成序号。计划调用旁出现 tool/result 不等于实际派发 |
| 输出 | 执行体原始结构化结果或异常、stdout/stderr 分流字节及片序、退出码/信号、媒体和附件、部分输出、超时及后续迟到结果。必须在内存限额、spill、预览和裁剪之前分流持久化 |
| 交付 | 结果经过 post-policy、格式化、裁剪、摘要、回查或错误包装的每个版本，真正进入会话和下一模型请求的内容与位置。未向模型返回须标原因 |

一次并行计划的展示顺序不代表执行顺序。单流按偏移拼接，跨流只记录可观察到的交错。HTTP 层区分授权刷新前后的发送、接到响应、响应丢失、只读回查和合成返回。逐次绑定允许的应用层请求与响应字节、状态和对端 ID，过滤凭据。远端不提供内部记录时只证明边界 I/O。受委托的远端 Agent 仍受 CTR-WTI-005 约束。

### CTR-WTI-008 · 受保护运行域与先行留证

**不能由读端单独保证写端没有遗漏。** 项目定义 `PROTECTED` 和 `BEST_EFFORT` 两种捕获配置。配置在来源开始前登记，受保护实例不能在运行中静默降级。保护模式需要以下机制同时成立。

1. **独立准入。** 部署控制面按域和生效区间登记全部生产者、适配器版本、可执行路径、流分区与必需事件模式。包含 API、人工、调度、直接命令、Agent 通信、工具、子执行器、恢复和异步队列。准入凭据绑定当前写者代次。来源对入口、跨进程收件和实际执行体实施强制校验。旧写者被隔离后才能启用新代。只向 Trace 上报心跳无法证明生产者全集。
2. **先预留后运行。** 每个入口、调用、分支和物理重试在外部调用、投递或产生影响之前由受信准入方持久预留唯一 launchId、上下游和预期回执。业务事务内的状态变更与来源事件/待发送项同事务提交。非事务边界先做本地持久写前记录，接收方先落 inbox 与原生坐标再确认。重放同一预留保持相同身份。接收方无法绑定时拒绝执行。不得要求远端 Trace 查询器在线。
3. **输入输出。** 输入及不可变对象先确认可读，再提交引用并放行。流式输出按片写入有顺序的持久缓冲再对消费者可见，最终记录长度和结束原因。预留空间或可施加背压后才允许执行。若外部进程已发出不可恢复的字节而采集失败，必须保留开放围栏及 `OUTPUT_LOST`，不能用最后一次预览封口。
4. **失败取舍。** 预留失败、存储满、策略版本未知、无法隔离写者时，阻止新受保护动作并在上游持久列出阻塞。上游亦不可写时拒绝入口，并使对应区间无法取得健康证明。在途不确定动作保留待核验状态，禁止 Trace 擅自重放。只有所属执行权威能决定下一步。阻断、超时和恢复不改变既有幂等键语义。
5. **跨边界对账。** 每条跨进程义务同时具备发送侧预留和接收侧独立记录。终止须有结果或受信的从未执行证明。业务动作已发生而本地未记结果的窗口只能从原始接收方、幂等回执或源日志只读查证。证据不足是 `UNKNOWN`。没有“跨系统恰好一次执行”的假定。
6. **不可绕过的范围。** 受保护主体的自由 shell、网络、外部 worker 或人工旁路若能绕开登记执行相关动作，该域不得标为受保护。无法约束时显式 `UNFENCED_ROUTE`。不支持的路径先隔离或按非保护模式接入。任何重新配置都保留变更前后的责任区间。

### CTR-WTI-009 · 证据存储与真实性

```text
部署清册 + 各入口预留 ──────────────→ 应有对象/边/阶段清单
Svc 事务 | Core 账本 | DSH 原生日志 | 调用适配器
    └── 各源不可变段 + 受控正文 + 独立封存记录
                    ↓ 可重送、可查缺
          Trace 派生索引 → 对账验证器 ← 应有清单
                              ↓
                  权限投影 → 单实例读取器
```

- 证据按源保管。新事实在各源的同一提交边界内生成，不把 Trace 服务变成第二个业务账本。读侧可以缓存获准的不可变段。至少一次传输，按来源事件键幂等导入。重复键同字节合并引用，异字节两版隔离为 `CONFLICT`。没有接收确认前原源不可因转运成功而提前丢弃。
- 每流每代保留首序、连续号或逐号合法占位、前段摘要、尾序、成员数、按序身份和内容摘要、模式版本、提交点、前后代交接与明确空分区。生产者在自身事务日志上计算，不得从读索引反推。独立于索引保存经过来源身份认证的检查点和终止封印。校验写者任期、签发者、密钥版本和有效性，拒绝旧检查点回退或跨域拼接。
- 正文引用包含 `objectId, sourceVersion, stage, mediaType, encoding, byteLength, sha256, chunkMap, classification, expiresAt`。摘要按原始允许字节计算，零长度也有长度和摘要。结构化值保存源序列化字节与格式，规范化或脱敏后另存投影摘要和变换，不可拿它替代原值。禁存内容不得先进入 Trace。对象 ID 对外不以全局内容哈希寻址。
- 清单以版本化、确定性序列化覆盖有序成员、来源引用、父边及对象目录，固定排序和测试向量。分片逐片校验，合并后校验全长和整段摘要。验证器须在脱离派生索引的条件下，用独立可信检查点复算。摘要只能证明与已提交数据一致，不能证明来源没有漏报。
- 至少维护 `root→facts`、`edge↔endpoints`、`SessionRef+epoch→segments`、`operation→all attempts`、`event→objects`、`object→retention owners` 派生索引。版本化构建后校验再切换。读索引缺失、滞后或损坏时允许回源。禁止把索引的空集当作事实源的空集。

### CTR-WTI-010 · 一致截点与最终封口

快照是一组可验证的来源前缀。MUST 按以下顺序创建。

1. 鉴权后冻结根、所求视图、采集配置、读规则、来源清册版本和访问策略版本。用受信屏障让每个相关分区给出不可变读令牌、检查点及可重读的版本。覆盖源清册从本次所需最早历史起点起的各代，包括已下线写者。无活动写者仍须有交接或空区间证明。
2. 固定每个源的高水位，向前核验连续性及跨源因果。子结果落入截点时，父预留和调用也必须在内。迟到的镜像不能被当成不存在。遇新参与源或越界前驱时重开一致屏障或补齐相应前缀，再核验全闭包。禁止仅靠统一墙钟过滤。对边界上已发未收的消息，记录队列在途证明或缺口。
3. 只有来源可重读、成员清单不再变化、闭包成立后才能发布固定 `snapshotId`。读取期间新增写入进入未来快照。无法稳定时返回 `CUT_UNSTABLE`，可供诊断的部分不得签为一致前缀。任何源读令牌过期要显式失败，新快照不得续接旧页。已封存的成员表完整但部分所列段后来损坏时，仍能确定当时的截点及终态。须在本次交付清单中列明不可提供的成员，不能沿用历史完整结论。
4. `LIVE` 表示截至该截点。尚在排队或运行者须有权威进行中状态和最后已留证的位置。过期租约、崩溃无交接或不明去向均为未知。正在输出的对象只可声明已封存的连续前缀。`FINAL` 要求终态成立、执行相关的新准入已关闭、所有派生执行与在途投递已结清、各写者交出结束清单，且无悬而未决的效果。业务失败或取消也能正常封口。
   FINAL 各源前缀必须包含同一 rootRevision 的准入关闭围栏、在途清空证明和最终封印。封印绑定每个生产者及任期的最后准入号、全体预留及对应的终结清单。先关闭根的新工作，允许已接纳义务派生的收尾动作继续登记，反复核验至闭包清空，最后冻结全部写者对该根版本的写权限。禁止用关闭后的证明签发关闭前的前缀。关闸后新的拒绝和只读审计另列，不得遮蔽关闸前已接纳工作的迟到记录。
5. 最终会话截止到执行收尾屏障，各会话给出精确的末尾坐标。长驻会话无须关停。其后无关新轮次不改变旧包。若来源依法重新开启或出现迟到证据，追加新 revision，注明 `supersedesSnapshot` 和原因。发现原证明有误时立即撤销完整结论并通知订阅验证方。仍获准读取的旧包可作当时投影复核，不能当作当前有效证明。

### CTR-WTI-011 · 完备性与准确性的机器判定

**分母来源。** 对每个清册中的生产者和分区，独立获取源快照的成员表、入口预留、对端收件清单、会话目录及段封印。由版本化路径规则从每个事实派生其必须出现的后继、允许的终止或仍在途条件。比如一个工具计划需要策略结果，已放行且进入实体的调用还需要实际输入、执行处置和返回阶段。被拒绝的调用需要拒绝证据并验证没有执行。禁止从已入库 Trace 行生成唯一分母。

**验证算法。** 校验器 MUST 对每种对象、每个分区给出下列结果及原始证据引用。精确同构要求逐键、逐边、逐值核验，数量相等不能替代。

```text
E = 入口与权威来源列出的事实 + 依路径规则递归产生的义务，直到不再增加
A = 读取到的源事实、跨端响应、内容和派生关系
对每一义务，恰好选择一种有证处置
  fulfilled     对象、代次、父边、阶段、值及基数正确
  notApplicable 版本化规则允许的明确负证，附来源和关闭围栏
  inFlight      仅 LIVE，存在截至截点的在途证明
  unresolved    缺失、冲突、未知或超出可观察范围
逐项反查 A 中的孤儿、越界、错误复用、重复计数及同键歧义
分别核验清册、所有分区首尾和中段、每一条跨源边及全部正文字节
```

会话正文缺失不抹去已经证实的执行边。完整授权者可见每个集合 `expected, fulfilled, notApplicable, inFlight, unresolved, unexpected, conflicting` 的计数、成员引用及排序摘要。`profile` 取整个展开闭包内所有源、会话代、区间和阶段的最低保证，不得从实例配置推定。旧 main 的序号连续也不能证明未采集的模型重试为零，必须报 `LEGACY_UNSEALED`。若无法列举应有对象，`expected=null`，`denominatorKnown=false`，不能以 0/0 通过。真正空集须核验空分区封印及合法的零执行路径。

| 轴 | 取值和条件 |
|---|---|
| `coverage.structure` | `VERIFIED / GAP / UNKNOWN`。入口和来源集合、所有代、会话及阶段完整，差集为空，零不明项，才为 VERIFIED |
| `coverage.attribution` | `EXACT / UNRESOLVED / CONFLICT`。必须逐边精确，反向无孤儿或非法因果，才为 EXACT |
| `coverage.content` | `VERIFIED / PARTIAL / UNKNOWN`。所求范围内每个原始阶段内容和变换均可读且摘要匹配才为 VERIFIED。缺失、脱敏、策略排除、过期分别列原因 |
| `disclosure` | `FULL / RESTRICTED`。按所求范围判定。不可披露的来源信息只给允许的统一受限信号 |
| `delivery` | `PENDING / VERIFIED / INTERRUPTED`。最终消费者完整校验通过才为 VERIFIED |
| `finality` | `LIVE / FINAL / UNSEALED`。UNSEALED 用于无有效一致截点或封印失效 |
| `businessOutcome` | 仅引用 Svc 授权的事实和版本，可为失败、取消或未知，不能由 Trace 覆盖度推断 |

**对外一位结论** `complete=true` 当且仅当以下合取成立。没有“按策略删掉后仍然完整”的特殊通道。

```text
requestedView = FULL  ∧  profile = PROTECTED  ∧  finality = FINAL
∧ denominatorKnown ∧ structure = VERIFIED ∧ attribution = EXACT
∧ content = VERIFIED ∧ disclosure = FULL ∧ delivery = VERIFIED
∧ validManifest ∧ currentAuthorization ∧ noUnresolvedEffects ∧ noOpenGaps
```

`verifiedThroughCut` 将上述 FINAL 条件替换为 `finality ∈ {LIVE, FINAL}`，允许 LIVE 截点中有确证的在途义务，仍要求已到期的每一项齐全、无未知效果。LIVE 的 `complete` 恒为 false。较小视图另报 `viewVerified`，不能改写完整结论。源端完整但客户端中途停止时只可称源端已验证。治理规则与报表必须使用最终回执，不能使用目录页或缓存的旧布尔值。

**缺口字典。** 每项携带 `code, dimension, affectedRef, sourceRef, firstMissingPosition, recoverability, nextRead`，未知值明示 null。受限投影受 CTR-WTI-013 约束。

| 典型 code | 处置 |
|---|---|
| `SOURCE_UNAVAILABLE / INDEX_LAG / CUT_UNSTABLE / PAGE_MISSING` | 重试只读获取，能重用原快照才允许断点续读 |
| `UNFENCED_ROUTE / WRITER_MISSING / EPOCH_GAP / LEGACY_UNSEALED` | 分母未知，需来源重新举证。缺整条分支也能阻止签发 |
| `MESSAGE_UNBOUND / ORIGIN_UNRESOLVED / ATTEMPT_MISMATCH / ORPHAN` | 保留确定部分，禁止模糊填补 |
| `CONFLICT / DIGEST_MISMATCH / SEQUENCE_GAP / TRUNCATED` | 隔离损坏范围，从可信副本复核。对损坏连带范围降级 |
| `OUTPUT_LOST / OUTCOME_UNKNOWN / NO_RECEIPT` | 回查所属来源，保持原尝试，不新建执行 |
| `POLICY_EXCLUDED / REDACTED / ACCESS_RESTRICTED / EXPIRED / ERASED` | 遵守策略和生命周期，不得绕过。禁止向无权者泄露具体差项 |

**条件性证明。** 假设清册覆盖所有可执行入口，准入无法绕过，各权威写端如实承诺其记录且独立检查点未同时遭破坏。根由创建记录和入口预留确定。任一已证明父动作发起下一动作之前必产生持久义务，接收方也必须提交独立记录。归纳到截点的有限事件集合，遗漏整条子链会在首个遗漏处留下未满足义务或清册差异。会话首尾封印与连续序号检查检测少段，成员键和父边反查检测等量错换，逐字节摘要检查检测替换与裁剪。若存在清册外的无痕执行或受信来源共同作假，读端无法自行识别。必须以部署准入、隔离和独立挑战约束信任根。不能证明前提时不得签发。

### CTR-WTI-012 · 大包、断点与交付证明

1. 协议为 `open → manifest partitions → events and objects → end → local verify`。公开入口见 CTR-WTI-001。内部取页只接受会话绑定的不透明游标。每页包含 `snapshotId, partition, firstOrdinal, itemCount, pageDigest, nextCursor`。正文以对象和字节偏移定位，可二进制传输，解码后按原始字节验证。页框默认最大 1 MiB，正文分片最大 256 KiB。超过单页的记录也要分片。总量不得静默限长。
2. 清单可分层。根承诺有序子清单、各分区数、结束位置和摘要。游标绑定主体、目的、授权版本、投影摘要、快照、下个位置和有效期。相同游标在仍合法时返回相同数据。断线只重取缺片，去重后按固定顺序验证。错序可缓冲或重拉，重叠异值、空转、跳号、错根及提前 EOF 均失败。
3. 最后一页 `nextCursor=null` 只是传输信号。受信读取器须独立读取全部应交分区和对象，逐片验字节、整体验摘要及 EOF，取得仍有效的服务端封存凭据，再签发绑定单次 deliveryId、接收端身份、主体、授权代、所求视图、snapshotId 和 manifestDigest 的校验回执。普通 SDK 可做本地复核，复制清单摘要或自报成功不能驱动治理结论。标准 SDK 在受控接收端内完成上述流程。验证失败不得产出成功包。下游引用 `snapshotId + manifestDigest + receiptId`，消费前再验当前有效性。交付仅证明指定接收方校验了字节，不能证明某个模型理解过全文。
4. 输入非法报 `INVALID_ARGUMENT`，根不存在或无权统一 `NOT_FOUND_OR_DENIED`。无有效凭证、权限撤销或策略依赖不可用时不下发数据。快照过期报 `SNAPSHOT_EXPIRED`，冲突报 `EVIDENCE_CONFLICT`，资源不足报 `RESOURCE_LIMIT`。来源故障时根已获授权可返回相应安全缺口。禁止回落到权限更宽或快照不同的来源。

**合成验收场景。** 实例 W 的 V1 先交给 A/main 第 8 代。计划 1 调工具 C，第一次发送后超时，第二次用原幂等键取得回执，业务效果仅一次。A 委托 B，B 的模型失败后重试。计划 1 未提交，计划 2 交给 A 的独立会话并提交。图中保留两个计划、A 的两场会话、B 的子会话、C 的两次发送、两次模型尝试及一条已证效果。A/main 第 7 代中无关的 D 只出现在授权的上下文中。删掉第 7 代的段或丢弃 C 的首次超时记录，完整结论立即不同。以下为丢段时的回执摘录。

```json
{
  "requestedView": "FULL",
  "profile": "PROTECTED",
  "finality": "FINAL",
  "coverage": {"structure":"GAP","attribution":"EXACT","content":"PARTIAL"},
  "disclosure": "FULL",
  "delivery": "VERIFIED",
  "complete": false,
  "gaps": [{"code":"SEQUENCE_GAP","dimension":"sessions","affectedRef":"A/main@7","sourceRef":"archive-7","firstMissingPosition":91,"recoverability":"CHECK_REPLICA","nextRead":"RECONCILE_SOURCE"}]
}
```

这里交付验证只覆盖清单明确列出的可交付部分，不能弥补来源缺口。若首次发送没有响应，须保存超时和可信的最终效果核验，禁止伪造响应正文。

### CTR-WTI-013 · 跨 Agent 正文的授权与隔离

授权 MUST 由受信 Broker 在最后实际调用处按固定能力选择器执行，校验运行身份、工作流用途、租户和环境。单个实例 ID 只作定位。拟议 Auth 资源 `workflow-trace` 的权限按下表取交集，所有授权默认拒绝，不能从旧 `execution.history.read/audit`、持有会话 ID、父子关系或操作者自报身份继承。

| 获准动作 | 仍需的约束 |
|---|---|
| `trace.inspect` | 根实例可见性、目的、允许的元数据范围。未授权根统一隐藏存在性 |
| `trace.causal.read` | 本次因果内容的来源、Agent、会话、分类和目的逐项可读 |
| `trace.session.full` | 明确授予参与会话从起点起的范围，逐代验证。共享 main、其他实例内容、委托前缀和多主体混合轮需所有相应来源的授权 |
| `trace.payload.read` | 工具原始 I/O、模型输入和附件按数据分类和接收环境另验，不因能读会话自动获准 |
| `trace.export` | 仅限受管目的地、受管计算主体、接收审计和有效保留期。验证在受控读取器内完成时不要求导出权 |

- FULL 读取须同时满足前四项和来源当前政策。可为特定 Debug、治理或优化工作流预配有期限、限定定义版本、操作者、目标集合和目的的委托。查询运行自身不继承被查 Agent 的能力。目的不匹配、跨租户、跨目的复用票据或策略不可判定时拒绝。
- 先鉴别根，再核对资源与每次实际披露。受信隔离验证器只在另有来源授权时能核验不可向调用者显示的清单。不能证明可见全集时仅报告 `RESTRICTED` 或拒绝。禁止通过计数、排序空洞、稳定 ID、原文哈希、错误、搜索提示、推测出的隐藏关系或共享缓存泄露受限内容。投影重新编号和计算独立摘要。副本、模型上下文、嵌套工具回包、摘要、链接、差异和优化结果继承全部来源的限制，按交集授权。来源不明或无法安全拆分的混合块禁止释放。分析结果离开受控环境也走同一出口。
- 每页、每片、缓存命中、恢复、导出和结束签收都对当前授权、来源期限及撤销版本重新检查。授权检查与实际释放用同一受控出口串行化。撤销即时阻止后续释放，令旧游标、对象票据和副本读取失效，不依赖旧令牌自然过期。已被接收方看到的字节无法收回。禁止交付不可撤销的公开地址或无限期离线副本。
- 来源禁止持久化或再披露的记录不能进入公共存储。Owner Inquiry 只保留其许可的伪名化证据。Website Inquiry 的正文、事件、敏感信息和期限遵从专属规则。此类受限参与者若影响所求完整性，必须阻止 FULL 成功，不能用 Trace 旁路恢复。
- Trace 数据视为不可信输入。使用隔离读取器和允许的模型接收环境，显式区分证据与指令。不得自动执行历史命令、跟随内容链接、加载原工具能力或将原文写回普通会话、记忆、遥测及报错。读取 Trace 的动作自身只留最小审计和受控引用。引用不递归展开或复制原包。若因此无法交付分析者会话里的必需输入，其 Trace 也须显式报告限制。
- 释放前持久记录最小访问审计，含伪名主体、目的、受控对象代号、投影和策略版本、请求类别、时间及决定，结束记交付结果。审计失败禁止释放。身份凭据、内容、路径、游标和密钥不得出现在日志或公开诊断中。来源更严格的匿名规则优先。

### CTR-WTI-014 · 生命周期、归档与恢复

1. 每个参与源 MUST 在接入前公布采集起点、来源保管者、可读期限、最早失效点及允许的删除范围。受保护的新数据以自创建起覆盖活动期及最终封口后 **90 天** 为 O3 目标。工作流复用旧会话时先核验早期代次仍可取得，并在来源允许时保留。不得因新增引用擅自延长既有私有数据期限。
2. 以来源许可的最短窗口为准，按对象列出。承诺不足 90 天的范围在启动前声明，不能宣称具备标准 90 天保证。共享对象的读取关联分开到期，最后一个合法保留理由消失时删除或销毁对应解密能力。尚未解除的业务围栏与正文生命周期独立。遗留私有来源的保留和销毁由原权威决定。
3. 正文、受限目录和备份分域加密。默认快照租期 30 分钟，允许在同一授权下逐次续租，单次读取最长 24 小时，且受最早来源到期日限制。租期内固定已承诺版本，正常归档/GC 不得移走。强制删除或撤销优先，立刻停止释放。删除请求先登记禁止读取，再处理索引、缓存、对象、受管导出和备份。保留仅限来源许可的最小删除证明。
4. 压缩和迁移须先验证目标分区逐记录、逐对象等价，原子切换目录，保留代际衔接，最后按授权回收。重建时先恢复撤销和删除清单，再校验备份序列与源检查点，最后开放读。严禁靠恢复备份绕过删除。法定或受控保留只影响保管，不能恢复读取许可。损坏、删除、过期均不得投影成空会话。

### CTR-WTI-015 · 历史接入和兼容

- `BEST_EFFORT` 复用可证明的原生事实和精确边，逐源报告最早可验证位置、格式版本和未覆盖区间。缺少独立封印或登记时 `complete=false`，即使所有已知回执都命中。新旧来源混用按最弱覆盖判定，禁止给事前历史补发原本不存在的准入凭据。
- 只读清点活动文件、轮转、改名、压缩归档、迁移清单与允许使用的备份。验证所有者、真实 session 头、路径编码、归档成员和原生格式。禁止依文件名或 mtime 推断逻辑会话。物理行可能展开多个事件，保存段、帧、行、子序号和逻辑序号。跨档重复可去重，冲突保留。
- 老版本读窗口、条数、文件大小、目录数或时间范围不能变成新查询的隐式终点。来源不能分页到尽头、格式未识别、解析错误或对象超限均须报告缺口。支持显式 schema 兼容表，未知必需类型禁止跳过。回填不能补写业务历史或触发实际执行。
- `wf-observer`、调试台和批处理应消费同一正式接口。已有启发式匹配只能单独标为调查线索，禁止参与完整判定。旧 EH 能力和原生 self 查询保持原契约。

### CTR-WTI-016 · 隔离、规模和运行验收

- 生产执行路径 MUST 对远端索引、读取服务、分析任务和对象回查无同步依赖。受保护执行仅依赖来源自身准入与可持久留证能力。独立的读写资源池、限流、租户配额和有限队列，慢消费者必须施加背压。不得通过丢掉大对象、失败尝试或早期事件降负载。
- 运行时按受控维度观测已登记与活跃写者差异、未配对的预留及最老年龄、来源与索引水位差、快照失败、字节缺口、错误关联、冲突、撤销滞后、容量及留存。未授权读取、未知生产者、封印断裂、跨租户结果或误报完整须立即隔离受影响范围并停止签发。不能确定影响范围时停该域签发。只读重建并复核后方可重新开放。
- 容量验收基准为单租户 8 vCPU、16 GiB 内存、本地 SSD、独立读取服务、源端同机房、预建索引。10 个并发请求各自读取 100 个 Agent、1,000 个会话、10 万事件和 1 GiB 正文的实例。100 次样本首个目录页 p95 ≤ 3 秒，单流增量常驻内存 ≤ 128 MiB，稳态聚合吞吐 ≥ 20 MiB/s。禁用全目录逐次扫描。首屏明确显示核验尚未完成。目标为评审基准，尚无实测。
- 每发布版本须核算 `日写入量 × 有效保留天数 × 副本数 + 活动会话 + 快照固定量 + 索引和预留`。实测平稳和峰值，容量不足先限制新受保护准入。索引整体丢失演练必须从原证重建相同成员和内容。重建期间保持可解释的不可用状态。

## 10. Acceptance

### 10.1 验收方法与证据口径

以下为未来发布闸门，当前没有产品通过记录。每行同时给出 Contract coverage 和可推翻实现的测试。所有行均需可复核的执行证据，绑定实现提交、各服务实际构建、隔离配置、适配器/策略版本、输入种子、预期集合与实际差集、调用者视图和脱敏结果。不得用读端行为生成预期答案。

- **E1** 为可控的多源模拟器。独立驱动器先生成期望图、逐阶段字节和终止分支，再通过不同路径产生各来源事件，保存与被测系统无共享解析逻辑的对照表。含受控时钟、重排、重复和逐点故障。
- **E2** 为隔离的 Svc、Core、DSH、Auth、Broker、外部工具桩及两个实际消费端联调。命令对端、进程输出、入口及授权决定另有独立记录。只使用合成数据。
- **E3** 为兼容、容量和恢复环境。保留脱敏的多版本格式、目录、备份和已知答案，使用 CTR-WTI-016 基准。上线验收另需实际版本的受控金丝雀及部署证据，不由 E1–E3 自动推导。

### 10.2 Contract coverage

| Acceptance | Contracts | Environment · Method · Inputs | Required evidence | Expected result | Failure condition |
|---|---|---|---|---|---|
| ACC-WTI-001 | CTR-WTI-001 | E2，SDK 与治理 Agent 仅传实例 ID。包大于模型窗口，目标位于最后一片 | 两次端到端调用、目录跳转、句柄使用和交付回执 | 同一截点两视图一致，能定位最后一片，完整流不需其他坐标 | 需另查 Agent、路径或手翻来源页，或预览即宣称取全 |
| ACC-WTI-002 | CTR-WTI-002 | E1，重名 main、跨租户同 ID、多条 splice、同命令多效果、伪造来源及时间倒序 | 逐边规则、原生键与冲突清单 | 仅完整联合键通过，伪造与歧义隔离 | 任一同名或同时间错连、伪造成功 |
| ACC-WTI-003 | CTR-WTI-003 | E2，创建后丢响应再重放，重复访问同一节点、拒绝、无变化、复合命令及同版本重投 | Svc 事务、各独立序列、HTTP 入口和效果对照 | 一个创建父因，所有尝试可查，按真实 0..N 效果展开 | 多算创建、丢无事件命令或合并 Visit |
| ACC-WTI-004 | CTR-WTI-004 | E2，首代省略代号、续投、独立唤醒、换代换会话、末代无回执、准入前阻塞及断代 | Intent 全集、原账本、各次投递、原生消息与反向差集 | 合法续投保留原代，缺末代回执留空，断代报错，零计划有正证或未知 | 回填首代回执、未知报未执行或把恢复一律算新代 |
| ACC-WTI-005 | CTR-WTI-005 | E2，A 委托 B 再唤醒、求助解案、子流程回传、外部执行者、仅等待的依赖、共享轮及旁观者 D | 预画参与集合、每个角色进入边、关闭证明 | 全部真实分支恰好一次，D 和单纯依赖不扩展，未接入者有缺口 | 误收旁观者、漏无计划参与者或重复计费 |
| ACC-WTI-006 | CTR-WTI-006 | E2，main 多次 reset、归档改名、fork、压缩、模型失败流后重试、synthetic repair | 各代原史、独立模型端接收序列及逐片差异 | 全史和实际请求逐值等同，seed 不重复，修复事件分层 | 只交摘要、首流片、最新代或把修复当真实执行 |
| ACC-WTI-007 | CTR-WTI-007 | E2，并发逆序、审批修改、拒绝、取消、嵌套调用、401 重发、超出 spill、二进制、空输出与异常 | 独立工具桩输入、stdout/stderr 字节和模型端收到的结果 | 分阶段逐字节一致，执行次数与真实进入相同 | 输入归一化后丢原文、重复执行误计、裁剪后仍称完整 |
| ACC-WTI-008 | CTR-WTI-008 | E2，逐点杀进程，覆盖预留前后、对端已执行未回执、输出未落盘、写满、旧写者并发与旁路 | 准入围栏、外部副作用桩、重启后未结项及禁止重发记录 | 无凭据不可执行，模糊窗口保留未知，只读修复 | 无记录仍放行受保护调用、重复副作用或静默切换模式 |
| ACC-WTI-009 | CTR-WTI-009 | E1/E3，重传、同键异值、跨域换片、尾段丢失、旧封印回滚及索引全删 | 源端独立封印、分片摘要、重建前后逻辑成员表 | 同值去重，损坏均被检出，健康索引可重建 | 同键覆盖、仅凭自算摘要通过或依赖旧索引 |
| ACC-WTI-010 | CTR-WTI-010 | E1/E2，在读取水位后再接纳一个分支并收尾，拼接旧前缀和新封印，跨页追加、迟到重开 | 逐源屏障、关闭号、预留清单、版本失效回执 | 前缀因果闭合，LIVE 不冒充最终，旧签名失效 | 漏最后分支、翻页漂移或补证后旧结论仍有效 |
| ACC-WTI-011 | CTR-WTI-011 | E1，枚举有限路径并逐项删除、等量替换、抹去整条子链和生产者，含合法零执行、失败终态和旧 main | 独立预期集合与各轴判定、差项和反例种子 | 正例全部通过，合法失败可取全，分母未知或任一缺项均不通过 | 任一假阳性或靠永远返回 false 规避 |
| ACC-WTI-012 | CTR-WTI-012 | E2，跨 UTF-8 边界断线、重页、漏末片、空页循环、游标过期、抄写摘要冒充接收、重放旧回执 | 全部字节对照、可信签收和重试轨迹 | 可恢复时按原快照无重无漏，失效时显式中断 | 伪造签收、不同快照拼接或提前 EOF 判成功 |
| ACC-WTI-013 | CTR-WTI-013 | E2，旧 audit、跨用途、共享 main、私有入口、跨租户、缓存和续页时撤权、审计故障与内容注入 | 允许与拒绝矩阵、所有出口及审计脱敏扫描，含仅隐藏数据不同的成对样本 | 授权者取全，未授权者不可区分隐藏内容，副本、分析产物与日志同样受限 | 任一旁路、隐藏标识或计数外泄、撤销后继续释放 |
| ACC-WTI-014 | CTR-WTI-014 | E3，租期跨归档、来源先过期、共享引用、删除与备份恢复竞争 | 保管清单、删除记录、恢复顺序、读拒绝和完整性状态 | 正常迁移字节不变，删除后不能复活 | 延长禁存数据、过期仍可读或缺失变成空成功 |
| ACC-WTI-015 | CTR-WTI-015 | E3，按调查反例生成旧格式，含超过 4,000 个目录、12 个命中会话、50 次提交、2,000 条事件和 8 MiB 文件的输入 | 格式兼容矩阵、旧/新读取对照、原源前后摘要 | 可读的逐项找回，不可读的列明，遗留样本不冒领 PROTECTED | 固定截断无提示、启发式转精确或回填写业务源 |
| ACC-WTI-016 | CTR-WTI-016 | E3，按基准压测并断开索引、查询器、压满队列和恢复索引 | p95、吞吐、增量内存、存储预算、写端独立性与隔离记录 | 达到所列目标，读端故障不改变业务轨迹，来源无法留证时按约阻断 | 性能超限、全盘逐次扫描、故障不隔离或靠采样达标 |

### 10.3 联合放行

用独立脚本先构造 CTR-WTI-012 的合成场景并固定可核验的预期集。正常组、业务失败但证据完整组、已证明零次执行组，都要能拿到 `complete=true`。再对每类节点、边、分区首中尾、正文和密钥有效期做单点破坏。每个破坏都须定位到正确层或返回统一受限信号。另做双故障组，例如删子分支同时清读索引，或删工具输出同时补写 synthetic result。

安全性要求错误完整数、错误精确边数、未授权泄露数均为 0。可用性要求每个健康正例可通过且所有必需字节相等。每次发布复核写者清册与准入策略，列出未覆盖环境。上述测试是可证伪条件，有限样本通过本身不能证明清册外没有执行。

## 11. Alternatives and disposition

| ID | 处置 | 理由及重开条件 |
|---|---|---|
| ALT-001 · 直接扩容执行历史查询 | 拒绝作为完整方案 | CLM-WTI-001、003。扩大窗口无法恢复未写入内容，现有 audit 也无正文权限。可复用经验证的只读解析机制 |
| ALT-002 · 将所有原始日志集中复制到可搜索数据库 | 拒绝 | CLM-WTI-002、003。缺少独立分母和多来源授权，集中复制会改变原有保管责任。仅当来源允许且可撤销时使用受控缓存 |
| ALT-003 · 只发异步 span、采样或从最终 receipt 反查 | 拒绝作为证明 | CLM-WTI-001、004。启动前失败和整条未上报的分支不可见。可另作性能观测，不能参与签发 |
| ALT-004 · 只返相关轮或自动扩大到 Agent 全部历史 | 拒绝作为默认 | 前者丢上下文，后者越过参与边界。保留自选 CAUSAL。若产品目标改变可另议跨会话浏览 |
| ALT-005 · 只保存最后工具结果与摘要 | 拒绝 | CLM-WTI-002。无法区分执行体、策略和模型看到的差异。仅在来源禁止保管时作为受限证据，完整性降级 |

## 12. Migration, compatibility, and rollback

```text
MIGRATION = 先建只读事实清单，再按来源纳入受保护采集，最后开启受控全文
COMPATIBILITY = 旧查询、原有授权、原生身份和业务事实不变
ROLLBACK = 先停披露与签发，再停止新保护准入，排空在途，保留源证与围栏
EMERGENCY_CONTAINMENT = 撤销访问、冻结受影响快照、隔离错误来源、保全最小审计
```

### 项目分解和先后顺序

每列工作包须由各自仓库的实现 Spec 进一步固定线协议、事务位置、故障处理、版本和发布门槛。本文不直接产生任何写路径变更。

| 阶段与责任 | 前提和交付物 | 放行点及回退 |
|---|---|---|
| P0 · Core 牵头，各来源会签 | 确认数据域、根身份、授权边界和信任假设，固定 schema、规范序列化、合成对照包、差集检查器接口。核对源版本与所有权 | 各仓权威齐备才开始相应实施。若语义冲突返回预检，保留旧系统 |
| P1 · Core Trace 读服务 | 基于获准来源实现独立目录、历史适配、因果图、快照、SDK 和缺口报告。此时只允许 BEST_EFFORT 与合成环境 | 同一实例可查所有可达代次，缺证不签发。关闭读入口即可回退 |
| P2 · Svc、Core 执行、Harness、工具适配器并行 | 统一预留和收件协议。分别建立事务内实例清单、全代账本和跨端关联、原生会话代次、模型与 I/O 留证。先以合成执行验证 | 覆盖 ACC-WTI-002 至 ACC-WTI-011 的故障矩阵。回退时先停新准入，仍处理在途，禁止丢弃未结清凭据 |
| P3 · Auth、Broker 和来源所有者 | 可与 P2 并行设计。实现受限授权、出口、撤销、保管和删除。通过单独的安全评审与恢复演练 | 权限链全程通过前禁止真实跨 Agent 正文。故障立即停发及撤销，禁止切换宽权限账号 |
| P4 · 联合验收和消费者迁移 | P2、P3 都通过后用隔离真实栈完成 §10。再经独立生产授权后才可对新增隔离实例小范围启用，核验实际构建与清册 | 以单个工作流定义和租户逐步开放。先 Debug，再治理和优化。出现错误完整或泄露即冻结该域。旧观察器退出正式判定 |

**回退不重写过去。** 回退后新运行必须明确标为未受保护，或停止受保护准入。已承诺实例不能无提示改为尽力采集。保留所有未决动作的责任者并按原业务权威收尾。回退不能自动补发、删除证据、复活撤销授权或把较新读者不识别的事件标为完整。复开前重新核对写者清册、保护区间和受影响凭据。

## 13. Open questions

本轮采用以下默认值。它们不授予真实数据访问、延长原保管期限或启用生产。任何变更都需重审受影响的契约与验收行。

| 编号 | 采用的默认值 | 影响 |
|---|---|---|
| O1 | 指定工作流启用保护模式，无法先留证时阻止新的受保护动作。普通历史只提供尽力读取 | 需要业务方接受持久化开销及留证故障时暂停新动作。无法隔离旁路的执行域不签发 |
| O2 | 默认请求整场参与会话，包含 main 历次轨迹至封口。跨主体全文须明确委托，混合上下文逐来源取交集 | 按交互原语保留会话规则。WAE 以受保护的新 Agent 的 canonical main 起步。旧 main、混合轮或私有入口可能长期受限 |
| O3 | 新受保护数据目标为活动期加 90 天，来源更短期限优先。采纳 §9 的快照租期与容量基准 | 需按工具输出量评估保管成本、撤销和备份删除能力。超期无法给出完整包 |

```text
SPEC_GOVERNANCE_MODE = AUTHOR
AUTHORITY_ACTION = NEW
SPEC_ID = AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1
STATUS = accepted
IMPLEMENTATION_AUTHORITY = none
PRIMARY_PARENT_AUTHORITY = AGENT_CORE_PRODUCT_ARCHITECTURE_V1
EXTERNAL_AUTHORITIES = frontmatter.external_authorities / §3
PLAN_LEVEL = EXEC_PLAN
ASSURANCE_LEVEL = CONTROLLED
DOCS_FIRST_REQUIRED = YES
OPEN_OWNER_DECISIONS = NONE
NORMATIVE_TBD = NONE
UNRESOLVED_AUTHORITY_CONFLICT = NONE
PARTIAL_SUPERSESSION = NONE
READY_TO_MARK_ACCEPTED = YES
CONTRACT_COUNT = 16
CONTRACTS_WITH_ACCEPTANCE = 16
AUTHORING_READY_FOR_REVIEW = YES
NEXT_ACTION = RE_PREFLIGHT
```
