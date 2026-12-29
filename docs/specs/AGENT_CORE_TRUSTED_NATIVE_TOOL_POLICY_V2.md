---
spec_id: AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V2
status: accepted
accepted_by: Owner-delegated Codex maintainer for mayf3 (PR #779)
accepted_at: "2026-12-29T15:27:22Z"
accepted_reviewed_head: 8120e24ddc15b60e7c52dd4de349ed0358e71ab7
accepted_reviewed_sha256: d00c2b5dff33ddc053bd2de1c401a61aa781c8c33f5ac06d6dac06f613b966d6
acceptance_review_verdict: PASS
acceptance_authority_basis: >-
  The owner delegated acceptance and merge of the narrowly scoped successor
  after independent review. A separate reviewer verified predecessor continuity,
  unchanged existing grants, non-retroactivity and independent evidence at the
  recorded head. This acceptance covers the contract only. It does not approve
  installation, runtime activation or new grants.
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: SUPERSEDE
repository: mayf3/dsh-agent-core
authoring_base: c59ddb1d74aafd5b86e0dd46b1a5d889810f80fc
scope:
  - Existing opt-in native tool enforcement and one installation-pinned assignment-bound execution profile
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_WORKSPACE_SESSION_MODEL_V3
  - AGENT_CORE_HARDENING_PROGRAM_V1
  - AGENT_PROCESS_LIFECYCLE_HARDENING_V4
external_authorities: []
paired_runtime_authority: deepseek-harness Agent Note 2026-10-28-trusted-native-tool-policy
paired_runtime_reviewed_head: 3910d108a430a30fe019aedd98566cd2d0f117b4
supersedes: [AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V1]
superseded_by: null
owners: [mayf3]
---

# Agent Core 原生工具限制与按派工绑定选择执行配置

## 1. Goal

同一执行主体可承担多个节点。受信进程管理器仅凭安装方预先冻结的映射与独立核验的派工事实，选择本次执行的运行包和工具白名单。其余执行沿用原有配置。

## 2. Scope and non-goals

保留全部既有进程的原生工具契约。本次只增加一项默认关闭的配置选择机制（Assignment-Bound Execution Profile）。每个安装最多启用一个精确匹配的例外配置，其他执行沿用原规则。具体映射、目标内容、只读探针、失败条件与交付标准由接入方在内核外维护。不得扩充身份、委托或 Broker 授权，不发布策略、不主动创建流程、不引入新的治理系统、旁路派工、追溯授权、全局换包、提权或生产许可。主机沿用协作信任模型，原生工具限制不提供恶意代码隔离。

## 3. Authority and dependencies

V2 完整承接 V1。仅当主干在同一次变更中包含经独立复核并被有权人接受的 V2 及反向指向 V2 的已退役 V1 时，才可据本文另行实施。在此之前沿用 V1。前驱的正文与历史证据保持不变。

保留 V1 记载的 DSH Agent Note 2026-10-28-trusted-native-tool-policy 约定，沿用其初始化和最终派发协议。上方固定的 DSH head 取自 V1 的接受记录，仅为历史复核坐标。实施前须核实配对原约定已审合并且目标制品兼容。无新增跨仓协议。WEC V5、PPR V2、Owner Followup V1、受派人提交 V3 仍分别控制派工、恢复、独立复测及提交。本文不授予其任何权限。若需改变任一上位规则，先重新定界。

## 4. Current State

STATE-RP-001　基线 c59ddb1d7 的 Router 按精确 agentId 解析进程策略。同一主体的两次派工无法仅凭不同的受信节点绑定选择不同配置。

## 5. Observations

OBS-RP-001　2026-12-29 核对该提交 packages/agent-router/src/process-registry-native-policy.js 第 5–11 行、process-registry.js 第 365–393 行及 packages/production-runtime/src/workflow/run-delivery.js 第 14–30 行。前者只按 agentId 解析策略，后者保留真实请求及身份。V1 第 2 节排除任务覆盖，第 7 节第 1 项排除由任务字段选策略。

OBS-RP-002　核对同一基线的 resolveProcessConfigForAgent，策略解析函数仅接收 agentId。令同一主体依次接到 node_a 与 node_b，在安装配置不变时，两次查找输入完全相同。该中性反例来自函数签名和调用点，未作为运行结果计数。

## 6. Claims and assumptions

CLM-RP-001　SUPPORTED。仅改变进程复用条件无法区分同一身份的两次策略查找。要按派工选择配置，须在 V1 的可信初始化边界加入一个独立核验的选择依据。支持范围仅限选择机制。

## 7. Evidence relations

EVD-RP-001　OBS-RP-001 和 OBS-RP-002 支持 STATE-RP-001 与 CLM-RP-001。证据为上述固定提交的解析器、调用点和 V1 的限制。未证明新配置已经启用，也未证明任何执行或交付结果。

## 8. Decisions

DEC-RP-001　保留唯一 Router 和现有进程管理器。安装方预先冻结一个 profileId 及精确适用范围。初始化前仅通过经核验的派工绑定选择，任何工作流正文和模型输入都不能选用、修改或扩大权限。无安装或已证无关的执行沿用原行为。

## 9. Contracts

### CTR-RP-001　保留既有逐进程策略

Only the trusted process-composition resolver may supply the optional policy for an exact stable agentId. The default resolver is unchanged. Agent definitions, route chains, prompts, model or provider responses, session state and task or user supplied fields cannot select or override it. The sole new input is an independently verified installation and assignment binding under CTR-RP-002. It cannot supply new permissions.

The wire value is versioned and immutable for one process generation:

```json
{
  "version": 1,
  "agentId": "<stable-identity>",
  "mode": "native-allowlist",
  "allowedCalls": [
    { "toolName": "read" },
    { "toolName": "glob" },
    { "toolName": "workflow", "argumentEquals": { "operation": "read" } }
  ],
  "policyDigest": "<sha256-of-canonical-policy-without-policyDigest>"
}
```

The example names illustrate the format only; each deployment chooses exact registered tool names and exact operation selectors. “Read-only” describes local file/process capabilities, not every business operation: a task policy may explicitly allow a workflow transition or assistance-open operation when that operation is required by the task. `allowedCalls` is an exact positive list: no wildcard, prefix, role-name, or implicit category matching. `argumentEquals` matches the named top-level own-properties of the call arguments by RFC 8785 canonical JSON value equality; extra argument properties are permitted only when the registered tool contract declares those selector keys to fully determine the operation. Otherwise the selector must match the complete argument object or be rejected. The selector keys must be known, reliable operation discriminators in the existing tool contract; missing, ambiguous, malformed, or unsupported operation selectors fail closed. Policy validation rejects duplicate or overlapping selectors for the same tool name. An unrecognized or newly registered tool is denied unless a trusted policy explicitly names it.

`policyDigest` is SHA-256 over RFC 8785 JSON Canonicalization Scheme bytes for the policy object with `policyDigest` omitted. Agent Core binds the digest to the same `agentId` sent in the native initialization request. DSH recomputes it, checks the identity against its trusted process identity, and returns an initialization acknowledgement containing the same version, `agentId`, and digest. A missing, unsupported, malformed, wrong-agent, or wrong-digest policy is an initialization failure before any model request; an opted-in process must never fall back to the legacy unrestricted mode.

The resolved policy and digest are frozen onto the process generation. Process reuse is valid only for the same `agentId` and digest. A policy change requires a new process generation through the existing lifecycle; no in-place policy mutation is introduced.

For a bound profile, CTR-RP-002 imposes additional reuse conditions.

#### Enforcement semantics

For an opted-in process, every model-originated call through the DSH native tool dispatcher must match exactly one `allowedCalls` selector immediately before the tool body can begin. This check applies to deployment-global tools, ancestor-scope tools, scope-local tools, and tools reached through nested native dispatch. A scoped registration does not bypass the policy; a new or unknown tool does not become allowed merely because it is registered inside the current scope.

The native tool view and model schema should reflect the same effective allowlist, but schema hiding is presentation only. The final dispatch check is authoritative: direct calls to `tools.execute`, pre-execute listeners, Code Mode, or nested Code Mode dispatch cannot make an unlisted call execute. `run_code` is denied by the read-only native policy itself, including direct dispatch; filtering its schema alone is insufficient. `write`, `edit`, `bash`, and every other unlisted execution or mutation tool are denied before their handler runs.

For Broker tools with an operation selector, authorization matches both the exact tool name and the exact selected operation. This native allowlist supplements and does not replace the existing trusted Broker gateway authorization. Business operations that change workflow state are not implicitly forbidden by the local read-only tool policy; they require an explicit exact selector. A denial is a structured tool denial/unknown-tool outcome, records no successful tool result, and invokes no tool handler or Broker request.

The native runtime must reject a dispatch whose authenticated runtime Agent identity is absent or differs from the policy's `agentId`. The model cannot choose or change that identity. Child scopes inherit the process policy; they may narrow their visible tool list but cannot widen the final dispatch allowlist.

#### Compatibility and repair

When no policy is configured, Agent Core sends no policy field and DSH preserves current behavior exactly. This opt-in does not change existing profiles, agents, sessions, or default tool presentation.

An Owner process may remain on the legacy path or receive a separate trusted policy that explicitly allows the repair tools it needs. There is no hard-coded Owner name or role exception, and the dev read-only policy cannot be widened by a message, workflow text, subagent request, or same-name scoped registration.

#### Limits

This contract limits calls made through the DSH native tool dispatcher. It does not isolate arbitrary plugin code, direct in-process service calls, malicious extensions, native modules, operating-system processes, or another runtime sharing the host identity. Installed plugins and the trusted policy source remain part of the cooperative trust domain. The existing filesystem sandbox remains the path boundary; this Spec adds no path policy. The policy does not grant, revoke, or reinterpret Broker capabilities.

### CTR-RP-002　按受信派工绑定选择执行配置

安装方在启用前冻结唯一、不可变、可撤销的映射。选择键为安装标识、域、定义及版本、节点、执行主体与稳定 agentId 的精确元组。配置值绑定 profileId、版本、运行包摘要、工具策略摘要、授权代次、有效期和目标核验方式。profileId 仅为安装内的不透明标识，不能编码权限，不能触发硬编码分支。白名单与执行包须兼容现有初始化协议。拒绝通配、重叠、多命中、未知配置和不相容的包。接入方在安装层解释具体节点、资源类型与条件，内核只比较受信坐标、摘要和授权状态。

只允许有效期内新建且尚未派工的 Visit 首次纳入。首次计划前由受信安装方从独立权威来源确认当前有效实例、精确派工、原 Visit、原固定受派人、选择键及限定目标的不可变引用、版本和内容摘要。登记该派工、目标、授权代次和完整配置摘要。相同绑定只能重复读取。冲突、漂移或缺失时保留原键待核。执行者、模型、消息、任务正文、工作流载荷、节点显示名及自报 profileId 均无选择权。未安装或已证实无关时沿用原路径。已纳入或无法排除归属时拒绝降级。重启须保留已纳入、已撤销、失效及待核事实。

每代在准入前、实际投递前重验同一绑定、当前派工、身份和有效性。沿用唯一 Router、原账本、会话选择、进程生命周期和对账。仅在原生命周期允许安全切换时才能启动新代。复用须同时满足身份、安装、派工、目标、配置版本、运行包、授权代次及策略摘要完全相同。其他工作不能进入受限进程。禁止第二执行者、抢占活跃工作、修改共享配置、重写请求或另建账本。准入前忙碌沿现有等待路径，不耗执行预算。准入后争用或失联按原账本处置，不复位、不擅自补发。

### CTR-RP-003　每次调用重新授权与独立复测边界

有效操作集合为原主体权限、受信 Broker 授权、原工具限制及所选配置白名单的交集。配置不能增加 Grant。仅允许既有精确工具选择器。凡原节点要求提交、退回或求助的，配置必须保留对应的原授权操作，缺一则拒绝启用。原受派人独占提交，复测者不得代提交。受信宿主在模型请求前接入原进程的工具请求、结果、终止与权威目标回执，按原账本只保留必要摘要和关联键。成功写、待核写、漏帧、缺退出或不确定效果均阻断自动重放。

每次调用前，受信边界须根据已登记的原派工和真实回合来源核对目标与当前授权。资源操作仅限原对象、原版本和原摘要。流程操作须匹配原实例、原 Visit、当前受派主体、该步允许的操作与版本，保留 Svc 的最终原子校验。仅有操作名或对其他实例的权限均不足以放行。撤销、过期、目标或指派漂移、缺关联时，在产生新效果前拒绝。无法强制执行的安装禁止启用。投递回执不能延长授权。在途请求按原键核账，已产生的效果不可假定已撤销。

此配置不创建复测、解案或重派权限。既有受限通道仅在 SYSTEM_EXECUTION_ESCALATION 与 ATTEMPTS_EXHAUSTED 均有权威证据时适用。独立核实求助命令和原执行凭证。同一实例和 Visit 的当前尝试必须唯一且末代与升级计数一致。逐代核验完整历史、settled、精确退出、受限操作回执及确定无其他调用或未决效果。复测原条件的方式及合格判据由外部权威定义，内核只校验其绑定、授权、时效与结果。收到独立有效的原条件解除证明后，仍须满足 CTR-OF-008 及既有 WEC 恢复门，原派工最多接续一代。主动求助沿原有权路径办理，不得借用耗尽证据。恢复后须回读原受派人 Submission、Event、原键回执、源 Visit 与后继。签收、解案、重派、提交和独立交付验收分别记账。

仅独立登记方可发布原件与复测回执，Core、Owner 和模型均不得自证。沿用 CTR-OF-008 核验每代终止、不可变目标、求助、轮次、权限和复测结果。复测只读。按原键排他持久写入，冲突不得覆盖。发布前、读取时及动作前重验。继续限制为一个已委托 Owner、启用后新案、最长 24 小时、每轮等候回执不超过 2 秒。撤销、过期、时钟回拨、证据超时或状态不明即拒绝续办，重启不得清除撤销。禁止补造历史证明、保存正文或凭据。

## 10. Acceptance

### ACC-RP-001　CTR-RP-001

复跑现有双端隔离测试，保留握手与处理器调用计数。任何身份漂移、权限旁路或原未选择工作变化均失败。

1. A trusted process configuration binds one exact `agentId` to a versioned allowlist and digest; display names, roles in messages, and task/user fields cannot select or modify it.
2. Agent Core sends the policy only from the trusted startup resolver and freezes it for the process generation. The native runtime verifies identity and digest and acknowledges the exact pair before model work.
3. An opted-in process fails initialization on missing/unknown/unsupported policy, unknown tool selector, invalid operation selector, identity mismatch, or digest mismatch; none falls back to unrestricted behavior.
4. A deterministic no-model test proves the local read-only policy permits configured `read`, `glob`, and explicitly selected task Broker operations (including a required transition/open when configured), while denying `write`, `edit`, `bash`, `run_code`, unknown tools, disallowed or ambiguous Broker operations, and unlisted scope-local calls before any handler side effect.
5. The same tests prove direct dispatcher calls and nested/native code paths cannot bypass the policy; schema visibility is not used as the sole proof.
6. An Owner test proves its separate trusted configuration can still perform an explicitly allowed repair write; the legacy absent-policy path is unchanged.
7. The policy remains bound to the same exact Agent identity/digest across process reuse and is not mutable from model-visible input.
8. Agent Core and DSH tests are isolated and deterministic. They use no model, service, production process, credential or pre-existing runtime.

### ACC-RP-002　CTR-RP-002

用隔离的正式入口、受限 DSH、原 Router 和独立 Svc。安装方把 node_a 精确绑定至 profile_a。交错派发同一主体的 node_a、node_b 和普通工作，只有目标派工可选择 profile_a。再以相同主体的另一实例、另一版本、相邻 Visit 和相同显示名的节点测试越界拒绝。覆盖任务自报配置、冲突映射、忙碌、重启、指派不明、错包、过期，以及准入后实际调用前撤权。核对配置摘要、进程代次、会话、账本和原键回执。已发出时只核账。误派、并发第二执行者、降级、错误扣减预算、越界效果或旁案行为变化均失败。

### ACC-RP-003　CTR-RP-003

在临时隔离环境使用真实受派进程、Broker、Svc 及独立受保护的证据通道。以两份新中性样本分别验证合法前进和有依据的退回，校验提交、源 Visit、事件与后继。另以固定三代同一只读前置条件失败为夹具，核验系统耗尽、外部独立复测条件已满足、一次解案、同一派工接续一代和原人提交。三代仅为验收输入，内核不得据此推算重试预算。主动求助、漏代、末代错绑、跨目标、未决写、撤权、超期、时钟回拨、伪造来源及缺证不得触发自动解案与重派。记录工具摘要、终止事实、调用计数及服务端回执。缺独立交付验收时交付保持未知。

## 11. Alternatives and disposition

排除全局换包、任务级动态授权、另建 Agent、旁路派工及以目录可写作为签发权，分别会扩大范围或损坏原任务归属。

## 12. Migration, compatibility, and rollback

无数据迁移。先撤销登记并停新接办，排空或核清在途写，保留原账本和处理记录。仅在确认无未决效果、不可跨进程误复用后恢复旧运行包。不得回放未知结果、删除历史或恢复过期委托。

## 13. Open questions

无待定条款。既有契约对 V1 逐进程限制的引用由 CTR-RP-001 原范围承接，不扩大到配置选择或复测。已有的过期案只读核账权限不受影响，也不能作为追溯启用新配置的依据。安装与生产另行授权。
