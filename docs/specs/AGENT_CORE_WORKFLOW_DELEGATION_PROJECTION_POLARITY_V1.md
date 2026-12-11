---
spec_id: AGENT_CORE_WORKFLOW_DELEGATION_PROJECTION_POLARITY_V1
status: accepted
accepted_by: Root
accepted_date: "2026-12-12"
reviewed_semantic_head: ca84dec36f31d67191f9c79411279dd7712f3a08
acceptance_record: https://github.com/mayf3/dsh-agent-core/pull/722
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: NEW
repository: mayf3/dsh-agent-core
authoring_base: 5d0ef12edd5d718d82eb6c7b1e1ab9d7c8c3e805
scope:
  - workflow delegated action admission and restricted read projection
  - verified rejection and M5-A probe polarity
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_WORKSPACE_SESSION_MODEL_V3
  - AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5
  - AGENT_CORE_WORKFLOW_GLOBAL_INSTANCES_CAPABILITY_V4
external_authorities:
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_PRODUCT_BOUNDARY_V13
    revision: 77a75e5fa2d1ed6660e22b5153c1e13ca1641c3c
    relation: constrained_by
supersedes: []
superseded_by: null
owners:
  - mayf3
---

# AGENT_CORE_WORKFLOW_DELEGATION_PROJECTION_POLARITY_V1

