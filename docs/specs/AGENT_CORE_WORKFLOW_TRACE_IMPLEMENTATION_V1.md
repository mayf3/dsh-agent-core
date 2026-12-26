---
spec_id: AGENT_CORE_WORKFLOW_TRACE_IMPLEMENTATION_V1
status: accepted
accepted_by: "Codex Root as expressly delegated maintainer for Workflow Trace"
accepted_at: "2026-12-26T01:54:36.251963+00:00"
accepted_proposal_head: 1da66f18db371108d4cf145f70c5123b6057e4bf
independent_review_sha256: 0f25da5432c93d60f6f955ceb4b74b2465e0994f8a407c49dcfe60f76474c41a
acceptance_base: d2d47a87ab2cf87e84dcbe107cfce29ff5c46bc4
acceptance_scope: "Effective upon merger to main. Only contracts within this document's authority. No production apply, new live grants or private-history access."
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: NEW
date: "2026-12-26"
candidate_base: a34dc67dc4bf2ca732c2a1b00929c598e038f25b
integration_base: 29d9c58032d8ed6b25f4747f8aebd66bdc43e7ca
reviewed_design_input: 6a82e25332d6a17717fa38b8bf88da70cdc53314
design_input: AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1
external_architecture:
  repository: mayf3/svc-workflow
  authority_id: SVC_WORKFLOW_ARCHITECTURE_V0_4_11
  revision: ecac11c2a986d4e16546edcc19a4d5a278398523
  relation: constrained_by
scope:
  - workflow-trace-source-journal-and-runtime-admission-adapter
  - workflow-trace-evidence-reconciliation-and-snapshot-coordination
  - workflow-trace-broker-exit-and-verified-reader
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_WORKSPACE_SESSION_MODEL_V3
  - SCHEDULER_OCCURRENCE_OUTCOME_V3
  - AGENT_CORE_HARDENING_PROGRAM_V1
  - AGENT_CORE_EXECUTION_HISTORY_QUERY_V1
  - AGENT_CORE_SESSION_CENTRIC_EXECUTION_TRACEABILITY_V1
  - AGENT_CORE_AGENT_SESSION_MESSAGING_V2
  - AGENT_CORE_SCHEDULER_RUN_HISTORY_V1
  - AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V1
  - AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5
  - AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2
  - AGENT_CORE_WORKFLOW_GOVERNANCE_CHILD_RETURN_V2
  - AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V2
  - AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1
  - AGENT_CORE_WORKFLOW_HUMAN_GATE_PROTOCOL_V1
  - AGENT_CORE_WORKFLOW_ASSIGNEE_TRANSITION_CAPABILITY_V3
  - AGENT_CORE_WORKFLOW_CHAIN_EVIDENCE_V1
  - AGENT_CORE_OWNER_INQUIRY_V1
  - WEBSITE_HUMAN_WORKFLOW_INQUIRY_V1
  - DSH_MCP_NATIVE_CONVERSATION_V1
external_authorities:
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_PRODUCT_BOUNDARY_V17
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: constrained_by
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_EXECUTION_CONTROL_V3
    revision: ecac11c2a986d4e16546edcc19a4d5a278398523
    relation: interoperates_with
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_VISIT_ACTIVATION_IMPL_V3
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

# Core 实施规范 · Workflow Trace 采集、对账与交付

> 本文件仅在授权接受并合入 main 后授予本仓实现权限。配套来源分别受本仓契约和实际授权限制。受保护签发要求全部适配器合格。本文不授予生产操作或数据访问权限。

## 1. Goal

在被授权且满足来源条件的读端，用 `workflowTrace.read({workflowInstanceId})` 自动交付执行图、参与者完整会话、所有原始阶段 I/O 及逐项核验凭据。预期开发者能从业务提交回到产生它的那一次物理请求，再回到原生工具、模型输入、轮次、会话与上游委托。判不清的环节保持未知。只查一页或查到最终结果不能通过。

## 2. Scope and non-goals

实施范围按依赖方向分为三个模块。写端从不调用读端，验证器没有业务写权限。

| 模块 | 接入位置 | 责任 |
|---|---|---|
| `workflow-trace-source` | workflow-execution、agent-router、scheduler、broker transport、运行时会话适配器 | 本地预留、接收回执、物理尝试、来源段及封存。不得用它决定业务动作是否重做 |
| `workflow-trace-reader` | production-runtime 独立只读装配 | 调度来源快照、查双向索引、展开闭包、比对、投影、分片。禁止把查询结果送入生产调度器 |
| `workflow-trace-access` | Broker 固定能力、隔离接收器、受控 SDK | 最终鉴权、撤销栅栏、出口审计、签收与后续有效性复核 |

不改 EH 查询权限、ASM 精确单轮、PPR 恢复资格、WEC 执行投影与次数、Owner Followup、本人决策、工作流状态、授予或默认存储策略。不得直接读 Svc 数据库、仿造 Harness 原生事件、替用户签收、以查看历史唤醒 Agent，或把 Trace 写成通用搜索、控制或凭据转发服务。

## 3. Authority and dependencies

- Core 父级为[产品架构](../AGENT_CORE_PRODUCT_ARCHITECTURE_V1.md)、[D-008](../decisions/AGENT_WORKSPACE_SESSION_MODEL_V3.md)、[D-009](../decisions/SCHEDULER_OCCURRENCE_OUTCOME_V3.md) 及前言所列 accepted 约束。[Trace Program](AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1.md) 的 CTR-WTI-001 至 016 为项目组合约束。Program 不授予实现权。
- 配套权威为 `SVC_WORKFLOW_TRACE_SOURCE_V1`、`DSH_WORKFLOW_TRACE_CAPTURE_V1`、`AUTH_WORKFLOW_TRACE_ACCESS_V1` 和本文。按共同线规冻结。Harness 的源码参照为 mayf3/deepseek-harness `0a9bc91e9465e3d31944bb13771530d02b5cd89e`。实施前须固定四仓已接受的具体版本、实际适配器版本及验证向量。提案之间不循环自授权。
- Svc 产品边界 V17 和架构 V0.4.11 的定位见前言。多段版本的原生架构 ID 在 external_architecture 单列，保留源标识。现行 Svc 架构 CTR-ARCH-039/040 禁止借子规范新增审计读取、导出和信任范围。新来源能力需上位权威变更。现有受限 GET 不能作为全域。旧 EH、ASM、Owner Inquiry 和 Website Inquiry 的范围不得透过此接口扩大。
- 保护模式要求执行前能因持久化失败阻止新动作。若改变 WEC、PPR、ASM、调度、工具或现有入口任何既定准入、失败或保管语义，须先在各所属仓库完成对应整份继任。关闭栅栏只能作用于获准的新保护通道，绝不能偷偷截断已接受路径。§12 列出放行次序。

