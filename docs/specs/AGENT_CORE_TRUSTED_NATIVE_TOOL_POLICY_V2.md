---
spec_id: AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V2
status: proposed
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: SUPERSEDE
repository: mayf3/dsh-agent-core
authoring_base: 88263858e461a236b278437c9b89fb4b995da296
scope:
  - Existing opt-in native process policy and one installation-pinned article review profile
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

# Agent Core 原生工具限制及受信审稿进程选择

## 1. Goal

在同一执行者兼任多个节点时，仅对安装方指定的审稿工作使用兼容运行包。保留正常提交和退回，原案恢复可核验。

## 2. Scope and non-goals

保留全体既有进程的原生工具契约。新增范围仅含一条默认关闭的文章审稿接线。无新身份、委托、Broker 权限、平台、追溯、全局 DSH 替换、提权或生产许可。主机仍处于协作信任模型，原生工具限制不等于恶意代码隔离。

## 3. Authority and dependencies

提议完整替代 V1。V1 仍有效，本稿无实施权。接受时须在同一事务中登记 V1 为 superseded 并反向指向 V2。先解决治理锁和旧元数据的原样校验问题。未通过时不得接受。主干包含经独立复核、有权人接受的最终文本后，才可按本文授权另行实施。

保留 V1 记载的 DSH Agent Note 2026-10-28-trusted-native-tool-policy 约定，沿用其初始化和最终派发协议。上方固定的 DSH head 取自 V1 的接受记录，仅为历史复核坐标。实施前须核实配对原约定已审合并且目标制品兼容。无新增跨仓协议。WEC V5、PPR V2、Owner Followup V1、受派人提交 V3 仍分别控制派工、恢复、独立复测及提交。本文不授予其任何权限。若需改变任一上位规则，先重新定界。

## 4. Current State

STATE-RP-001　基线 88263858e 由同一 Router 对应进程按精确 agentId 取策略，无法为共享主体按审稿实例单独选择进程配置。

## 5. Observations

OBS-RP-001　2026-12-29 核对该提交 packages/agent-router/src/process-registry-native-policy.js 第 5–11 行、process-registry.js 第 365–393 行及 packages/production-runtime/src/workflow/run-delivery.js 第 14–30 行。前者只按 agentId 解析策略，后者保留真实请求及身份。V1 第 2 节排除任务覆盖，第 7 节第 1 项排除由任务字段选策略。

OBS-RP-002　同日封存的脱敏定义投影中，文章 v11 的 reviewing 与 outline_review 共享固定执行者。审稿有 advance-to-reader-test 和 return-to-authoring-from-review 两条出口。仅限定义快照。

## 6. Claims and assumptions

CLM-RP-001　SUPPORTED。同一身份在相同安装下，仅因审稿委任而选择不同工具策略，将改变 V1 的选择规则。只改进程复用条件不能实现这一选择。产品实装与业务效果均未证明。

## 7. Evidence relations

EVD-RP-001　OBS-RP-001 和 OBS-RP-002 联合支持 STATE-RP-001 及 CLM-RP-001。来源为固定主干路径与 2026-12-29 P0 隔离核对的 worker-scope.txt 和 edges.txt。仅证明存在共享执行者，不证明任何任务已提交或已交付。

## 8. Decisions

DEC-RP-001　请求允许一项新的选择行为。受信安装方可预先限定唯一审稿配置。受信进程管理器仅可根据独立核验的派工绑定，在初始化之前选择该配置。其余任务沿用原行为。默认关闭。

## 9. Contracts

### CTR-RP-001　保留既有逐进程策略

Only the trusted process-composition resolver may supply the optional policy for an exact stable agentId. The default resolver is unchanged. Agent definitions, route chains, prompts, model or provider responses, session state and task or user supplied fields cannot select or override it. The sole new input is an independently verified installation and assignment binding under CTR-RP-002. It cannot supply new permissions.

The wire value is versioned and immutable for one process generation:

```json
{
  "version": 1,
  "agentId": "agt_example",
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

### CTR-RP-002　受信安装与唯一派工

仅允许一份预先授权、不可变、可撤销的配置。冻结安装标识、有效期、域、文章定义及版本、reviewing 节点、执行主体、稳定 agentId、运行包、允许的操作及目标核验方式。仅纳入授权有效期内新建、未曾派工的 Visit。受信安装方须在首次计划前从独立来源确认上述坐标、当前有效业务实例、未关闭的原派工、原固定执行者、目标稿版本和限定读取对象，登记原 Visit、派工、目标及解析后的策略摘要。执行者、模型、消息、任务正文或工作流载荷不能签发或修改绑定。相同绑定只能重复读取。不同绑定冲突须拒绝。没有安装或已证实无关时走原路径。已纳入或归属不明时，不得降级。重启不得遗忘已纳入、已失效或待核状态。

每代均在准入前及实际投递前重验原绑定、当前派工、身份及配置有效性。沿用唯一 Router、原账本、原会话选择、原进程管理和对账。仅在现有生命周期可安全切换时，才可启动匹配配置的新代。复用要求身份、安装、进程配置、目标和策略摘要全部相同。无关工作不得进入受限进程。禁止并发第二执行者、抢占活跃工作、修改共享配置、重写原请求或另建账本。准入前忙碌沿现有等待路径，不耗业务次数。已准入后的争用或失联仍按原账本判定，不重置、不补发。

### CTR-RP-003　保留业务提交并独立出证

审稿仅可使用既有主体、Broker、原策略与安装许可共同允许的读稿、查询、原受派人提交及求助操作。不得新增 Broker Grant。只允许既有可精确判定的工具选择器，仍须 Broker 与 Svc 按原授权核验，提交只能由原受派人完成。仅能读稿的配置禁止启用。复测者不得代提交。受信宿主在模型请求前接入原进程的工具请求、结果、终止和权威目标回执，仅留必要摘要与关联键。原尝试存在成功写、待核写、漏帧、缺退出或不确定效果时不得自动重放。

每次即将读取、提交或求助时，受信边界须用已登记的原派工和真实回合来源重新核对目标与当前有效授权。读稿须限原版本、原摘要和精确对象。工作流操作须匹配原实例、原 Visit、当前受派主体、该步允许的操作与版本，且由 Svc 继续执行最终原子校验。仅有操作名或同一主体对别案也有权限均不足以放行。已观察的撤销、过期、目标或指派漂移、缺关联或不能强制上述约束时，必须在调用产生新效果前拒绝。投递回执不能延长授权。不能保证该边界时禁止选择本配置。已发出的在途请求只按原键对账，不宣称能撤回已发生的效果。

自动复测仅适用既有系统升级入口 SYSTEM_EXECUTION_ESCALATION 和 ATTEMPTS_EXHAUSTED。原求助命令与业务执行证据分别核实。账本当前投影要求同一实例和 Visit 只有一条匹配的当前尝试，末代等于升级计数。原始历史仍须逐代核验，不能只取末代。试点固定三代缺稿，每代有相符的 settled、精确退出、缺稿读回，且无其他调用或业务写。独立复测原稿已恢复后仅可依 CTR-OF-008 解除同一求助，按现有 WEC 恢复门对同一派工只接续一代。受派人主动求助沿原流程处理，不凭这份授权自动解案。求助、技术接办和解案记录均不等同于原业务效果。第四代还须核验真实审稿 Submission、Event、原键回执、源 Visit 和新目标，不以唤醒、读稿或引擎终态代替。

仅独立登记方可发布原件与复测回执，Core、Owner 和模型均不得自证。按既有 CTR-OF-008 核对原账本及每代终止、不可变目标、求助、轮次、权限和复测结果。复测只读。按键排他持久写入，冲突不得覆盖。发布前、读取时及动作前重验。仅限一个已委托 Owner、启用后的新案、最长 24 小时。超过 2 秒等待未见有效回执，本轮拒绝。撤销、到期、已观察的时钟回拨或状态不明立即拒绝续办，不能重启清除撤销。禁止补历史证据、日志正文及凭据。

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
8. Agent Core and DSH tests are isolated and deterministic; no model, service, production process, credential, or A43/A44 runtime is used.

### ACC-RP-002　CTR-RP-002

隔离使用正式入口、受限 DSH、原 Router 和独立 Svc。交错投递同一主体的 reviewing、outline_review 与普通工作。用同一主体确有权的另一实例和同实例后继 Visit 验证越界操作被拒，另测受理后、实际读或写前撤销与过期，必须无新目标效果。已发出时撤权只允许按原键查证。另测忙碌、重启、错绑定、未知指派、撤销。核对进程摘要、账本、会话和回执，仅目标命中一次。误派、并行执行、降级、额度误扣或其他工作改变均失败。

### ACC-RP-003　CTR-RP-003

隔离运行真实受派进程、Broker、Svc、独立受保护写入和读取。用两份新样本分别核查携 reviewSummary 前进及有合法根因的退回。另核同 Visit 三代缺稿、系统次数耗尽、原稿恢复、一次解案与一次重派、第四代同一受派人提交并推进到读者复核。主动求助、末代错绑或漏代不得自动续办。撤权后零解案和零重派。记录交叉目标、漏代及写入无回执的反例。保留工具摘要、终止、服务端事件、目标访问及回执。迟到、未知效果、缺证明、时钟回拨、伪造来源均须阻断。缺少业务回执不得判定交付。

## 11. Alternatives and disposition

排除全局换包、任务级动态授权、另建 Agent、旁路派工及以目录可写作为签发权，分别会扩大范围或损坏原任务归属。

## 12. Migration, compatibility, and rollback

无数据迁移。先撤销登记并停新接办，排空或核清在途写，保留原账本和处理记录。仅在确认无未决效果、不可跨进程误复用后恢复旧运行包。不得回放未知结果、删除历史或恢复过期委托。

## 13. Open questions

待独立复核与 Owner 决定是否接受受限选择。治理锁、前驱元数据原样校验以及引用 V1 的既有契约仍须逐项核实。安装与生产另行授权。