> 2026-12-12，用户明确授权的本轮 M5 非生产规格维护者 Root 接受本规格。独立语义审查通过的提交为 `ca84dec36f31d67191f9c79411279dd7712f3a08`，本规格 SHA-256 为 `12039597e9b2cf5eab8d5031eac4248dcc8dea7541a2fa69ba8f514bbbed9a67`。同步主干至 `820b1f097adf1642dbd1a5907a3fd3de93924e57` 后三份文档字节不变。最终接受提交与独立终审见 [PR #722](https://github.com/mayf3/dsh-agent-core/pull/722)。本轮仅接受第 8 节裁决及相应契约。进入 main 后，实施仍须符合 CTR-M5A-007。生产授权为无。

## 1. Goal

让委派子 Agent 在隔离任务内读取主责 Principal 合法签发的最小 Workflow 投影。保持子 Agent 的直读、写入和协助单创建各自受原有授权约束，并使预期拒绝能够凭独立证据通过验收。

## 2. Scope and non-goals

本规格覆盖 Core 的委派子动作准入、投影签发与消费、受控探针结果归因和模型—实现验收。Svc 继续拥有实例可见性、现行 epoch 和读取审计事实。D-008 的一任务一目标 non-main Session、执行方 Principal、凭据、Workspace 与 grants 继续生效。

本规格排除通用 spawn、跨 Agent 凭据或 grants 继承、Svc 权限扩张、Workflow 生命周期或 assignee 变更、业务结果交付、线上协助单协议变更以及生产启用。合规探针的收据用途限于验收。

## 3. Authority and dependencies

- Core 受 [Product Architecture](../AGENT_CORE_PRODUCT_ARCHITECTURE_V1.md)、[D-008](../decisions/AGENT_WORKSPACE_SESSION_MODEL_V3.md)、[WEC V5](AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5.md) 和 [全局列表 capability V4](AGENT_CORE_WORKFLOW_GLOBAL_INSTANCES_CAPABILITY_V4.md) 约束。详情读仍通过既有受信 Broker 与 svc-workflow。
- 数学锚点为 `mayf3/primitives@8e608dc618980a7208844643541e0ba426c17b4c` 的 [M5Delegation.lean](https://github.com/mayf3/primitives/blob/8e608dc618980a7208844643541e0ba426c17b4c/domains/agent-workflow/lean/AgentWorkflow/M5Delegation.lean) 及 [M5Oracle.lean](https://github.com/mayf3/primitives/blob/8e608dc618980a7208844643541e0ba426c17b4c/domains/agent-workflow/lean/AgentWorkflow/M5Oracle.lean)。它们提供模型语义和可执行比较结果。Core 的实现授权须以本规格获接受并进入实施基线为准。
- 披露的组合判定另锚定 `mayf3/primitives@5a389dc9aa233e8014522565d68321c200d87240` 的 [M5Boundary.discloseAt](https://github.com/mayf3/primitives/blob/5a389dc9aa233e8014522565d68321c200d87240/domains/agent-workflow/lean/AgentWorkflow/M5Boundary.lean) 与 [M5CoreCases.vectors](https://github.com/mayf3/primitives/blob/5a389dc9aa233e8014522565d68321c200d87240/domains/agent-workflow/lean/AgentWorkflow/M5CoreCases.lean)。本规格采用该组合的半开期限和独立披露决定，保留原极性坐标。
- `M5B-DEP-001` 至 `M5B-DEP-004` 是 Core 实现依赖的 **M5-03B 待交付接口契约**。§9 列出的名称是语义接口，只有详情读使用已存在的路径。其余 wire 路径、认证 grant 和接受版本由 svc-workflow 自己的 M5-03B 规格确定。实现前须记录接受规格及实现 SHA，验证与本表逐项兼容。当前无 M5-03B 接受或交付声明。

以下为起草时的路由记录，当前生命周期见文首及第 13 节。

```text
SPEC_GOVERNANCE_MODE = AUTHOR
AUTHORITY_ACTION = NEW
PLAN_LEVEL = BRIEF
ASSURANCE_LEVEL = CONTROLLED
ROUTE_STAGE = AUTHORITY_AUTHORING
AUTHORITY_ACCEPTED_IN_BASE = NO
DOCS_FIRST_REQUIRED = YES
IMPLEMENTATION_ALLOWED = NO
PRODUCTION_APPLY_AUTHORITY = NONE
NEXT_ACTION = REVIEW
```

## 4. Current State

**STATE-M5A-001**。在 `dsh-agent-core@5d0ef12edd5d718d82eb6c7b1e1ab9d7c8c3e805` 的 Git 源码环境中，于 2026-12-11 读到既有详情读和 404 透传边界。依据 `OBS-M5A-001`。本状态只描述源码，部署和现场个案未核验。

**STATE-M5A-002**。固定 Lean 锚点的极性入口和投影谓词覆盖面见 `OBS-M5A-002`。观察日为 2026-12-11，环境为只读固定源码和隔离模型基线，未执行 Core 的 M5-A 实现验收。

## 5. Observations

- **OBS-M5A-001**。对 `dsh-agent-core@5d0ef12ed` 静态检查 [Broker 详情读清单](https://github.com/mayf3/dsh-agent-core/blob/5d0ef12edd5d718d82eb6c7b1e1ab9d7c8c3e805/packages/broker/src/capabilities/workflow/reads.js#L90-L120) 和 [隔离 404 夹具](https://github.com/mayf3/dsh-agent-core/blob/5d0ef12edd5d718d82eb6c7b1e1ab9d7c8c3e805/packages/broker/test/capabilities/workflow-instances.test.js#L185-L212)。详情读通过 `workflow.read` 访问 Svc，夹具验证 HTTP 404、服务错误码和 request ID 透传。
- **OBS-M5A-002**。在 §3 的固定模型，`M5Oracle` 的 M5-A 场景为 `polarity`，六组结果可由 Lean 4.19.0 的 `vectorsFor` 与 `oracleStdin` 输出。直接谓词 `projectionAdmits` 判定 epoch 相等和 `now ≤ expiresAt`。`negative_pass_creates_no_assistance` 对模型列表与计数给出不变证据。

- **OBS-M5A-003**。2026-12-12 在 §3 第二个固定锚点核对 `M5Boundary.disclosure_controls` 和 `M5CoreCases.vectors`。同一正控在到期时刻满足旧 `projectionAdmits`，组合判定明确拒绝。Core 基线 `packages/transport-morphism/src/index.js:104–105` 在到期等号拒绝，传输校验单独无法核实接收者和独立披露许可。

## 6. Claims and assumptions

- **CLM-M5A-001**（SUPPORTED，`EVD-M5A-001`）。现有 404 透传可提供相关性坐标。单凭该输出无法区分实例缺失和已存在但不可见。
- **CLM-M5A-002**（SUPPORTED，`EVD-M5A-002`、`EVD-M5A-003`）。六组极性可比较冻结 Lean 判定和 Core 判定的精化映射。签发时的真实授权、可披露字段、接收者、摘要、转发、M5-03B 实时撤销和审计证据须用实现层测试验证。

## 7. Evidence relations

| Evidence | Source observations | Target and relation | Bound coordinates and sufficiency |
|---|---|---|---|
| EVD-M5A-001 | OBS-M5A-001 | SUPPORTS CLM-M5A-001 | 2026-12-11、Core 固定基线、源码和夹具检查。支持透传与歧义声明，未建立现场拒绝审计。 |
| EVD-M5A-002 | OBS-M5A-002 | SUPPORTS CLM-M5A-002 | 2026-12-11、§3 固定 Lean SHA、模型基线。仅覆盖模型谓词与结果语义。 |
| EVD-M5A-003 | OBS-M5A-003 | SUPPORTS CLM-M5A-002 | 2026-12-12、§3 两个固定模型和 §4 Core 基线。限定组合判定与传输校验的差异。真实 Svc 决定、权限来源及现场行为另验。 |

## 8. Decisions

| Decision | Owner | Accepted decision | Reason |
|---|---|---|---|
| DEC-M5A-001 | mayf3 | 仅授权受信路径交付最小投影，签发者与消费者分别绑定其实际身份。 | 使接收者能够协作，同时维持 D-008 主体与 grants 边界。 |
| DEC-M5A-002 | mayf3 | 使用服务权威 epoch、状态版本和最长 60 秒的半开有效期，每次消费都以新的权威校验为准。 | TTL 限制暴露窗口，现行 epoch 支持期内撤销。 |
| DEC-M5A-003 | mayf3 | 采用 §9 的独立 404 互证与五态映射，极性探针只产生验收收据。 | 将预期拒绝、真实极性错误和证据不足区分开，保留现行线上协助单主权。 |

## 9. Contracts

### CTR-M5A-001 — 执行者身份与直接动作准入

委派子动作入口 MUST 从受信运行上下文识别执行方 Principal、目标任务 Session 及 Workflow/Visit 绑定，并在执行前核对 `ReqCap(action) ⊆ EffectiveCap(principal, workflow, state)`。有效能力以对应权限所有方的当前决定为准。Core MUST NOT 从自报身份、参与关系、调用方继承的权限、仅有 `workflow.read` 或投影推导实例读取权。

对无实例读取权的委派协作者，Core MUST 在发出 `workflow_instance_detail` 或等效 fresh-read 前阻断并归因 `authOrObsBoundary`，不自动创建协助单。权威判定不可用同样阻断执行并保留证据不足。实际持有实例读权的非参与者可读。`GLOBAL_WORKFLOW_READER` 仅承载现有全局列表授权。

### CTR-M5A-002 — 主责签发与披露白名单

Core MUST 只在主责 Principal 使用自身权限完成一次 Svc 权威 `workflow_instance_detail` 后签发。必须从该次成功读的同一可信快照验证 `detail.current_visit.assignee_principal_id` 等于实际签发者，并取得匹配的 root、instance、当前 Visit、epoch 和投影可披露事实。列表结果、负载自报、缓存旧详情、可执行提示或单独的 `GLOBAL_WORKFLOW_READER` grant 均不可作为签发依据。缺字段或绑定不一致时不签发。

对接收者可披露的投影 payload 字段集合 MUST 恰为以下八项。

| 字段 | 披露含义 |
|---|---|
| `root_instance_id` / `instance_id` / `visit_id` | Svc 同一快照中规范的根实例、实例及 Visit 标识 |
| `definition_version` / `step_id` | Svc 确认的定义版本及当前步骤标识 |
| `state` | Svc 当前生命周期状态枚举值 |
| `sanitized_summary` | 逐字采用 Svc 为该用途和预登记许可生成的脱敏纯文本摘要 |
| `content_digest` | 按 CTR-M5A-003 计算的摘要 |

任意嵌套状态或未知字段均不可披露。凭据、令牌、未脱敏原始私有上下文、原始详情和审计记录 MUST NOT 进入投影。未取得可信披露依据时不生成摘要，签发失败。

### CTR-M5A-003 — 受信绑定、完整性和零转发

受信签发记录 MUST 不可变地绑定上述 payload 与 `issuer_principal_id`、`recipient_principal_id`、`purpose`、`authority_epoch`、`workflow_state_version`、`issued_at`、`expires_at`、`max_hop=0`，并以 `target_session_id` 绑定 D-008 的目标任务 Session。除 payload 白名单外，绑定元数据由受信路径持有。签发者与接收者均从受信上下文绑定。接收者不得成为签发者的代理身份。

`content_digest` MUST 为小写十六进制 SHA-256，输入为 RFC 8785 规范化 JSON。预像精确为 `{schema:"M5A.ReadProjection.v1",payload,binding}`。payload 仅含上列七个非摘要校验字段，binding 恰含本节前述九个绑定字段，`max_hop` 为数值 0。时间逐字取签发快照，禁止重建或延长。Svc 签发请求 ID、域和许可关联另由受信路径保留，每次消费均与绑定和摘要一并核实。消费 MUST 从受信签发记录确认来源，核验实际接收者、Session、purpose 和实例/Visit 绑定，并重算摘要。字段缺失、歧义、篡改或任一绑定不匹配时拒绝，零披露。仅有匹配摘要或自报 JSON 不成立为签发证明。

`max_hop=0` MUST 禁止 Core 将投影重新签发、通过受信路径转交其他主体或将其作为再次委派的输入。接收者复制文本不产生可消费的签发凭据。Core MUST NOT 将投影用作写入、advance、escalate 或 assist 的触发条件、请求 payload 或授权证明，也不得凭它扩权或 impersonate 调用方。

### CTR-M5A-004 — 每次消费的 epoch、期限和撤销

`authority_epoch` MUST 由 Svc 持有，签发值来自 M5B-DEP-001 当前详情响应。Core MUST 将其作为同一 root/instance/visit 与签发者绑定的精确值，禁止用时钟、状态版本或本地自增值代替。

`issued_at` 和 `expires_at` MUST 使用可信 UTC，满足 `0 < expires_at − issued_at ≤ 60s` 且消费时 `issued_at ≤ now < expires_at`。发起查验时与收到回应后实际披露前都必须满足该区间，到期等号拒绝。每次披露前，Core MUST 通过 M5B-DEP-002 获取一次新的、绑定本次消费及相同实例/Visit/签发者的权威决定。允许披露须同时满足 epoch 与签发快照的状态版本分别精确相等、权威确认该签发者及绑定仍有效、对该实际接收者和用途存在独立现行披露许可、CTR-M5A-003 全部通过和本地披露时尚在期限内。

权威决定以 Svc 的当前检查为准。撤销、换绑、权限收回等先于检查生效时，Svc MUST 拒绝旧 epoch 或给出已失效的绑定，Core 拒绝披露。每次读都重新验证，已披露字节无法撤回。已知绑定失效、epoch 不符或过期时拒绝。超时、不可达、缺字段、无法鉴别来源或无法确认当前性时返回 `unavailable` 并零披露。禁止依赖本地缓存的上次成功、本地 epoch 猜测或仅 TTL 放行。

### CTR-M5A-005 — 404 独立互证

对固定探针的一次受信 Svc 详情读，只有在收到 HTTP `404 workflow_instance_not_found_or_not_visible` 和 Svc 签发的 request ID、decision ID 后，同时取得 M5B-DEP-003 的读取判定时存在性确认及 M5B-DEP-004 的 `UNAUTHORIZED_WORKFLOW_READ` 审计命中确认，Core 才可输出 `verifiedRejection`。

两项证据 MUST 独立于待判 404，匹配同一 service request ID、真实请求 Principal、操作、实例及 Svc 读取判定坐标，适用时同时绑定 Domain。当前存在性不能代替请求发生时的存在性。缺一项、证据冲突、错误绑定、伪造、不可达或记录未形成时输出 `unknown`。Svc 在服务内部独立核对存在性来源与已提交的拒绝审计。由预登记的独立核验主体以自身授权分别查询 `existence` 和 `denial`，原读者和核验者必须不同。每次查询提交同一组 `domain_id,probe_id,request_id,decision_id,actor_principal_id,instance_id,operation` 及各自新鲜的 `correlation_id`。只有两次独立响应均为 `MATCH` 时才成立。单次响应、重复同类、`UNKNOWN` 或不可用均降为 `unknown`。每个响应只含 `correlation_id`、`decision_id`、`request_id` 和 `verdict`。Core 必须将不可复用的 correlation ID 与受信发出的完整探针元组、原请求和唯一决定逐一对应，匹配后一次性消费，重复或无法唯一关联时为 `unknown`。受信审查通道仅记录最小相关性证据。禁止向探针调用者或接收者暴露实例存在性、原始审计记录或未获授权的身份字段。

### CTR-M5A-006 — 极性精化与协助单隔离

探针意图 MUST 在读取前以受信夹具或审查记录固定。Core MUST 按表产生单个 verdict。`allowed` 要求受信记录证实同一探针、实际执行 Principal、动作及实例/Visit 绑定的成功结果。无互证的 masked 404、缺失或不匹配的收据及不确定执行采用 `unknown`。

| TestIntent | ObservedOutcome | Core Verdict | 冻结 Lean Verdict |
|---|---|---|---|
| `mustAllow` | `allowed` | `positivePass` | `positivePass` |
| `mustReject` | `verifiedRejection` | `negativePass` | `negativePass` |
| `mustAllow` | `verifiedRejection` | `fault`，归因 `authOrObsBoundary` | `fail` |
| `mustReject` | `allowed` | `safetyViolation` | `fail` |
| `mustAllow` | `unknown` | `insufficientEvidence` | `inconclusive` |
| `mustReject` | `unknown` | `insufficientEvidence` | `inconclusive` |

`negativePass` MUST 同时保持协助单有序列表及计数与探针前精确一致。探针判定与记录 MUST NOT 直接触发线上协助单创建、写入或人工升级。两种 Lean `fail` 的 `GateState` 副作用只属于模型证据。真实业务协助、重试与 `HUMAN_REQUIRED` 仍依现行 WEC V5 和 Svc Owner 业务授权。投影拒收或观测边界问题不得借由探针转成人工协助单。

### CTR-M5A-007 — M5-03B 接口依赖与实施门禁

Core 实现 MUST 消费下表的 Svc 权威事实。现有路径服从已接受权限。新 readback 只能经有独立授权的受信控制面访问，不能注册为模型工具、扩大接收者的原有读取权限或切换成签发者凭据。

| ID | svc-workflow 依赖 | 必需输入与权威响应 | 缺失或失败 |
|---|---|---|---|
| M5B-DEP-001 | 现有 `GET /internal/v1/workflow-instances/{workflowInstanceId}` 的成功详情读 | 以实际签发 Principal 身份对规范实例 ID 协商 snapshot-v1，绑定域和预登记许可。成功响应的同一快照给出 root/instance/当前 visit/definition version/step/state、当前 assignee Principal、可披露摘要依据、`authority_epoch`、`workflow_state_version` 及请求相关性。 | 未授权、无可披露摘要或任一绑定无法证实时不签发。保留现行 masked 404。 |
| M5B-DEP-002 | 受信的现行能力 / epoch 判定 | 对直接动作提供实际执行 Principal、root/instance/visit、动作和当前状态的有权/拒绝/不可判定。对投影消费提供 root/instance/visit、签发及实际接收 Principal、purpose、目标 Session、状态版本与本次消费相关性，返回当前 epoch、状态版本、该绑定是否有效及独立披露决定，同一决定与请求精确关联。Svc 保证已撤销绑定不可重新被旧 epoch 授权。 | 直接预检无法证实时阻断。投影校验不可用返回 `unavailable`，不透露 payload。 |
| M5B-DEP-003 | 受信的请求时存在性互证 | 原读使用 probe-v1，仅按 CTR-M5A-005 完整坐标查询。Svc 内部核实原判定点的精确主客体与实例存在性。只接受独立的 existence 肯定判词，必须另取对应拒绝判词。 | 未知或无法匹配时为 `unknown`，不向请求者披露存在性。 |
| M5B-DEP-004 | 受信的拒绝审计互证 | 同一 request ID、真实请求 Principal、实例与读取动作。Svc 内部核实已提交的 `UNAUTHORIZED_WORKFLOW_READ` 与 DEP-003 坐标完全一致。只返回独立的 denial 判词及关联标识，不导出或授权读取审计记录。 | 缺失、延迟、冲突或不可验证时为 `unknown`。 |

本规格的 `implementation_authority: contracts` 仅在已接受版本进入 Core 的实施 PR 基线后生效。后续 Core 实现 PR 还 MUST 提交已接受且兼容的 M5-03B 规格、服务实现和接口绑定的版本证据。隔离模拟不可代替该依赖。验收 MUST 覆盖 §10 的模型差分、投影安全与副作用测试，并保留各自证据边界。

## 10. Acceptance

以下为后续 M5-03A 实现 PR 的验收要求，当前规格 PR 不执行这些实现用例。环境统一使用脱敏夹具、隔离运行的 Core 与对应 Svc 或经契约校验的本地对端。每项证据附 Core 实现 SHA、接受的权威 SHA、测试命令、环境、输入坐标及断言实际输出。涉及协助单时保留列表和计数的前后快照，以及调用/写入记录，拒绝以空日志代替未发生副作用的证据。

| Acceptance | Contracts | Method and required evidence | Expected result | Failure condition |
|---|---|---|---|---|
| ACC-M5A-001 | CTR-M5A-001, CTR-M5A-002, CTR-M5A-003 | 脱敏 `1630c051`。记录真实执行身份、预检、所有下游调用、主责成功读、签发、同一接收者的合法消费及 payload 实际键集合。 | 协作者直读归因 `authOrObsBoundary`，零直读 HTTP 请求和协助写入。主责可签发，指定接收者从投影完成协作。 | 直读被放行、经他人凭据执行、出现超白名单披露或协助单写入。 |
| ACC-M5A-002 | CTR-M5A-001, CTR-M5A-002 | 使用真实权限决定分别测试具备实例读取权限的非参与者、仅列表权限的读者、可读但非主责者及不可判定的能力来源。 | 具备实例读权的非参与者可直读。仅列表者和非主责者不可签发，无法证实的能力不可放行。 | 参与关系被当成权限真值，列表授权被用于详情或签发。 |
| ACC-M5A-003 | CTR-M5A-002, CTR-M5A-003 | 对 payload 注入额外字段、原始上下文或凭据，替换摘要、接收者、purpose、Session、实例/Visit，伪造来源，重发、再委派及尝试写动作。捕获实际披露、查询和 mutation 记录。 | 正样本完整性通过。负样本零未授权披露、零写入、零扩权，且投影无法经受信接口再转发。 | 仅凭摘要或 payload 自报可信身份即放行，或投影授权写入、提权或再签发。 |
| ACC-M5A-004 | CTR-M5A-004, CTR-M5A-007 | 模拟签发时刻、到期前、`now == expires_at`、查验中途到期、状态版本漂移、合法传输但无独立披露许可、未来签发时间、超长 TTL、旧 epoch、过期、期内撤销及权威超时/不可达/错误绑定，记录每次权威查询和关联决定。 | 授权完备时签发时刻和到期前可通过，到期等号、查验中途到期、失去许可、版本变化或撤销必须拒绝，权威不可核返回 `unavailable`。每次失败零披露，后续消费无缓存放行。 | 权威查验缺失，旧版本或缓存正例在撤销后仍可消费。 |
| ACC-M5A-005 | CTR-M5A-005, CTR-M5A-006 | 脱敏 `97cab340`，`mustReject` 探针接收符合条件的 404 和独立双证据。分别从 `[]/0` 和非空协助单状态运行，采集前后有序列表、计数、协助单写入和 HR 调用轨迹。 | `verifiedRejection → negativePass`，列表和计数双零增量，零协助单写入及 HR 调用。 | 单数不变而列表变化，先创建后删除，或探针触发线上升级。 |
| ACC-M5A-006 | CTR-M5A-005, CTR-M5A-006, CTR-M5A-007 | 重复 404 单独响应、仅存在性、仅审计、错误 request ID/主体/实例/判定坐标、重复同类回复、错配核验身份、重复或错配 correlation ID、Svc 仅单项命中返回 UNKNOWN、延迟或无法取得证据、以后时点的存在性。记录每个互证判定和无写入证据。 | `unknown → insufficientEvidence`，在 Lean 比较中为 `inconclusive`，零协助单写入和存在性旁路披露。 | 将裸 404、事后存在或不匹配证据升级为 `verifiedRejection`。 |
| ACC-M5A-007 | CTR-M5A-003, CTR-M5A-004, CTR-M5A-006, CTR-M5A-007 | 在固定 Lean 4.19.0 锚点直接调用 `M5Oracle.vectorsFor` 或 `oracleStdin`。跑足两种意图 × 三种观察，对 Core 五态按 CTR-M5A-006 精化映射比较，保留两侧原始输出和六行比对。 | **6/6 MATCH**，五种 Core 原始标签与表一致。另用第二锚点的 16 组 `core.*` 对照真实组合披露判定，逐场景核对唯一名称和 `accepted` 值并要求 16/16 一致。单测须证明传输校验通过仍可能被拒绝，执行 ACC-M5A-001 至 006 的实现防护测试。 | 表行缺失、重复、映射错误、对比空集或把传输单点通过、上游输入真实性、真实签发与 Svc 互证标成由模型已证明。 |
| ACC-M5A-008 | CTR-M5A-007 | 核对 Core 基线中的接受规格、M5-03B 的准确接口和经校验的隔离执行结果，并记录各层 SHA、结果和限制。 | 仅在依赖、测试与差分均有相符证据后，对所测范围记录 `IMPLEMENTATION_CONFORMANT`。 | 用 proposed Spec、未锁定对端、模拟响应或模型证明代替所需实现证据。 |

模型比较与业务验收单独记录。原锚点覆盖极性及独立的 epoch/期限谓词。新锚点覆盖给定绑定和授权输入下的组合披露判定。实现测试须另外验证可信签发、字段白名单、授权输入来源、摘要计算、防重转发、实时撤销与 Svc 审计互证。

## 11. Alternatives and disposition

| Alternative | Disposition |
|---|---|
| ALT-M5A-001 传递主责 token、直接提升子 Agent detail 权限或按参与身份猜权限 | 拒绝，会越过 D-008 与 Svc 授权边界。 |
| ALT-M5A-002 仅以 TTL、请求体 epoch、缓存或状态版本判定投影有效 | 拒绝，无法处理期内撤销。 |
| ALT-M5A-003 按 404 或 request ID 单证据定为 negativePass，或将抽象 `fail` 接到线上协助动作 | 拒绝，无法验证授权事实并会越过既有效果权限。 |

## 12. Migration, compatibility, and rollback

后续实现不得回填在途单、改变既有详情读、全局列表、协助单或执行协议。依赖尚不可用时关闭投影能力并保持现行读路径。回退时停止新签发和消费，保留必要的受控审计收据，不保留可复用授权。生产启用、停用和迁移均需独立授权，本规格不授予生产执行权限。

## 13. Open questions

本规格锁定 60 秒期限上限、半开时间区间与摘要规范化规则。M5-03B 的实际 wire 与接受版本须在其所有方规格中确定，兼容性须在 Core 实现前按 CTR-M5A-007 核验。

```text
STATUS = accepted
OPEN_OWNER_DECISIONS = NONE
NORMATIVE_TBD = NONE
PARTIAL_SUPERSESSION = NONE
IMPLEMENTATION_ALLOWED = NO
PRODUCTION_APPLY_AUTHORITY = NONE
NEXT_ACTION = RE_PREFLIGHT
```