### 独立运行域的准入权

本规范只为显式新建、关闭默认路由的受保护运行域定义前置条件。已有实例和接入点不因安装组件而切换。授权建立独立域的本地预留、身份绑定、签封、受控只读 SDK 和成套源验证。部署管理者须在首次受理前固定租户、工作流定义版本、执行和受管读取角色、所有实际提供方、目的地、旧写者隔离、可用容量与保留期。没有原身份和原权限时不得执行。保护域关闭、留证失败或目录不全时拒绝进入该域，已在途操作按原权威保持责任和未知，禁止自行补发或伪称原业务终止。拒绝发生在新增入口、受控适配器或已有允许返回不可用的接缝，不得跳过原 WAL、改原重试预算、锁序、权限或健康语义。没有这种接缝的路径不准注册。对现有渠道只允许独立获准的尽力读取。此为新增运行域的独立选择，不要求改变 WEC、PPR、EH 或 ASM 的原有承诺。

首个可验证配置使用单租户、受控域、预先批准的定义、单一入口、直接派发、面向各 Agent 本人 canonical main 的 WAE、逐次业务工具、已登记模型适配器和可核实的通知接收端。承载身份不能接触另一运行域。启用前要通过独立部署清册与生产者现场负例，证明没有未登记的命令、插件、shell、人工写入口、网络工具、自由子执行、旧进程或可写数据库角色。已登记范围之外的行为禁止事后忽略。不可证明的域即使输出符合预期，也只能给出带原因的非完整结果。扩展定义、多域、历史、工具与 provider 均按本规范重复准入。

按模块和已登记路径分批合入默认关闭的代码。每批逐项交付已实现与未验证范围，禁止把局部源码或关闭开关作为整体验收。一般化发布前须满足 §10 全部适用验收。人类查看器、导出、通用历史回填、现有生产客户授权和部署操作均不在单次受控验收的副作用内。获准测试仅使用临时身份、专有持久目录与隔离服务，不能接管 Owner Followup 消费、代做业务确认或变更生产控制面。

## 4. Current State

`STATE-WTC-001`。2026-12-26，以前言两个 Core 坐标核对。集成基线已合入 canonical main 修正和独立责任链证据契约。下列原记录保留此前的观察坐标。发起与投递有部分稳定坐标，跨源无统一封口和签收。依据 OBS-WTC-001 至 004。本次只看源码及前次已脱敏观察，不把候选版本当运行版本。

## 5. Observations

| ID | 版本、方法、结果、复核位置 |
|---|---|
| OBS-WTC-001 | 前次[只读调查](../investigations/WORKFLOW_TRACE_COVERAGE_20261226.md) §2。669 条计划均可回到 Intent，反向同批 742 个 Intent 只找到 637 个。原生消息命中 583/629。并非同一事务截点 |
| OBS-WTC-002 | 静态读取 Core 基线 [计划与投递](../../packages/workflow-execution/src/ledger-admission.js#L193)、[投递异常](../../packages/production-runtime/src/workflow/run-delivery.js#L44)。存在 delivery_started 预写，也存在只有候选 session 和协调句柄的返回 |
| OBS-WTC-003 | 同基线 [session-seam](../../packages/demo-server/src/session-seam.js#L181) 对 workflow_execution 只接受四个字段，[reset](../../packages/agent-router/src/main-session-reset.js#L171) 可将整个 main 移至 sessions-archive |
| OBS-WTC-004 | 同基线 [Gateway](../../packages/broker/src/gateway.js#L370) 本地校验按 manifest 固定请求 scopes，成功后只传受信上下文。[HTTP 层](../../packages/broker/src/transport/http.js#L169) 401 重发可沿用同一幂等键。不能从一次 handler 返回推断完整请求表或持续许可 |

## 6. Claims and assumptions

- `CLM-WTC-001` SUPPORTED，由 EVD-WTC-001 支持。仅从回执、最新尝试或当前 main 查询会丢失成员。未知差项数量不等于漏派次数。
- `CLM-WTC-002` INFERRED，由 EVD-WTC-002 支持。需要独立的运行时关联、按次权限检查及可核验的来源目录。没有测试部署是否可提供这些前提。
- `CLM-WTC-003` OPEN_ASSUMPTION。所有能产生工作流效果的入口均可由注册的执行边界拦截，受信来源不共同伪造，签收器和出口隔离有效。没有独立证据就禁止保护模式。

## 7. Evidence relations

| ID | 关系 | 强度和局限 |
|---|---|---|
| EVD-WTC-001 | OBS-WTC-001、002、003 → CLM-WTC-001 · SUPPORTS | 样本差集和主线源码给出存在性反例，不推断其他主机 |
| EVD-WTC-002 | OBS-WTC-002、003、004 → CLM-WTC-002 · SUPPORTS | 基线足以排除直接重用旧调用面和传参。新协议效果待联调 |

## 8. Decisions

实施与验收共用以下决定。`DEC-WTC-001` 采用本地预留和来源独立封印，避免 ALT-001 的自证。`DEC-WTC-002` 在满足独立分域授权后提供单 ID 读取，放弃 ALT-002。`DEC-WTC-003` 用因果截点与接收端签收分离事实完整、读取完整与业务结果，放弃 ALT-003。

## 9. Contracts

### CTR-WTC-001 · WTI/1 的交换单位

[WTI/1 交换附录](../contracts/workflow-trace-v1/WIRE.md) 是 CTR-WTC-001 至 009 不可分离的线规。SHA-256 为 `d48babd9e40622c31eb86d28b7a73da7ab6a9ec14007e868c36cdab62ccf5329`。[编码反例和签名向量](../contracts/workflow-trace-v1/vectors.json) 的 SHA-256 为 `2aefe91e8b27d9141d9fcaa95b9679317eddd38031080a71442088b315bfe9df`。向量只验证编码，必须拒绝把其中的测试密钥、未知入口或未受保护截点当作完整来源。

所有适配器 MUST 在启动时验证 `wireProfile=WTI/1`、策略、来源身份、模式摘要、覆盖起点和部署清册。必需字段、类型、签发者、签名、版本或规则无法验证时隔离该来源并禁签。不得以“本地较新”为理由接受未知值。

| 坐标 | 规则 |
|---|---|
| `root` | `tenantId, environmentId, workflowInstanceId, rootRevision`。由已验证上下文解析前两项，实例 UUID 规范小写，根修订为从 1 开始的十进制字符串。版本由实例权威确认。Svc 原生 domainId 绑定和租户映射逐根复核。创建前仅保留可信入口引用和唯一预留，实例提交后按 launchId 唯一回接 |
| `handoff` | `launchId, operationId, invocationId, parentEventIds[]`。每个物理跨端交接新 launchId。发端及其对端确认共用该值。invocationId 标明该次物理调用，operationId 聚合同一逻辑意图。重发保留业务幂等键，另记 retryOf。重送同一证据包不增加物理调用 |
| `eventKey` | 有序数组 `[sourceId,streamId,writerEpoch,sourceSeq,itemOrdinal]`。来源 svc、core、harness。各来源须保证 streamId 在域内唯一，含写者分片。任期与序号自 1 起，行内下标自 0 起。三者均为无前导零的十进制字符串，数值排序。保留源 ID 原值，不将原生非 UUID 转成 UUID |
| `event` | 受信事件含 key、根与父因、路径/阶段、原生绑定、来源版本、处置、内容引用。原始事件按源 schema 完整保留，先验摘要再映射到本地类型，不能用本地重序列化后的投影验证原件 |
| `partition` | 每个 streamId 与 writerEpoch 列 `firstSeq,lastSeq,count,membersDigest,previousSealDigest`，count 是展开成员数。空序列为 `"1","0","0"`。独立流首个封印无前驱时前摘要为 null。跨段交接另验前后继、首尾号和每 seq 应有子项数。无原生连续号时来源提供独立的连续导出序列及原生映射 |

摘要为 SHA-256 小写十六进制。结构使用 JCS 的 UTF-8 字节，禁重复键、非有限数和有损整数。`eventDigest=sha256(JCS(event))`，不含其自身摘要和签名。单分区 `membersDigest=sha256(JCS([[eventKey,eventDigest],...]))`，按数值序号及下标排序。正文直接按原字节计算。签名覆盖来源版本、域、根集合、barrierId、生产者及分区清单、连续性承诺、准入和结清清单及有效期。只用来源认可的角色与受信密钥验证，按规范性附录使用 Ed25519，测试与生产的根严格分离。不能相信跟数据同时送来的任意公钥。内部摘要不得作为调用者可枚举坐标。

### CTR-WTC-002 · 来源登记、持久预留和重启

1. 控制面按域登记 writer、任期、所有允许的入口、工具、工作进程、协议版本、生效和退役区间及替代关系。启动必须核对实际路由、子进程、授权清单、部署制品及旧写者隔离证据。仅看到注册事件或心跳不够。可直连未受控服务的 shell、无人接管的旧 worker、无来源标志的受理路径均使区间为 `UNFENCED_ROUTE`。
2. 本地私有控制区按域/流/任期保管独立的只追加段、不可变对象、签名检查点与待传游标。业务账本仍是执行权威。在调用入口锁定当前任期，先提交输入对象及 `RESERVED`，再按原锁及原 WAL 顺序提交业务记录，留出 `READY_TO_SEND`，实际跨端发送后以同一 launchId 收 `RECEIVED / REFUSED / UNKNOWN`。最终 `SETTLED` 必须有原生结果或允许的终止证明。每个分支包括失败和取消都追加，禁止按任务状态覆盖历史。
3. 对本地文件使用单写者、长度和摘要帧、尾部提交标记、文件与新增目录同步。对象先写临时文件并同步，再原子改名、同步目录、提交引用。与[原账本](../../packages/workflow-execution/src/ledger.js#L159)属于不同文件时不宣称原子双写。预留持久后才开始，预留分别引用原账本的不可变定位和预期目标，崩溃按来源重放对账，原业务事件只读。未闭合预留始终挡住 FINAL。若既有锁内无法合法接入，必须留在非保护模式。
4. 接收端按发端身份、根、launchId 及请求摘要重读同一持久收件记录。重复证据合并，异值隔离。不同物理重发不能借同一幂等键抹掉第二次到达。监控写入失败不得触发新的业务调用。未落预留时不放行新保护动作。已进调用边界后写失败则保留未知和在途责任，只读回查。断尾先保全原段与检查点。禁止直接截断后补签。
5. 主动停机时停止新租约、排空、封存本代、再转移写者。异常接管须证明旧代已被执行边界拒绝。旧代仍可能写或检查点比前次低时隔离相关根。查询不可用不影响本地写，积压达到保管限额时先阻止新保护准入。

### CTR-WTC-003 · 每次尝试的实际挂点

必须新增受信封套 `rootSet,parentEventIds[],launchId,operationId,invocationId,attemptOrdinal,producerEpoch,schemaVersion`。封套绑定对端、源任期、原生身份、输入摘要、目的和有效期。`producerEpoch` 取发送流任期，`attemptOrdinal` 自 1 递增。独立私有通道随调用交付，先校验再进入接收端。不得给封闭的 messageOrigin、已有 HTTP body、凭据或模型参数增加字段。跨层同一个事实只算一次，阶段观察分别保存。

| 拟接入位置 | 持久化要求和失败规则 |
|---|---|
| [入口](../../packages/agent-router/src/ingress-delivery.js)、创建工具、[调度](../../packages/scheduler/src/occurrence.js) | 原始消息与 Agent、渠道、会话代、请求或系统触发键，逐步关联创建工具的物理发送与 Svc 创建命令。回执丢失只查同一预留。已有命令的重放列 replayOf。定时任务分开 job、occurrence、run、调用和实际开始 |
| [计划提交](../../packages/workflow-execution/src/ledger-admission.js#L193)、[事件编码](../../packages/workflow-execution/src/ledger-plan.js#L27) | 采集决策前候选、拒绝、阻塞、重入、原始计划与前驱。核实实例、Visit、intent、ownerPrincipalId、attemptId、requestId、generation。仅原编码允许的首代缺省为 1。按 [attemptIdFor](../../packages/workflow-execution/src/attempt-identity.js#L27) 复算。逐代读 ledger，代号、前因或身份冲突隔离 |
| [执行](../../packages/workflow-execution/src/engine.js#L81)、[恢复](../../packages/workflow-execution/src/owner-assistance-resume-engine.js)、[协调](../../packages/workflow-execution/src/ledger-records.js) | Principal 每次解析、delivery_started、实际发送、协调、异常和升级分别记。正式路径 requestId=attemptId。PPR 只有正面零投递证明才存在原计划首次投递。WEC 续投、同 Visit 换代、独立唤醒、RETURN 后新 Visit 分列，不能推定重启必增代 |
| Router、[运行时](../../packages/production-runtime/src/workflow/run-delivery.js)、[原生入口](../../packages/demo-server/src/session-seam.js#L181) | 校验 processGeneration、turnExecutionId、SessionRef、trajectoryEpoch、原生 header、消息 ID 与受信来源。候选 ID、live handle、accepted、spliced、turn/start、turn/end 各自保留。异常分支无原生消息时待对账，不绑定到最新轮 |
| [通信](../../packages/production-runtime/src/agent-session/audit.js)、委托、子执行器和回调 | 发出、收件、消费、回复逐跳校验。父会话与子 activation/run 一对多。父子启动、排队、取消、未创建或不可观测都要能定位。外部执行器仅提供摘要时列缺口 |
| [Broker](../../packages/broker/src/transport/http.js#L169) 与 [Relay](../../packages/broker/src/relay.js) | 预读、401 前后发送、丢响应、权威回查和合成展示分别编号。保留允许的应用层请求和结果，禁采认证头、密钥、Cookie。授权失败记录分类，禁止留存令牌。关联 Harness 外层调用和每个嵌套动作，不能仅记最后 envelope |

### CTR-WTC-004 · 构造有界但可穷尽的实例闭包

**应有集合。** 按来源枚举本次根、自创建前入口到收尾的所有计划和效果，分别以 Svc 历史、Core 入口及代际账本、Harness 的会话与执行清单为起始集合。独立读反向索引查所有引用根的收件与来源操作，包括零计划、未回执和人工直接办理。对每项义务从源清单核对唯一允许的个数、类型、目标和终止依据。分区未授权、缺写者任期、开头或尾部未知时分母未知。

**逐跳规则。** Svc 每个历史 DISPATCH_INTENT 映射 `activationId=dispatchIntentId`。核对同域实例、Visit 与办理人。跨进程边要求同根、同 launchId、同 operationId、同 invocationId、相同 attemptOrdinal、父因集合、生产任期和输入摘要、角色方向匹配、真实对端和原生回执相符。Harness 发起一次 Broker 调用，Broker 对 Svc 因 401 发出两次时，上层仍为一次，两个下层尝试沿用业务幂等键，各自拥有唯一 launchId 和 invocationId，后一次 retryOf 指向前一次。不能互换回执。计时相近、同名 main、同文本、单独 commandId 或 HTTP 200 不建边。只对声明能产生效果的动作要求效果证据。合法拒绝、幂等命中、未执行和无变化分别需源端正证。已明确无响应的超时保留超时与可证的后续结果。无法排除外部效果时仍为 UNKNOWN。

**递归。** 以完整 `root + eventKey` 缓存已展开节点。每一条边另按 `[fromRoot,fromKey,toRoot,toKey,kind,launchId,invocationId,edgeOrdinal]` 校验。两端各用完整根元组和 eventKey，方向由有序端点固定。确无物理交接时两个调用标识均为 JSON null。序号由发端在 `(fromRoot,fromKey,kind)` 内按零起连续、无前导零的十进制字符串持久分配，接收端按原值核对。发出先预留，目标键出现后才能绑定完整边，信息不足记缺口，禁止查询时补号。即使两端相同，也不能合并不同序号。正反向应有边集合必须逐键匹配。即使端点已访问，也要验证每条新边，重新计算其引入的全部父因、授权交集和后继义务。工作队列直到固定点。委托、受理、实际创建的子工作流、求助、恢复、审批和异步返回扩展执行图。共享任务保留所有父因。仅等待依赖、同会话的其他轮、引述与事后诊断只作上下文，不扩张参与者。间接影响无法区分时保留未决。验证父边无因果环，合法业务循环用不同 Visit 或不同调用展开。超资源上限时返回可续读状态或明确失败，不得将已访问前缀封口。

**与责任链分工。** 案件按 `domainId + workflowInstanceId + nodeVisitId + assistanceCaseId`，追问另绑 domainOwnerPrincipalId、eligibilityEpoch、round。本人问题另绑 escalationEventId、sourceRevision、指定人与 designationEpoch。只允许在受管环境内把获准的非认证类业务回执和证据引用交给独立业务验收者。跨接收方需另验 trace.export、受管目标及后续每次解封许可，不得发出离线可独立使用的副本或身份凭据。Trace 不定义解案、重发预算、作答资格或签收。受理 ACK、本人决定、解案、恢复计划、投递和业务验收不得合并。两个实例同卡片、同一人或同一问题文本都不合并。Core 的 authEpoch 不得替代上述业务任期。

### CTR-WTC-005 · 会话全集与阶段 I/O

- 每个 `agentId,sessionId` 关联原生 trajectoryEpoch 和逻辑轨迹。Core 固定 [reset](../../packages/agent-router/src/main-session-reset.js#L171) 前后的原生头和来源签发的继任关系，不能直接把两个名叫 main 的目录连起来。读取从创建至根截点，包括旧代、早于实例的原始轮、压缩前后记录和附件。迭代至每段 EOF，保留帧与逻辑子项映射，禁止压缩文件一行算一个事件。原始缺代、历史未保护或不可见必须降级。
- 原生 `user/message.data.id` 与 `agent/inbox/spliced.data.inserted[].id` 是同一条消息的两个事实。按确切 turn、来源、目标及序号关联，多消息输入保留多父关系。给每次 fork 留继承区间，引用父原件时核对来源可读性，不能重算继承事件。上下文中的所有轮也须有对应的完整历史记录，禁止仅对本实例执行轮校验工具正文。
- 每步要求模型实际输入序列、允许的指令、工具列表、缓存内容版本、配置、每次 provider 请求/失败流/成功流、可见增量、终止和用量可用性。每个工具核对原始参数片、解析、策略变化、实际入参和 stdin、物理运行、输出片、异常、stdout/stderr、媒体、结果变换及下次实际模型输入。按上游路径模式确定每个必需阶段，禁止从获返回的阶段反推模式。拒绝或未派发的阶段有显式终止分支。无返回、空串、null、删除、缺失、策略禁止分列。
- Harness 对应事实先在原生边界取得，Core 复核授权后仅读不可变引用。禁止把 repair 合成记录、被截断的 spill、遥测首片、重读合成的 envelope 或临时路径当作原件。每阶段内容必须逐片和整体验证原始字节。受信发送边界在最终序列化后、进入应用层发送前留证，接收边界在解析前留证。SDK 再次序列化的参数只能作派生投影，原始字节或内部物理重试不可观察则不签完整。只允许展示的一份投影另列长度与摘要，禁止当作原始输入输出。凭据、私钥、模型不可见内部状态不在数据域。对域内其他受限历史只报受限，不能为拿完整标记缩小分母。

### CTR-WTC-006 · 因果快照、封印与迟到

1. 逻辑适配器 `openInstanceSnapshot` 接受受信域、实例定位、内部修订选择、barrierId、所求视图、用途及当前来源可见性。首次只凭实例 UUID 由 Svc 在鉴权与固定视图的同一边界解析 CURRENT，返回已认证的正整数 rootRevision。CURRENT 只作首次选择器，不进入证据。其他来源和续页须匹配已固定修订，不一致则废弃并重开，禁止在页面间自动跳至最新版本。返回源版本、覆盖区间、签名清册、不可变分区目录和读租期。`readPartition` 逐页读该版数据，`seal` 取得同屏障的认证承诺。来源先独立给出本地候选结束证明，验证器核验候选全集后以同一屏障向量摘要请求最终签名。候选向量只含各源已冻结的前缀、授权范围、清册与候选证明摘要，不含最终跨源签名本身，避免循环。先冻结再签名，seal 为前缀的外部认证，不能将自身摘要放入被摘要的事件集合。最终签发必须包含同一向量的全部来源签名。

   适配器使用受信双向认证及本源原有身份。Svc 另验原调用者 aud=svc-workflow、workflow.read 和已批准通道，Harness 使用私有能力。首轮 open 传模式、视图、协调者签发的屏障种子与已知上游预留，不能等待上游最终签名。open 或固定 sourceSnapshotId 的冻结读取提供已签本地候选。read 传该 ID、分区或对象句柄和源游标。seal 另传该 ID、模式、预期清册与清单摘要和跨端义务证明。不得将 workflow-trace 令牌传给 Svc 或 Harness。缺任一操作不能用普通 GET 替代封印。
   `barrierVectorDigest=sha256(JCS(["WTI/1",barrierId,roots,candidates]))`。roots 为 `[tenantId,environmentId,workflowInstanceId,rootRevision]`，candidates 为 `[sourceId,sourceSnapshotId,localProofDigest]` 各自构成的去重列表，按元组的 JCS 字节字典升序。localProofDigest 是完整已签本地候选的 JCS SHA-256，绑定完整根归属、清册、本地前缀、模式、策略、授权范围、交接义务与有效期，不含跨源最终签章。校验来源数量与逐分片快照身份，拒绝同根混合修订、同一来源及快照异摘要。seal 请求传入完整向量、barrierVectorDigest 和受信协调者的闭包核验依据。各来源须验证自己的候选在内，签名覆盖用途、localProofDigest 和 barrierVectorDigest。同一 barrierId 的最终向量只可固化一次，所有来源签名必须显式绑定 barrierVectorDigest。不能从不同向量抽取相同本地承诺拼接签发，故障重试只读原结果或更换全新屏障。
2. 验证器用来源任期、边界接收方清单与执行准入控制面三者核验所有活动、已下线和空分区。逐分区查首尾、缺号、跨代、子项、冲突和孤儿。父事件必须落在前缀内，跨界未收消息要有在途证明。新发现子根、生产者或前缀不闭合时，仅在同一可重读前缀上补充成员。需重新取水位时另开 barrierId 并重新核验所有来源，禁止覆盖旧屏障。超过 3 轮仍不稳返回 `CUT_UNSTABLE`，禁止拼接过期令牌。合法的大图先排空本地遍历工作队列，再计一次重新取屏障。
3. `LIVE` 可列确实在途者及已持久的输出前缀。`FINAL` 只读取各权威已完成的关闭事实。查询本身不得关业务闸、制造终态或让长驻会话停机。根关闭新准入后，允许已接纳父项继续在登记范围内派生子项，原子地先登记子义务再结父项。所有接收方均结清且不再接受旧代输入后，来源封存本根任期。全局在途数为零须由逐键配对证明，不能只比较总数。
4. 对每个来源的终态封印，必须在同一根修订和屏障内包含准入关闭、收尾、最终写者隔离、最后接纳号与全部结清清单。每个终态前缀须覆盖自己的关闭和收尾记录。即使业务版本没变，关闸前预留及获准后继的迟到拒绝、重投和回调也要纳入。关闸后独立拒绝和重放查询归独立流。先读的旧前缀不得套用新封印。查询审计在独立流，避免读取触发无限新增义务。
5. `snapshotId` 绑定根、来源向量、闭包、投影和授权版本。根封口后的无关历史不改变旧快照。权威重开、迟到反证、保管或策略失效须撤销本地可用性，阻断缓存与签收，追加有原因的后继快照。校验当前性的依赖不可达时不能沿用旧回执。

### CTR-WTC-007 · 单 ID 入口、机器授权与来源许可

**入口。** 公开 `workflow_trace` 的 read 只接受 `workflowInstanceId` 和可选 `view`，缺省 FULL。`inspect(handle)` 定位快照目录项，`consume(handle)` 由受信 SDK 自动推进并返回 `finished`。拒绝任意路径、来源定位、外来 URL、委托人、过滤语句和身份参数。人类查看器与机器调用者使用同一受控服务，不直接浏览文件。独立的用户绑定契约未获批准和验证前关闭人类入口。EXPORT 是独立、默认关闭的受管操作。

**可信分派。** 现有 [EH 清单](../../packages/broker/src/capabilities/execution-history.js#L5) 每份只有一组固定权限。增加专用的受信分派器，在参数验证后由枚举选择内部固定权限集。禁止以通用 local handler 的“取票成功”充当验证。按调用关系重新绑定父进程、Agent、执行环境、调用会话、用途、读取器、定义版本和允许的目标。所有嵌套、原生、直调与代码模式调用经过同一最终策略检查。任何未接线的入口拒绝。

| 请求 | `aud=workflow-trace` 的精确 scopes |
|---|---|
| SUMMARY | `trace.inspect` |
| CAUSAL 结构与关联正文 | `trace.causal.read trace.inspect` |
| CAUSAL 含原始载荷 | `trace.causal.read trace.inspect trace.payload.read` |
| FULL | `trace.causal.read trace.inspect trace.payload.read trace.session.full` |
| 导出 | 在对应集合加入 `trace.export`，ASCII 升序，目标另行授权 |

CAUSAL 的公开默认选择含载荷，结构版仅由预先限定的读取器配置选择，不能因授权失败回退。权限不足只可独立核验 SUMMARY 权限后给出不泄露隐藏信息的受限提示，原请求保持未满足。根不存在或不可见统一 `NOT_FOUND_OR_DENIED`。敏感错误不得因摘要而暴露存在性。

- 受信 Broker 仅以预绑定 MachineClient 请求 direct machine 票，离线按 Auth V1 校验 RS256、可信 JWKS、issuer、单一 audience、version、type、token_use、主体、client_id、agent_id 条件、时间和精确 scope 集合。拒绝人类票、OBO、act、azp、旧 EH 权限或携带外来 JWT。service 代表受管接收程序，必须另验查看者及其来源授权。拒绝以 service 代人。
- 票仅说明读操作类别。另核每个来源原有身份与授权，逐根、逐 Agent、逐代、逐范围、逐数据类、逐目的和接收环境取交集。不得把 Svc 角色继承到其他来源或把 Trace 票传给来源。禁止越过私有入口。不能获得授权的成员清单不返隐藏计数、身份、正文摘要、跳号或错误细节。受限投影按可见成员独立编号、分页及摘要。
- 跨实例共享轮、fork、压缩、工具回显、二次分析和日志均需继承所有来源的许可。混合来源不可判定时拒绝整个块。读取历史不能执行其命令。敏感内容只进入受管读取器，禁回流普通会话、模型记忆、应用日志与未受控导出。分析者自身的追踪只保留获准引用和最小访问审计，禁递归展开原包。

### CTR-WTC-008 · 新鲜授权与实际释放

1. 每个受保护范围由可持久、可隔离旧主的唯一出口逻辑串行处理。来源到 Core、Core 到受管读取器为两次独立放行，各自在实际出口验证，预取不授予再展示。首跳只绑定当次已解析的受信请求、barrierId、来源策略及已确定的 sourceSnapshotId 和范围，不能要求尚未生成的全局快照。次跳再强制绑定全局 snapshotId 与投影 manifestDigest。首跳的暂存数据未经二次验证不可见。许可由 Core 维护，`authEpoch` 不透明且不复用。冻结主体、客户、用户、来源策略向量、根、视图、用途、目标、快照、截止和 `deliveryId`。同一次包交付共享 deliveryId。每次实际发出页、块、缓存命中、重取、检视、签收或导出前领取单次 `releaseId`。离线 JWT 不包含这些业务值。
2. 出口只在授权租约和来源策略仍有效、生产者与接收器当前、未过期、最小访问审计已持久时才在同一序列内检查并提交释放。定义释放点为第一次不可收回地交给受管接收方。网络缓冲中的尚可撤回数据必须可丢弃，每次再展示需新检查。跨源放行先按稳定的域、来源及资源键次序取得可撤销的来源发布屏障，再入本次出口临界区，保留到不可撤回的交付点。撤销方先置停发状态，再无锁等待旧交付离开，不能持有排他锁反向等待其他来源。任何屏障或连接在释放前丢失，整次释放失败。断线时用新 releaseId 复取，不复用旧许可。仅核查后异步发送、依赖通知最终到达或只在第一页核查一律不合格。
3. 撤销、删除、来源策略收窄必须先使所有对应出口停止发放、废除旧权能、取消未交付缓冲、隔离旧任期并排空在途，再由权威提交收窄。故障时关闭，未能证明已切断不得宣称撤权已完成。给 Auth 变更方的关闭凭证一次性绑定变更编号、域、客户、audience、前后摘要、关闭代次及时间。持续证明停发至独立批准重开，失败仍封闭。紧急停用须同步隔离，不能因 Trace 延误。受信出口无法与任何一个变更入口建立先后次序时，该范围禁用受保护交付。已交付数据不能声称可收回。
4. V1 只离线验票。Auth 的既有变更或紧急旁路如果能绕过前述联锁，不得宣称支持即时失效。权限迁移需核验旧签发器已全部关闭、在途签发已排尽、所有副本已更新。按最后可能的旧票 iat 上界加 600 秒、60 秒容差及可信时钟误差后才可重开，证据不足保持封闭。重开用全新 authEpoch、票、许可和快照。正常长读须在 exp 前以相同身份及相同权限重新获取并核验，过期先停发。禁止 introspection 或向 Auth 查询当前 grant。
5. 审计只保留源策略允许的伪名、操作、访问决定、时间、策略版本、交付结果和重取关系。发布前失败拒绝，发布后失去确认记录为交付未证实。撤权后已签收历史只能在政策仍允许的范围内作历史事实复核，禁止旧签名恢复当前访问。

### CTR-WTC-009 · 数据包、分页与完成判据

`read` 自动建立清单，返回可流式迭代的 `manifest,execution,participants,sessions,objects,coverage` 以及 `finished` 回执。调用者不必提交其他数据。服务器游标不可猜、不可换目标，绑定调用会话、主体、用途、授权向量、投影、读取器、快照、位置、有效期。页标识 `snapshotId,partition,firstOrdinal,itemCount,pageDigest,nextCursor`。页摘要覆盖不含自身摘要和签名的页体。每页不超过 1 MiB，正文按最多 256 KiB 的原始字节片保留 offset、长度及整件与分片摘要。二进制或超大事件也必须分片，禁止按字符预览计算。授权不变时同一游标重读数据一致，出口许可另取。

受信 SDK 以各分区的实际字节和 EOF 验证从 0 起连续的交付位置，重取同值去重，异值、缺页、错误长度、重复游标不前进、跨快照或超时立即失败。`nextCursor=null` 不能单独作为完成依据。普通客户端只能做本地复核。可信接收端校验后签发 `receiptId,deliveryId,receiver,subject,authEpoch,view,snapshotId,manifestDigest,verifiedBytes,verifiedMembers,EOF,expiresAt`。凭据绑定本次授权投影。复制摘要、未验证原始对象、旧签收或目录预览均不得用于治理结论。

```text
sourceOK = protectedAcrossEveryInterval AND denominatorKnown
           AND sourceRegistryVerified AND sameCut AND validSeals
           AND noMissingOrUnexpectedOrConflictingItems
           AND exactAttribution AND allRequiredStageBytesVerified
           AND noUnknownEffects
viewOK   = disclosureForRequestedView AND currentPolicy AND validDeliveryReceipt
complete = FULL requested AND sourceOK AND viewOK AND FINAL
           AND noOpenObligations AND noGaps
```

`coverage` 独立投影结构、关联、内容、披露、交付、最终性、业务结果和各源差集。`verifiedThroughCut` 只放宽 FINAL 和未到期且有实证的在途项。不能把分母未知投影为零。业务成功不得代替任一项。健康失败和有确证的零执行允许完整。`complete=false` 仍可交付经过核验的可见部分，但不能标为已取全。不可认证、冲突或错误收件不得作为可用包发布。

| 内部原因 | 调用方可采取的只读操作 |
|---|---|
| `SOURCE_UNAVAILABLE / INDEX_LAG / CUT_UNSTABLE` | 原快照可重读才续读，无法重现则重开完整快照 |
| `LEGACY_UNSEALED / UNFENCED_ROUTE / ORIGIN_UNRESOLVED / OUTCOME_UNKNOWN` | 有权者看缺失位置和权威回查方式，无法补证则永久保留缺口 |
| `CONFLICT / DIGEST_MISMATCH / ATTEMPT_MISMATCH` | 隔离并重核原件。不得自动选较新结果 |
| `RESTRICTED / POLICY_EXCLUDED / EXPIRED / ERASED` | 按最小披露规则返回。不得以切换身份或备份恢复绕过 |
| `SNAPSHOT_EXPIRED / RESOURCE_LIMIT / INTERRUPTED` | 明示交付中断和是否可重开。新快照先前页数归零 |

### CTR-WTC-010 · 保管、成本与兼容

1. 逻辑索引按根、父子键、launchId、Visit 全代、会话代、调用、对象反查。按分区稳定游标查询，处理源端所有页。仅按封印重建且逐项比对后原子替换。再索引和历史导入禁止产生业务操作。遗留目录迁移不补造保护起点。统一读接口可对有权材料给出 BEST_EFFORT，缺一个历史任期也不能升为保护级。
2. 保护域接入先验证保留能力，新数据目标保留至活动结束后 90 天。不得延长或缩短来源独立要求，包括 Svc 专属审计期限。默认读租期 30 分钟，可续至单次 24 小时且不晚于最早来源失效时刻。保留版本与准入围栏分开。强制删除先停读，后清副本、索引、缓存、导出及备份。恢复先重建撤销和删除集，后验分区，最后开放。来源未批准的迟到副本不能修复到期内容。
3. 按租户隔离队列和读写预算。执行路径不读 Trace，不做全盘查找。记录分区水位差、未结时长、封印失败、完整误判、来源不可达、出口未排空、容量及延迟。任一漏授权、误签、分叉或未知写者立即冻结受影响域并重新核验。按 Program CTR-WTI-016 达成规模目标，不能以抽样或舍弃失败历史达标。

## 10. Acceptance

以下都是待执行的拒收条件。每行同时是正反向覆盖表。E1 为无凭据的隔离事件模拟，E2 为四仓实栈的隔离合成租户，E3 为重启、恢复与负载实验。需绑定每仓实现 SHA、制品和清册、输入、独立的预期成员及原始字节、实测差异与授权后可复核的脱敏证据。禁止被测索引生成预期值。

| Acceptance | Contracts | Environment / Method / Inputs | Required evidence | Expected result | Failure condition |
|---|---|---|---|---|---|
| ACC-WTC-001 | CTR-WTC-001 | E1 和 E2 跨语言编码，含空分区、10 和 2、同序多成员、二进制及重名流 | 四端交换向量及来源验证日志 | 每端按角色产验相同值，异签和异源被拒 | 词典序误排、身份碰撞、未知字段静默通过 |
| ACC-WTC-002 | CTR-WTC-002 | E2 在每个预留、业务提交、发出、收件和确认前后中断，注入写满及旧写者复活 | 原始预留、原账本与对端独立观察表、未决清单 | 无预留零受保护派发，已发未证实保持 UNKNOWN | 假未执行、错误重发、无声降级或伪封口 |
| ACC-WTC-003 | CTR-WTC-003 | E2 首代省略 generation，重入、同代续投、独立唤醒、换会话、401 后交换等输入回执、候选会话异常 | 全代计划、实际网络记录和逐边对照 | 同代对应，物理发出逐次可数 | 复用首代回执、把句柄当消息或错算效果 |
| ACC-WTC-004 | CTR-WTC-004 | E2 同修订双根共享一轮、同端点同类边缺序号、同父两次同类委托删除第二支或拒绝其许可、双实例同卡、转交、新问题修订、人工办理、子 Agent 回访、混合轮和单纯等待 | 预先固定的角色、实例、案件、所有父边和负证 | 真分支不漏，旁观者不加入，业务签收独立 | 误挂相邻案件、遗漏零计划入口或凭 ACK 解案 |
| ACC-WTC-005 | CTR-WTC-005 | E2 多代 main、旧档、并行工具反序、失败后压缩重试、超出 spill、等义不同原始字节、修复补写 | 独立模型端和工具桩的每阶段字节及调用数 | 整场会话与所见输入可区分，字节精确 | 摘要代原文、遗漏首次失败、无权副本或历史误升 |
| ACC-WTC-006 | CTR-WTC-006 | E1/E2 在初始截点后创建子项、同业务版本重投、固定本地封印替换另一来源候选、环形交接、关闸竞争、分区缺席和重开 | 各源候选、向量、冻结前缀、撤销清单与 EOF | 无死等，CURRENT 解析唯一，缺项或版本不齐不得签 FINAL | 旧前缀配新封印、关闸前父子义务瞬时归零 |
| ACC-WTC-007 | CTR-WTC-007 | E2 旧 audit、单个 scope、OBO、共享服务的两个用户、私有入口与复制内容 | 入口选择、来源授权及隐藏数据不同的成对可见输出 | 只允许精确交集，所有出口无差异泄露 | 低权读原文、未知来源放行或任意选择代理身份 |
| ACC-WTC-008 | CTR-WTC-008 | E2 两跳快照绑定与缓存命中时撤权，断源屏障、旧 JWT、旧主复活、替换用户和审计失败 | 授权版本、各次 releaseId、停发/重开坐标、真实最后接收位置 | 撤销之后无新交付，证据不明持续关闭 | 先查后发竞态、旧票换新许可、出口离线仍可释放 |
| ACC-WTC-009 | CTR-WTC-009 | E2 单 ID 拉超长包，丢末页、重复异值、提前 EOF、自报摘要、重放签收 | 接收端验证与各源差集、字节数和回执 | 健康终态含失败及合法零执行通过，缺任一项不通过 | 错发完整或所有正例一律失败 |
| ACC-WTC-010 | CTR-WTC-010 | E3 异版本归档、过期、删除后恢复、全索引重建和 Program 压测 | 源集合与重建差异、敏感清单、延迟内存及吞吐 | 原件可回查，不复活已删除内容，达到规模阈值 | 旧档漏报、静默截断或读故障影响既有执行 |

## 11. Alternatives and disposition

- `ALT-001` 拒绝用已有 trace 投影扩容代替原生捕获。CLM-WTC-001 的缺口存在于写入前。只有来源能证明当时的完整集合才可复议。
- `ALT-002` 拒绝给现有 audit 或 service 增加隐性全文。违反 EH 和来源范围。新增委托须另建明确权威。
- `ALT-003` 拒绝按最后提交或单一路径摘要签发。无法证明交付及跨端失联。可单独用于调查线索。

## 12. Migration, compatibility, and rollback

1. **权威阶段。** 先锁定四份候选对读版本，联合审查 Program 和四个候选，再分别完成本仓权威审批，禁止以合作者已接受为本轮互审的前提。配套依赖固定为 Svc Product V18、Architecture V0.4.12、Storage V0.4、来源 V1、Auth Access V1 和 Harness 2026-12-26 Workflow Trace capture 双语 Note。实施预检记录四份接受或批准坐标以及协议摘要，缺一不开放对应能力。没有已接受实施权威时停在设计。没有对应部署授权时停在隔离验证。
2. **限定读阶段。** 在已具备本仓及来源授权后，先适配只读 BEST_EFFORT，核对观察反例。旧接口不改，旧会话不得伪造追溯起点。缺新的 Auth 许可时不开放外部 Trace 能力。
3. **隔离验证阶段。** 先固定规范编码、签名和版本向量。写端与权限可并行实现。合成租户从独立新会话开始，跑全 §10 和四仓联合故障矩阵。未完成真实组件交换前不自称互操作。持续记录误签数、已知错边数、未授权交付数，三者必须为零且所有正控通过。
4. **受控启用。** 另行审批后按工作流定义、租户、部署版本和接收方限定。旧入口继续执行原约。故障先冻结签发和出口，再停止新保护准入，原执行权威排空并核验旧任期。关闭读器不能删除来源、重置预算、绕过撤销或触发补发。保留声明的未结义务和当前责任归属。

## 13. Open questions

采用 Program 的 O1 至 O3。实际部署清册与公钥指纹、机器客户、原生 ACL、迁移凭证和开关期限按环境单独审查。无有效值时拒绝接入，禁止以验收身份进入生产。Auth 的既有硬切换与激活门仍有效。

```text
SPEC_GOVERNANCE_MODE = AUTHOR
AUTHORITY_ACTION = NEW
SPEC_ID = AGENT_CORE_WORKFLOW_TRACE_IMPLEMENTATION_V1
STATUS = accepted
IMPLEMENTATION_AUTHORITY = contracts (only after acceptance, §3 and §12)
PRIMARY_PARENT_AUTHORITY = AGENT_CORE_PRODUCT_ARCHITECTURE_V1
EXTERNAL_AUTHORITIES = frontmatter / §3
PLAN_LEVEL = EXEC_PLAN
ASSURANCE_LEVEL = CONTROLLED
DOCS_FIRST_REQUIRED = YES
OPEN_OWNER_DECISIONS = NONE
NORMATIVE_TBD = NONE
UNRESOLVED_AUTHORITY_CONFLICT = NONE (separate disabled profile, §3 activation gates)
PARTIAL_SUPERSESSION = NONE
CONTRACT_COUNT = 10
CONTRACTS_WITH_ACCEPTANCE = 10
AUTHORING_READY_FOR_REVIEW = YES
READY_TO_MARK_ACCEPTED = YES
NEXT_ACTION = RE_PREFLIGHT
```
