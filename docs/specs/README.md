# Governing Specs

Governing Specs live at stable paths:

```text
docs/specs/<SPEC_ID>.md
```

Syntax and lifecycle are governed by:

```text
.agents/protocol/SPEC_FORMAT_V0.md
.agents/protocol/SPEC_GOVERNANCE_V0.md
```

Lifecycle:

```text
proposed | accepted | superseded
```

Implementation progress, verification coverage, runtime state, and conformance are separate dimensions and are not written into Spec lifecycle.

Before non-mechanical implementation:

```text
status in implementation base = accepted
implementation_authority = contracts
requested work within active Contract scope = yes
```

This index is a navigation aid, not a second authority. File frontmatter and explicit supersession links are authoritative. Existing historical Specs are not bulk-rewritten or bulk-indexed during the pilot adoption.

## Accepted materials-only delegation

[AGENT_CORE_OWNER_INQUIRY_V1](AGENT_CORE_OWNER_INQUIRY_V1.md) covers one independently authorized Personal inquiry per reviewed card packet. Accepted under explicit owner delegation. Implementation requires both main integrations. No production authority.

## Website Human bound-Agent inquiry authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| [WEBSITE_HUMAN_WORKFLOW_INQUIRY_V1](WEBSITE_HUMAN_WORKFLOW_INQUIRY_V1.md) | accepted by Owner mayf3 on 2026-10-15; reviewed head `cec853e9`; effective after independent final-Head recheck and main merge | contracts after authority-branch merge; production apply none | bounded `BOUND_AGENT_PILOT` through one server-fixed original Router binding, Human intention/original controller separation, exact request-owned result/history/events and no replay; automatic Workflow targeting remains `NOT_SUPPORTED` |

## Fixed HR maintenance-installation authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| [HR_FIXED_S256_MAINTENANCE_INSTALLATION_V1](HR_FIXED_S256_MAINTENANCE_INSTALLATION_V1.md) | accepted lifecycle; reviewed 55ca8588, Owner A1–A4 scope and delegated exact semantics accepted 2026-09-26; effective after canonical docs merge | contracts after docs-first acceptance in implementation base; production apply none | only fixed app/two-route same-DS promotion under maintained custody/inhibition, truthful INSTALLED_WAITING/UNKNOWN and existing one-use private startup handoff; no changes to cut no-app-write boundary |

## Agent Core Modularity Phase A authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `DSH_AGENT_CORE_MODULARITY_PHASE_A_V1` | accepted 2026-09-24; reviewed proposal head `283ff1f1`; independent semantic review ACCEPT / 0 blockers; Owner closure-fix mandate persisted | contracts; production apply remains none | bounded structural authority for the read-only identity-provider package extraction, generic composition-injected Broker LOCAL-handler seam, tracked package-root public entry / trusted-pack closure, reverse-principal wiring preservation, and Workflow shutdown-drain propagation; no Auth/schema/state/deployment redesign |

## Canonical deploy offline package-manager authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `CANONICAL_DEPLOY_OFFLINE_PNPM_RESOLUTION_V1` | accepted 2026-09-14; reviewed head `ba4ef46…`, Owner mayf3 | contracts; production apply controlled operation | narrow successor for deterministic local pnpm resolution, exact declared-version enforcement, selected-Node/architecture binding, offline-only preflight before any trusted-root mutation, and one later bounded G2 deploy/projection chain |

## Workflow Human Principal projection authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_WORKFLOW_HUMAN_PRINCIPAL_PROJECTION_V0` | accepted 2026-09-14; reviewed semantic head `e8934d5...`; structure-only final re-audit PASS | contracts; production apply remains none | exact canonical Human UUID `8902db0d-429a-4e37-985c-f8b92d4b78fb` projection through the existing `workflow.admin` svc-workflow authority; trusted conditional POST plus mandatory fresh readback; no generic identity administration |

## Workflow global instance capability authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_WORKFLOW_GLOBAL_INSTANCES_CAPABILITY_V4` | accepted lifecycle in this branch; reviewed head `ea38081abac6cf6ce36ad4ae4bcf723578763bc4`; effective only after authority merge | contracts; production apply remains none | current whole-successor Broker contract, pinned to accepted svc Active Agent List V2, with unchanged transparent canonical `currentExecutorType` passthrough |
| `AGENT_CORE_WORKFLOW_GLOBAL_INSTANCES_CAPABILITY_V3` | superseded by V4 in the same atomic transaction; remains effective on current main until authority merge | historical immutable `contracts` field; effective authority none after supersession | historical predecessor pinned to svc Active Agent List V1 |
| `AGENT_CORE_WORKFLOW_GLOBAL_INSTANCES_CAPABILITY_V2` | superseded by V3 | historical immutable `contracts` field; effective authority none | historical global-instance Broker authority without the canonical current-executor passthrough |
| `AGENT_CORE_WORKFLOW_GLOBAL_INSTANCES_CAPABILITY_V1` | superseded by V2 | none | historical first global-instance Broker authority |

V4 pins the separately accepted svc-workflow V2 authority head
`5976d3900c8f0b8c2afe96d9d30d14d5811ca1fa`. That svc head and this dsh
acceptance are both off-main. This lifecycle transaction authorizes no
implementation, merge, deployment, production cleanup, Workflow mutation, HR
runtime change, credential change, or real HR dispatch.

## Scheduler self-service authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_SELF_SERVICE_SCHEDULER_TOOLS_V4` | accepted 2026-09-19; whole-successor supersedes V3; absorbs the SCHEDULER_SELF_HEALING_FROM_FEISHU_V1 §3 job_disposition authority by reference | contracts | `self_ops(status\|reconcile_turn\|job_disposition)` LOCAL + model-visible (infrastructure flag superseded for self_ops by Owner ruling SELF_OPS_MODEL_VISIBLE=YES, 2026-09-19); registry generic filter, scheduler manifest and all safety contracts unchanged; production apply authority remains none |
| [AGENT_CORE_SELF_SERVICE_SCHEDULER_TOOLS_V4_AMENDMENT1_CLONE_DISABLED](AGENT_CORE_SELF_SERVICE_SCHEDULER_TOOLS_V4_AMENDMENT1_CLONE_DISABLED.md) | accepted 2026-10-11 (Owner mayf3; reviewed head 1feec971 lineage from statically reviewed source delta 0b84a8224; V4 `amendments[]` backlink recorded) | contracts (additive eighth action; deployment via existing release process, rollback = revert) | ONE additive eighth action `clone_disabled` on the existing scheduler capability: same-Owner server-side atomic clone into a permanently disabled target, two-field CAS + §5.1 source-intent dedup + §5.2 provenance-gated outcome machine reused unchanged; seven existing actions and self_ops untouched; no new scope/admin/error-code; any successor-job enablement remains a separate per-job authorization |
| `AGENT_CORE_SELF_SERVICE_SCHEDULER_TOOLS_V3` | superseded by V4; historical Amendments retained (carried as incorporated body) | historical | prior self-service Scheduler + self_ops authority incorporated by V4 |
| `AGENT_CORE_SELF_SERVICE_SCHEDULER_TOOLS_V2` | superseded by V3; historical Amendments retained | historical | complete prior self-service Scheduler authority incorporated by V3 |

## Scheduler self-healing authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `SCHEDULER_SELF_HEALING_FROM_FEISHU_V1` | accepted 2026-09-17; reviewed head `3b65db3…`, Owner mayf3 | contracts; production apply none (separately gated) | first normative authority for the `self_ops.job_disposition` surface (§3); stale cross-revision auto-retry expiry with durable `retry_superseded_by_revision` disposition; tick admission-failure classification JOB_LOCAL vs GLOBAL_FATAL with fail-closed preservation; recovery matrix R1-R5 on existing formal surfaces |

## Governance transition

| Spec ID | Status in this branch | Kind | Scope | Supersedes on acceptance |
|---|---|---|---|---|
| `AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V3` | accepted 2026-10-15; explicit rc.3 update accepted 2026-11-07 under §14 (source c1fad897; PR #642 comment-6701500077; final review/main activation pending); historical rc.1 pin retained | invariant / governance adoption | `mayf3/dsh-agent-core` | `AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V2` |
| `AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V2` | superseded by `AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V3`; historical acceptance 2026-09-05 retained | invariant / governance adoption | `mayf3/dsh-agent-core` | `AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V1` |
| `AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V1` | superseded (by `AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V2`) | invariant / governance adoption | `mayf3/dsh-agent-core` | `AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V0` |
| `AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V0` | superseded (by `AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V1`) | invariant / governance adoption | `mayf3/dsh-agent-core` | `AGENT_REPO_KNOWLEDGE_GOVERNANCE_V1` |
| `AGENT_REPO_KNOWLEDGE_GOVERNANCE_V1` | superseded | legacy governance | repository knowledge model | — |

Other existing Specs remain at their stable filenames and keep their current lifecycle until explicitly reviewed.

## Structure policy whole-authority succession

| Authority | Lifecycle in this branch | Effect |
|---|---|---|
| [CODE_STRUCTURE_GUARDRAILS_V3](../../.agents/local/CODE_STRUCTURE_GUARDRAILS_V3.md) | accepted by Owner 2026-11-07; exact reviewed semantics `7f36750b`; PR #642 comment-6701500077, ruling `owner-20261107-642-643-1377` | whole successor to V2 and TE_V1, reciprocal native links; active only after independent final-HEAD review and main merge |
| [CODE_STRUCTURE_GUARDRAILS_V2](../../.agents/local/CODE_STRUCTURE_GUARDRAILS_V2.md) | superseded by V3 in the same lifecycle transaction | preserved historical policy and V1 predecessor link |
| [CODE_STRUCTURE_GUARDRAILS_V3_TRANSITION_EXCEPTION_V1](CODE_STRUCTURE_GUARDRAILS_V3_TRANSITION_EXCEPTION_V1.md) | superseded by V3 in the same lifecycle transaction | complete effective exception absorbed; exact tuple, visible debt and history preserved |

The existing verifier still requires the V2/TE predecessor lifecycle. Its V3
adaptation and #603 revalidation are separately authorized post-main tasks.
No new Current Decision is created; the Decision index has no structure-policy
entry. This index and the local README point to the native structural authority.

## Structure verifier implementation authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| [CODE_STRUCTURE_VERIFIER_CONFORMANCE_V1](CODE_STRUCTURE_VERIFIER_CONFORMANCE_V1.md) | accepted under Owner delegation; effective on main merge | contracts after accepted in implementation base; production apply none | verifier CLI coordinates, byte-preserving V1 registry validation, computed visible baseline-debt output, affected-surface candidate gating, fail-closed configuration, and regression acceptance for historical local `CODE_STRUCTURE_GUARDRAILS_V2`, wholly inherited by accepted V3; existing runner adaptation pending a separate post-main task |

## Agent primary Workspace authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_PRIMARY_WORKSPACE_OPENCLAW_COMPATIBILITY_V3` | accepted / current | contracts | exact 86-Agent historical OpenClaw Workspace in-place reuse authority; implementation only via bounded Contracts + PR #47 frozen plan + independent production approval |
| `AGENT_PRIMARY_WORKSPACE_CURATED_IMPORT_V2` | superseded | none | historical curated-import authority replaced whole by V3 |
| `AGENT_PRIMARY_WORKSPACE_IMPORT_V1` | superseded | historical legacy field | historical adopt-in-place / zero-copy authority replaced whole by V2 |

The V3 acceptance transaction is lifecycle-only relative to reviewed head
`401962beccdebb94e0f1ddc062b3d3f7efb49b0a` (reviewed base
`622cb7b6bae7b0b5a9a8713bb5a843ad6a7dc5f1`; 复用 审计 = PASS); it performs no
Workspace migration or production change, and `production_apply_authority` stays
`none`. PR #47's separate revision and Auth blocker work remains downstream.

## AgentProcess lifecycle authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_WORKFLOW_EXIT_RECEIPT_V1` | accepted / current | contracts | prospective native child exit observation for retired Workflow Visits |
| `AGENT_PROCESS_LIFECYCLE_HARDENING_V4` | accepted / current | contracts | current AgentProcess lifecycle authority; exact fresh HR lineage while retaining old unknown history |
| `AGENT_PROCESS_LIFECYCLE_HARDENING_V3` | superseded | none | historical accepted AgentProcess lifecycle authority replaced by V4 |
| `AGENT_PROCESS_LIFECYCLE_HARDENING_V2` | superseded | none | historical replaced authority |
| `AGENT_PROCESS_LIFECYCLE_HARDENING_V1` | superseded | none | historical replaced authority |

`accepted / current` plus `implementation_authority: contracts` means bounded Contracts may authorize a later implementation only after its exact-base preflight and compliance gates pass. It does **not** mean implementation is complete, production is deployed, or an implementation PR has automatic merge authority.

## Restart-lost fence trusted recovery amendment

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `HR_RESTART_LOST_FENCE_TRUSTED_RECOVERY_SPEC_V1` | superseded by V2 in this branch; historically accepted 2026-09-25 at reviewed r4 head `5726f43f9c028a8967720ccaff49a054ee1423e6` | historical bounded nonproduction contracts; production apply none | predecessor of the complete V2 successor; its r4 acceptance remains historical provenance |
| `HR_RESTART_LOST_FENCE_TRUSTED_RECOVERY_SPEC_V2` | accepted by mayf3 2026-09-26 against reviewed head `94eb53c48856d850a77a0d64ada6566f9fcd13d4`; effective on the authority branch after merge | bounded nonproduction implementation contracts; production apply none | carries the complete r4 body with reviewed replay/preimage provenance and one nonce/one launch crash semantics for RQ-002..005; no live read, restart, fence clear, or production recovery authority |

Owner mayf3 accepted r4 Q1=YES/Q2=YES on 2026-09-25 against the exact reviewed
head and Spec SHA-256 `fb5a5f825900b4c77ff681283cb51b5f914f449adda6789949f39dffeb60ad78`.
The durable acceptance and independent-review hashes are in the Spec frontmatter.
This lifecycle publication changes only metadata; the frozen r4 body remains
byte-identical, including its historical candidate-stage statements. No
implementation, production recovery, privileged collector/launcher bootstrap,
restart, protected-store mutation, or fence clearing is authorized by this
index entry. Final-head review and merge remain separate gates.

## Coherent Feishu ingress to native receipt attribution amendment

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `COHERENT_DURABLE_INGRESS_RECEIPT_ATTRIBUTION_V1` | accepted lifecycle in this branch 2026-09-26; reviewed proposed head `40a739be19883e1697decdc56e13dd1e081610ab`; effective only after authority merge | contracts for bounded nonproduction implementation after merge; production apply none | narrow additive `AGENT_PROCESS_LIFECYCLE_HARDENING_V3` C-010/C-018/C-019 amendment for authenticated Feishu message/sender correlation in one V3 record, plus one fixed protected DS record read and root-owned hash-only evidence receipt; no public trust marker, identity substitution, replay, credential/grant effect, or change to four coherent deployment IDs |

Owner mayf3 accepted the reviewed V5 direction on 2026-09-26; the exact
attributable acceptance, proposed Spec head/file hash and independent semantic
review are pinned in the Spec frontmatter. This docs-only lifecycle transaction
leaves the proposed Spec body byte-identical. Candidate-stage wording in that
body remains historical; the frontmatter and this index record the accepted
lifecycle. Separate exact authority remains necessary for DS_UPDATE, live
protected read, deploy, real smoke and every production mutation.

## HR CTO Owner sender exact-read child amendment

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| [HR_CTO_OWNER_SENDER_EXACT_READ_AMENDMENT_V1](HR_CTO_OWNER_SENDER_EXACT_READ_AMENDMENT_V1.md) | accepted by delegated technical authority against reviewed proposed head `45c3b808` and Spec SHA-256 `6a03f077…671d`; final-head review and docs-first merge pending | bounded nonproduction contracts after merge; production apply none | one pre-START Owner-authored CTO identity seed and one fixed CTO exact-message hash-only DS action; accepted coherent efficiency-Agent readback and QF-C03/C04 proof sequence remain unchanged |

The Owner separately accepted a conditional one-off DS update and protected
read, as pinned by this child Spec. Independent review SHA-256 `53150a11…28d17f`
and delegated lifecycle acceptance SHA-256 `445fb49a…a21557` now accept the
exact child Spec for bounded implementation after merge. Neither lifecycle nor
operation acceptance establishes the still-missing native Feishu message ID or
permits a production DS update/read now.

## agt_cto-agent model-route authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V2` | superseded by `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V3` in PR #179 / remains effective on current main until merge | historical contracts only after successor merge | fleet-shared Codex authority whose trust-domain coordinates were frozen against the authsvc domain; protocol semantics carried forward verbatim into V3 |
| `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V3` | accepted lifecycle in PR #179 / effective on merge into main | contracts (production apply remains none; activation executes under ACTIVATION_V2 gates) | accepted whole-authority successor of V2: trust-domain realignment ONLY — canonical store `~/user/.agent-core/shared-credentials/openai-codex/.openai-codex-auth.json`, same-uid (502) permission model for the actual unified production backend (127.0.0.1:8787, 88-agent registry), LEGACY_CONVERGED_BOOTSTRAP not selected (ONE_CANONICAL_OWNER_REAUTH mode), all 17 protocol contracts carried forward |
| `AGENT_CORE_GPT6_LUNA_REASONING_ROUTE_V1` | accepted 2026-09-24 at reviewed head `9b7018e7`; dormant until separate deployment | contracts (production apply none) | NEW additive GPT-6 Luna route capability: exact `openai-codex/gpt-6-luna`, tuple-local `reasoningEffort`, exact dsh-codex/pi-ai artifact identities; V3 legacy `gpt-5.6-luna/dsh-codex@0.2.3` behavior remains unchanged |
| `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V1` | superseded by `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V2` in PR #150 / remains effective on current main until merge | historical contracts only after successor merge | historical fleet-shared Codex authority; reciprocal backlink points to the converged-bootstrap successor |
| `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_ACTIVATION_V2` | accepted lifecycle in PR #179 / effective on merge into main | activation/deployment authority (production apply separately gated: pre-apply audit + fresh gates + PRODUCTION_MUTATION_CONCURRENCY = 1) | accepted whole-authority successor of ACTIVATION_V1: activation moved to the user-domain unified backend (fresh preimage domain: checkout 549dace lineage, registry 88, config v2); bounded Luna enablement agt_stock_agent + agt_ceo-agent (+ CTO migration case); ONE_CANONICAL_OWNER_REAUTH; execution order aligned to the carried-forward runner |
| `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_ACTIVATION_V1` | superseded by `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_ACTIVATION_V2` in PR #179 / remains the authority for the authsvc domain's own future use | historical for the user domain; superseded as CURRENT production activation | authsvc/92-fleet activation authority; reciprocal backlink points to the domain-realigned successor |
| `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_ACTIVATION_V2` | superseded by `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V1` in PR #123 / remains effective on current main until merge | historical contracts only after successor merge | historical activation authority; reciprocal backlink points to the fleet-shared successor |
| `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_ACTIVATION_V1` | superseded by Activation V2 in PR #103 / remains effective on current main until merge | historical contracts only after successor merge | historical activation authority; backlink = `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_ACTIVATION_V2` |
| `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_IMPL_V2` | superseded by `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V1` in PR #123 / remains effective on current main until merge | historical contracts only after successor merge | historical implementation authority; reciprocal backlink points to the fleet-shared successor |
| `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_IMPL_V1` | superseded by IMPL V2 in PR #103 / remains effective on current main until merge | historical contracts only after successor merge | historical implementation authority; backlink = `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_IMPL_V2` |
| `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_V2` | superseded by `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V1` in PR #123 / remains effective on current main until merge | none | historical parent authority; reciprocal backlink points to the fleet-shared successor |
| `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_V1` | superseded by Parent V2 in PR #103 / remains effective on current main until merge | none | historical parent authority after successor merge; backlink = `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_V2` |
| `AGENT_CORE_CHATGPT_SUBSCRIPTION_PROVIDER_V1` | superseded | none | historical model-route authority replaced whole by `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_V1` |
| `AGENT_CORE_CHATGPT_SUBSCRIPTION_TARGET_PROXY_SEAM_V1` | superseded | none | historical v1 providerEnv seam authority replaced whole by `AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_V1` (safety contracts absorbed by CTR-010/CTR-014) |

PR #103 atomic acceptance lineage: Parent/IMPL/Activation V2 are accepted together at reviewed
head `85431b5aa61493d9e472ab9b731ef58e896e581b` (PASS, 0 blockers, normative body change NONE)；
each V2 names its V1 predecessor in `supersedes` and each V1 has the reciprocal `superseded_by`
backlink in the same acceptance commit. Until that commit merges main, the three V1 remain the
effective authorities on current main and the accepted V2 contracts remain off-main；no mixed
V1/V2 implementation or production apply is authorized.

PR #123 atomic acceptance lineage: `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V1` is accepted at reviewed
head `b9c0cd7140e2d265486103664d361724eec0d65f` (PASS, 0 blockers, normative body change NONE)；
it names Parent/IMPL/Activation V2 in `supersedes`, and all three V2 authorities have the reciprocal
`superseded_by` backlink in the same acceptance commit. Until that commit merges `main`, the three V2
authorities remain effective on current main；after merge, the fleet-shared authority is the sole current
whole authority and production apply remains separately gated.
PR #150 atomic acceptance lineage: `AGENT_CORE_FLEET_SHARED_CODEX_AUTH_V2` is accepted at reviewed
head `d6550a5b1998cb16866cb6e4261a925a98c502a2` (PASS, 0 blockers, normative body change NONE)；
it names V1 in `supersedes`, and V1 carries the reciprocal `superseded_by` backlink in the same
acceptance commit. Until that commit merges `main`, V1 remains effective on current main；after
merge, the V2 converged-bootstrap successor is the sole current whole authority and production
apply remains separately gated under `FLEET_PRODUCTION_APPLY = HOLD`.


The ordered-route-chain acceptance transaction (2026-08-25) is lifecycle-only
relative to reviewed head `ee13cb224660416c9044203610b93cb8f13873bb`
(链路 审计 = PASS，0 blockers；OWNER_DECISION MAX_CONFIGURED_ROUTES = 4；fresh
current main `b296558` merge-tree clean): the new Spec becomes the current
authority, both former main authorities are superseded with backlinks, and
`implementation_authority` / `production_apply_authority` stay `none` — the
transaction authorizes no implementation, configuration, or production change.

The child implementation-authorizing acceptance (2026-08-26, 链路 授权采纳执行) is
lifecycle-only relative to reviewed head `a3f787e673276942371bd0b5d8bb5b94d1302595`
(链路 授权审计 = PASS, 0 blockers; accepted_by = mayf3): `proposed -> accepted` with
provenance only, normative body byte-preserved; `implementation_authority:
contracts` / `production_apply_authority: none` unchanged. Per
SPEC_GOVERNANCE_V0 §2.1 the accepted content becomes active repository authority on
merge into main (PR #74 stays OPEN, unmerged); the implementation gate additionally
requires its presence in an implementation base that includes Scheduler V2.

PR #60 / `AGT_CTO_AGENT_GLM53_PRIMARY_LUNA_FALLBACK_V1` 从未进入 main，定性为
`ABANDONED_UNMERGED_CANDIDATE`，不是 active authority；PR #70 不 supersede 它。
PR #60 必须关闭且永不 merge。

`AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_ACTIVATION_V1`（accepted，2026-08-27；
accepted_by = mayf3；reviewed_head = `f4e1e04aa6725f9652cfabe86ef8c044a92e4e6e`；
review_verdict = PASS；blocker_count = 0；normative_body_change = NONE）把激活所需的
三个有顺序阶段（实现补齐 / 凭据准备 / 生产激活）冻结为单一统一 child authority。PR #78 /
`AGT_CTO_AGENT_ORDERED_ROUTE_CHAIN_CREDENTIAL_V1`（Draft/OPEN，从未 accepted、
从未进入 main，不是 active authority）的「仅凭据授权」拆分形态被 Owner 指令
2026-08-27 否决，其授权内容被本统一 Spec 吸收重冻，定性
`CONSOLIDATED_UNMERGED_CANDIDATE`：推荐关闭且永不 merge；该 activation
acceptance 轮对其执行零 lifecycle mutation。逐阶段 gate 冻结为：Phase A =
GATE-1 AND GATE-2；Phase B = GATE-1 AND GATE-2 AND GATE-3；Phase C = GATE-1
AND GATE-2 AND GATE-3 AND GATE-4。`PR77_IN_MAIN = YES`；GATE-2 已由 PR #77
merge commit `b620907fc6f58292b6ee096c977f0071921d747e` 满足。GATE-5 = Phase C 强制
canary A–D 全 PASS，是 production activation 最终完成判据，不是启动任一 Phase
的前置条件；GATE-5 未完成前不得宣称 `ACTIVATION_COMPLETE`。Home mode 唯一为
0755 / uid502，0700 deferred；raw credential 只允许进入两个 0600 / uid502 专用
store（`.credentials.yaml` 的 `ZAI_API_KEY` 与 Owner OAuth 新生成的
`.openai-codex-auth.json`），禁止进入 override、launchd、settings、日志/输出、
PR、证据或其他配置。严格阶段顺序 A→B→C 不变。

Activation Amendment 1（2026-08-28，GLM Strict Staging；**accepted** —
acceptance finalize 2026-08-28，模型 执行：accepted_by = mayf3 ·
reviewed_head = 4e71fd2db78db9f8b80b8636d6c8255d7764d39a · 模型 审计 =
PASS · blocker 0 · NORMATIVE_BODY_CHANGE = NONE；PR #94 Draft 保持
OPEN / 未 merge，active-authority 语义按 SPEC_GOVERNANCE_V0 §2.1 on
merge into main）对本 Spec 追加 in-place Amendment 节：把激活
重排为两个 Stage——STAGE_1 = GLM_STRICT（GLM 以 strict 单路由正式上线：
builtin / zai / glm-5.3 / primary = glm53 / `fallbacks = []`，Stage-1
routeCatalog 仅含 glm53 entry）与 STAGE_2 = LUNA_COLD_FALLBACK_DEFERRED
（Luna 冷备候选推迟，不阻塞 Stage 1；Owner 再次明确授权前禁止重新安装 /
重新 OAuth / 刷新凭据 / 生产 Luna model call / 进入 fallbacks[]）。GATE-4
重定义为 Stage-1 的 GLM（zai-api-key-home）readiness 单边；CTR-ACT-C103
的两 entry 配置形态与 CANARY-B/C 的 luna 判据保留为 Stage-2 目标形态。
Phase A（已执行 @ `a708fc3`，GATE-3 = PASS 任务给定；已随 PR #95 merge
commit `1f40896` 进入 main）与 §9.1 安全语义、
父 Spec / IMPL 全部 ruling（MAX_CONFIGURED_ROUTES = 4、STOP_CHAIN、
proven-no-admission 白名单、ONE_LOGICAL_TURN、Scheduler
INHERIT_AGENT_CHAIN_ONLY、ROUTE_ORDER_HARDCODED_IN_CODE = FORBIDDEN、
raw credential 边界、dsh-codex fake carrier 禁止）逐字保持。基础正文
（§1–§14）与 Amendment 节 normative 内容（A1.0–A1.7）逐字保留；
不新建第二套 Route Chain Spec（Owner 指令 2026-08-28）。

Amendment 1（2026-08-26，Builtin Route Kind；accepted — acceptance finalize
2026-08-27，链路 内建路由采纳执行，accepted_by = mayf3 · reviewed_head =
8b76909c33dfc39693c6f8e760eb1a29c80d0727 · 链路 内建路由审计 = PASS ·
blocker 0 · NORMATIVE_BODY_CHANGE = NONE；PR #77 已由 merge commit
`b620907fc6f58292b6ee096c977f0071921d747e` 进入 main）对两份 route-chain
authority 各追加一个 in-place Amendment 节：引入
`routeKind = builtin | subscription`（builtin route 的 plugin/pluginVersion =
ABSENT/FORBIDDEN；subscription route 必填 + exact pin），把
`CANONICAL_ROUTE_IDENTITY` 扩为七字段（routeKind + plugin-or-ABSENT/
pluginVersion-or-ABSENT），以新证据（zai/glm-5.3 受控探针 PASS、ZAI 为
Harness 内建 provider、无真实 dsh-zai 插件、dsh-codex fake carrier 禁止）
关闭父 Spec Q-2 并冻结初始链 tuple（glm53 builtin + luna subscription）。
两份 Spec 基础正文逐字保留；Amendment 已随 PR #77 进入 main。
MAX_CONFIGURED_ROUTES = 4、primary + fallbacks[]、STOP_CHAIN、
ONE_LOGICAL_TURN、Scheduler INHERIT_AGENT_CHAIN_ONLY、
ROUTE_ORDER_HARDCODED_IN_CODE = FORBIDDEN 等全部 ruling 不重开。

## Forum moderation capabilities authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_FORUM_MODERATION_CAPABILITIES_V2` | accepted / current | contracts | whole successor: 5 normal + 8 moderator Forum Broker tools, closed-list moderator visibility, case-insensitive auth-scheme sanitizer, twelve-file implementation closure |
| `AGENT_CORE_FORUM_MODERATION_CAPABILITIES_V1` | superseded | none | historical authority replaced whole by V2 (2026-08-29 atomic acceptance; backlink in V1 frontmatter) |

V2 was accepted against independently reviewed head `8d2f591a5d2e9df78f39b5d40afb6219d7377258`
(版管 审计 = PASS, BLOCKERS = NONE) after a mechanical base reconciliation merge
with zero semantic delta (V2 §19). `production_apply_authority` stays `none`:
code merge, bundle deployment, moderator-list configuration, runtime reload,
Forum deployment, and Grant apply each remain separately authorized actions.

## workflow-transition production recovery authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_WORKFLOW_TRANSITION_DIRECT_ROLLBACK_AMENDMENT_V1` | accepted (Draft PR) | none | narrow docs-only child amendment: removes `DEC-XOBS-001`/`CTR-XOBS-015` pre-seal root staging observation precondition for rollback-to-frozen-preimage only (basis: `SCHEME_AUDIT_R1` sha256 `4ff6defe…ebd74` + NEW_EVIDENCE); both parents (`…DEPLOYMENT_RECOVERY_V1`, `…ROOT_XATTR_OBSERVATION_V1`) stay accepted and byte-unchanged; no whole-Spec supersession, no scope expansion, no new observation authority |

## workflow-execute unified deployment authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_WORKFLOW_EXECUTE_UNIFIED_DEPLOYMENT_V1` | accepted / current | contracts | unified `workflow_execute` 写工具的两文件生产部署授权：workflow.js + registry.js（DEC-010 cutover），两文件等面回滚、blob pins + preimage 分支 STOPPED 语义、post-deploy 证明面、dedicated disposable-fixture E2E、CTR-HD-006/009 机制按引用继承；执行成功即构成 transition hotfix 的 CTR-HD-011 retirement record |
| `AGENT_CORE_WORKFLOW_EXECUTE_RECEIPT_RECOVERY_V1` | superseded | contracts | narrow child Authority：只允许一次 post-hoc root-owned supplement receipt publication；原零字节 receipt byte-preserved，原 tx/snapshot 缺失值保持 unknown；禁止 P1/P2、restart、rollback、E2E、Grant/credential 或其他 production mutation |
| `AGENT_CORE_WORKFLOW_EXECUTE_RECEIPT_RECOVERY_V2` | accepted | contracts | V1 的 narrow whole-Spec successor：唯一 delta = publication 后才能观察的值（identity_after / publication outcome / production-ready conclusion）从 immutable supplement 本体移到独立 post-publication audit evidence（修复 FUTURE_FACT_CYCLE fail-closed）；§3/§4/§8 边界逐字继承，§6/§7/§9 仅含各自括注声明的 delta 编辑 |
| `AGENT_CORE_WORKFLOW_EXECUTE_PRODUCTION_READY_RESOLUTION_V1` | accepted | contracts | V2 §9 composite 规则的 focused amendment：原事务历史值（original_transaction.*、owner_root_exit_zero_*，UNKNOWN_NOT_DURABLY_RECORDED by design）不阻断 composite 结论；仍阻断类 = catalog/E2E/recovery 自身 transcript exit-zero/recovery 时全部只读回查/publication audit；acceptance 后授权 docs-only resolution record（WORKFLOW_EXECUTE_PRODUCTION_READY 判定落盘） |

## agent-session messaging production deployment authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_AGENT_SESSION_MESSAGING_DEPLOYMENT_V1` | accepted | contracts | canonical `agent_session_send` exact 17-file serialized production authority; Auth audience/config authority+deployment → Agent Core artifact/apply → minimal Grant → fresh header proof → one A2A canary; aliases forbidden |
| `AGENT_CORE_AGENT_SESSION_MESSAGING_V2_DEPLOYMENT_V1` | accepted (reviewed head 4472724…, Owner mayf3 2026-09-14) | contracts | accepted Session Messaging V2 的独立窄 production authority：可信 recovered V1 preimage 上仅移植 reviewed V2 14-path semantic delta，拒绝 full-main/full-blob 夹带；immutable release/rollback、Auth inspection scope + HR exact Grant prerequisites、fresh readiness/health、one-send + exact-turn read-only canary；不改 Session/message/history，不含 ledger/retry/Scheduler/Workflow 扩张 |

## HR dispatch delivery resolution authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_EXACT_PRINCIPAL_AGENT_RESOLUTION_V1` | superseded (2026-09-05 by `AGENT_CORE_EXACT_PRINCIPAL_AGENT_RESOLUTION_V2` whole-Spec subject successor；reviewed head f3b11d7…) | contracts（生产 apply 另受 shared mutation slot + controlled runbook 约束，`production_apply_authority: conditional_controlled_operation`） | HR_DISPATCH_DELIVERY_READINESS_V1 Lane B：只读 capability `agent_resolve_principal`（exact AGENT Principal UUID → canonical enabled agentId；trusted-caller-only、fixed Auth origin/path、audience `agent-principal-resolution` × `auth.agent.resolve`、closed 两字段响应、全族 fail-closed 404/409/422/500/504→lowercase 映射）+ A2A Router ingress exact-ID admission guard（闭合 resolveAgentRef display-name fallback TOCTOU 错投族；不动 ASM 三字段 schema/授权/receipt/no-replay）；上游 = auth `AUTH_SERVICE_EXACT_AGENT_PRINCIPAL_RESOLUTION_V1` accepted @ b5eef6cd…（depends_on pin）；禁止 second identity source / display-name guessing / dispatcher / agent_wake；Lane C 组合 canary 另受 shared slot 释放条件约束 |
| `AGENT_CORE_EXACT_PRINCIPAL_AGENT_RESOLUTION_V2` | accepted (reviewed head eedf469…, Owner batched exact-head acceptance 2026-09-05) | contracts（生产 apply 另受 shared mutation slot + controlled runbook 约束，`production_apply_authority: conditional_controlled_operation`） | V1 的 whole-Spec subject successor：唯一语义修正=canary/proof 主体 bc970ced…(legacy hr-agent) → dc702687…(agt_hr-agent) + legacy MUST NOT 条款（既有 stored-id 文法对 legacy 拼写本就 fail-closed）；subject-generic resolution 与 exact-ID admission 契约字节保留；上游 pin = auth `AUTH_SERVICE_EXACT_AGENT_PRINCIPAL_RESOLUTION_V2` @ 87beb77（auth main dde3967 可达，body 与 accepted auth V2 字节一致） |
| `AGENT_CORE_AGENT_PRINCIPAL_REVERSE_RESOLUTION_V1` | accepted (reviewed head `da38d7d`; round-1 ACCEPT/0 blockers + round-2 value-domain hardening re-confirmed ACCEPT; Owner exact-head acceptance 2026-09-21 via GOAL `AGENT_PRINCIPAL_REVERSE_LOOKUP_DELIVERY_V1` `APPROVE_NARROW_REVERSE_READ_PATH`) | contracts（CTR-APR-001..005 八文件闭包；生产 fleet runtime 部署另受 controlled operation 约束） | 反向只读 LOCAL capability `agent_resolve_principal_by_agent`：exact agentId（`^agt_[a-z0-9-]+$` 5..128）→ 经 Auth identity-directory 反向路由（`GET /api/v1/directory/agents/:agent_id/principal`，audience `identity-directory` × `auth.directory.read`）解析 exact stored Agent Principal UUID；trusted seam 镜像正向 CTR-EPAR 设计（gateway-frozen caller、acquireCallerToken、fixed origin、单次有界读、agentId 字节等价复核、本地 Definition deliverability 组合、disabled→`principal_disabled`）；closed 成功 `{agentId, principalId}` + 14-code 错误族；零 canonical lifecycle 声明、零新 registry/scope/audience；上游 pin = auth `AUTH_SERVICE_IDENTITY_DIRECTORY_REVERSE_RESOLUTION_V1` @ cf9b474（accepted，auth main 862eab3）+ `AUTH_SERVICE_INTERNAL_IDENTITY_DIRECTORY_V1` @ f2b7d4c |

## Scheduler control-plane reliability alert authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `SCHEDULER_WATCHDOG_ROUTING_AND_STUCK_OCCURRENCE_RECOVERY_V1` | accepted (Owner exact acceptance 2026-09-14 at `a8c7630…`; semantic + safety reviews PASS; blockers none) | contracts; production/current-six = conditional controlled operation after implementation, serialization, provenance and canary gates | current whole-Spec authority for same-Job `QUARANTINED_UNKNOWN`, four-result evidence reconciliation, root-cause incident dedupe with no unchanged reminder, disjoint business/failure/control-plane routing, and canonical generation-bound enabled-Job health/readback |
| `SCHEDULER_FAILURE_DISPOSITION_ALERT_LIFECYCLE_V1` | superseded 2026-09-14 by `SCHEDULER_WATCHDOG_ROUTING_AND_STUCK_OCCURRENCE_RECOVERY_V1` (whole-Spec successor with reciprocal backlink) | none | historical predecessor; durable fact/detector/closure/audit invariants are restated by the successor, while bounded unchanged reminders are replaced by no unchanged repeat alert |

## Scheduler production state reconciliation authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_SCHEDULER_PRODUCTION_RECONCILIATION_V1` | accepted (PR #164, reviewed head dfa0f599…) | none（current-state adoption + continued-operation declaration only；implementation_authority=none；任何未来 maintenance mutation 需 NEW fresh authority） | 采纳并记录已在生产的 scheduler 10-file runtime face（generation 18f96e2）的 current state 与 canary/traceability 结果；§1 诚实记录 E1–E5 全部 EARLY_PRODUCTION_EXECUTION；THIS_AUTHORITY_DOES_NOT_RETROACTIVELY_AUTHORIZE_PAST_EXECUTION；不 ratify Lane B/agent_session_send |
| `AGENT_CORE_SCHEDULER_RUNTIME_DEPLOYMENT_V1`（PR #159，未合并、从未生效） | HISTORICAL_ENGINEERING_INPUT / STALE_PROPOSED_CANDIDATE（非 authority predecessor，无 supersession 关系） | n/a | 历史工程输入：§3 十文件闭包与分析被 reconciliation spec 引用为事实记录；其冻结时序前置与实际执行路径已漂移 |

## Mobile session history authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `MOBILE_SESSION_HISTORY_V1` | accepted (2026-09-07, Owner exact-head acceptance ACCEPT_PR145_AUTHORITIES_AND_RESUME_IMPLEMENTATION in PR #145 @ ccbb5dc…; reviewed head 18638aa…, NORMATIVE_BODY_DELTA = NONE) | contracts | Mobile 当前 Binding `activeAgent` 的 current canonical `main` trajectory 只读历史：logical-main 身份、deterministic current-main resolver、deterministic composite public message ID（HEADER_SUBSET + PREFIX_ANCHOR generation：append-stable、reset-provable）、stale-cursor 分页、冻结资源上限、confinement/隐私边界；与 sibling `PRODUCT_API_AUTHENTICATION_V1`（candidate `0d8f050` + PR #145 B1/B3 修复）按 trusted authContext / 唯一 Binding reader 边界拆分 |
| `PRODUCT_API_VOICE_TRANSCRIPTION_V1` | accepted (2026-09-08, Owner exact-head acceptance ACCEPT_BOTH_CHILD_AUTHORITIES @ reviewed head 67553c2…, NORMATIVE_BODY_DELTA = NONE) | contracts | Mobile Presence voice session 的同一 Product API 私有转写路由：POST /v1/voice/transcription（audio/wav 有界 utterance → {"text"}）、512KB/15s 上限、确定性 400/413/415/503/504、自托管 ASR 执行（ENGINE_PIN=Paraformer-zh via sherpa-onnx 已冻结；SERVICE_DEADLINE=1500ms）、raw-audio 零持久化 + 日志白名单；history-listener 复用禁止；/v1/message 语义不动；sibling = agent-core-mobile MOBILE_AGENT_PRESENCE_RUNTIME_V1（PR #17，client seam） |
| `PRODUCT_API_AUTHENTICATION_V1` | accepted (2026-09-07, Owner exact-head acceptance ACCEPT_PR145_AUTHORITIES_AND_RESUME_IMPLEMENTATION in PR #145 @ ccbb5dc…; reviewed head 208f9a9…, NORMATIVE_BODY_DELTA = NONE) | contracts | Tailnet-local Mobile history 身份边界 Child（parent `AGENT_CORE_HARDENING_PROGRAM_V1`）：专用 history-only Tailnet listener（现有 Product API server 保持 loopback-only）、listener 上全请求 admission（selector≠main 由 History 400）、`tailcfg.StableNodeID` WhoIs 身份、配置 (StableID, surfaceId) pair、trustedAuthContext 唯一输出、`AUTH_LAYER_READS_BINDING = NO`、fail-closed 403/503 语义、restart-only config generation；public/non-Tailnet history 仍禁止 |

## Canonical agent fleet send policy authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_CANONICAL_AGENT_FLEET_SEND_POLICY_V1` | accepted 2026-09-16 (r4 AMENDMENT_1 joint acceptance; r3 acceptance 2026-09-15 @ `6bce155`; r4 reviewed head `5dd41e2…`, spec sha256 `b28ec501…`, Owner mayf3) | contracts; production apply controlled operation | `agent.session.send` = production canonical Agent fleet 的机械派生基线能力（G1∧G2∧G3 membership join）；lawful row family = `['agent.session.send'] ∪ P, P ⊆ {agent.session.inspect_own_dispatch}`（ENUMERATED 闭集，成员各自持有 Auth accepted authority，fleet 永不授予）；NORMALIZE=make-lawful；clause-scope supersedes AGENT_SESSION_SEND_STANDALONE_DEPLOYMENT_AUTHORITY_V1 §6 grant 政策 |

## Workflow delegation projection and polarity

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| [AGENT_CORE_WORKFLOW_DELEGATION_PROJECTION_POLARITY_V1](AGENT_CORE_WORKFLOW_DELEGATION_PROJECTION_POLARITY_V1.md) | accepted 2026-12-12 by Root under delegated M5 authority, reviewed `ca84dec3`, effective after #722 merges | contracts after inclusion in Core implementation base and compatible M5-03B interface evidence; production apply none | D-008 下的委派动作准入、受限只读投影、Svc epoch 和 404 互证、M5-A 极性与零协助单副作用验收 |

## Workflow Execution Control V1

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V1` | accepted in this candidate; effective after merge | contracts; production apply none | execution trace read model, bounded continuation and escalation, push kick, Forum projection |
| `AGENT_CORE_WORKFLOW_GOVERNANCE_CHILD_RETURN_V1` | accepted in candidate; reviewed semantic head `599107b`; effective after both companion Specs merge | contracts; production apply none | one immutable same-Domain governance child per open Assistance case, distinct child-terminal Owner review wake, explicit evidence-bound resolve, and existing exact same-visit resume |
| `AGENT_CORE_WORKFLOW_PREREQUISITE_ORCHESTRATION_V1` | superseded by V2; historical acceptance retained | no longer current; historical authority metadata retained | preserved V1 contracts and acceptance provenance | none |
| `AGENT_CORE_WORKFLOW_PREREQUISITE_ORCHESTRATION_V2` | superseded by V3; historically accepted by Codex root under mayf3 delegation at reviewed semantic head `8de41570`; paired Svc head `1ac73756`; repair review SHA `6b987dce…d49b37ce` | historical contracts; no longer current | changes only paired Svc contract/lifecycle/evidence mapping; Core behavior, WEC/WAE and READY-row remain unchanged |
| [`AGENT_CORE_WORKFLOW_PREREQUISITE_ORCHESTRATION_V3`](AGENT_CORE_WORKFLOW_PREREQUISITE_ORCHESTRATION_V3.md) | accepted by Codex root under explicit mayf3 delegation at reviewed semantic head `b9d9d808e02d7b34ad44dd70597f505b9b947ef7`; paired Svc semantic head `ea8ec3f4fdb8d9e7b4b24c1136074dfb26f3e5e7`; independent review SHA `02e1da3a…bb1183`; lifecycle-only final-head recheck required before merge | contracts after both paired authority branches merge; production apply none | transparent passthrough of optional Svc `admissionObservation` in existing workflow create response; no request, Scheduler, `list_ready`, WEC/WAE, GCR, or READY-row change |
| [`AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V1`](AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V1.md) | superseded by accepted V2; historical acceptance retained | historical contracts; no longer current | preserved V1 contracts and acceptance provenance | `AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V2` |
| [`AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V2`](AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V2.md) | accepted under ROOT_OWNER_ACCEPTANCE.json after independent semantic review | contracts after paired lifecycle commit pair is in implementation base; production apply none | Core broker/execution companion for Svc-owned intake and review singletons, late real Context binding, and bounded case-read STOP projection | `AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V1` |
| [`AGENT_CORE_WORKFLOW_AGENT_EXECUTION_V3`](AGENT_CORE_WORKFLOW_AGENT_EXECUTION_V3.md) | superseded by PPR V1 → PPR V2; historical acceptance retained | historical contracts; no longer current; production apply none | reuses existing WAE ledger/quiescence for intake/review; no second queue or attempt reset | `AGENT_CORE_WORKFLOW_AGENT_EXECUTION_V2` |
| [`AGENT_CORE_WORKFLOW_ASSIGNEE_TRANSITION_CAPABILITY_V2`](AGENT_CORE_WORKFLOW_ASSIGNEE_TRANSITION_CAPABILITY_V2.md) | superseded by accepted V3; historical acceptance retained | historical contracts; no longer current | preserved V2 contracts and acceptance provenance | `AGENT_CORE_WORKFLOW_ASSIGNEE_TRANSITION_CAPABILITY_V3` |
| [`AGENT_CORE_WORKFLOW_ASSIGNEE_TRANSITION_CAPABILITY_V3`](AGENT_CORE_WORKFLOW_ASSIGNEE_TRANSITION_CAPABILITY_V3.md) | accepted under ROOT_OWNER_ACCEPTANCE.json after independent semantic review | contracts after paired lifecycle commit pair is in implementation base; production apply none | managed trusted routing through existing model-visible write operations, including late real Context binding; no parallel write tool | `AGENT_CORE_WORKFLOW_ASSIGNEE_TRANSITION_CAPABILITY_V2` |
| [`AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V3`](AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V3.md) | superseded by WEC V4; historical acceptance retained | contracts; production apply none | existing WEC policy and bounded mechanisms for separate intake/review execution | `AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V2` |
| [`AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V4`](AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V4.md) | superseded by accepted WEC V5 (2026-11-08, PR #664); historical acceptance retained | historical contracts; no longer current; production apply none | complete WEC successor; two bounded unlocked remote collection reads with fresh locked validation | `AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V3` |
| [`AGENT_CORE_WORKFLOW_GOVERNANCE_CHILD_RETURN_V2`](AGENT_CORE_WORKFLOW_GOVERNANCE_CHILD_RETURN_V2.md) | accepted as paired whole successor | contracts; production apply none | opted-in intake/review singletons; ACC-GCR-003 acceptance row is the single explicitly declared inherited semantic difference | `AGENT_CORE_WORKFLOW_GOVERNANCE_CHILD_RETURN_V1` |
| [`AGENT_CORE_WORKFLOW_PREREQUISITE_ORCHESTRATION_V4`](AGENT_CORE_WORKFLOW_PREREQUISITE_ORCHESTRATION_V4.md) | accepted as paired whole successor | contracts; production apply none | preserves optional `admissionObservation` passthrough and READY-only projection; no Core wait ledger or new `list_ready` coordinates | `AGENT_CORE_WORKFLOW_PREREQUISITE_ORCHESTRATION_V3` |
| `AGENT_CORE_DEVELOPMENT_EXECUTION_SURFACE_V1` | accepted 2026-09-24 at reviewed head `e3393e7c`; pending latest-main integration | contracts (production apply none) | shared backend-abstracted development_execute: system-owned execution ledger, repo/worktree authority, codex exec adapter (workspace-write, CODEX_HOME operator credential), failure matrix A-G |

## Fixed HR causal qualification completion seam

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `HR_FIXED_CAUSAL_QUALIFICATION_EVENT_SEAM_V1` | accepted historical; superseded by V2 in this atomic lifecycle, original text/review/acceptance retained | historical only | MI-C03 and V2 V10/RQ-007 original separate proof-executor private OWN-event completion |
| `HR_FIXED_CAUSAL_QUALIFICATION_EVENT_SEAM_V2` | accepted 2026-09-28 by original Deployment Agent under standing nonproduction technical delegation; reviewed head `435fdd01…`, Spec `4db7eb8d…`, review `0a636410…`, acceptance `a1520e2f…`; effective after canonical integration | contracts; production apply none | preserves CTO proof; adds one fixed root-owned tool-free native canary qualification source, passive non-CTO alternate; same closed receipts and UNKNOWN/no seal |

## Fixed original HR proof-executor qualification phase

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `HR_FIXED_ORIGINAL_EXECUTOR_QUALIFICATION_PHASE_V1` | accepted historical; superseded by V2 in this atomic lifecycle, original text/review/acceptance retained | historical only | original sealed root/FD-owned qualification-only startup and CTO Owner-turn requirement |
| `HR_FIXED_ORIGINAL_EXECUTOR_QUALIFICATION_PHASE_V2` | accepted 2026-09-28 by original Deployment Agent under standing nonproduction technical delegation; reviewed head `435fdd01…`, Spec `1261e5de…`, review `0a636410…`, acceptance `a1520e2f…`; effective after canonical integration | contracts; production apply none | unchanged CTO/OCB branch plus separately eligible fixed admin canary/passive turns; one original root executor, closed receipt/phase semantics |

## Fixed s256 admin emergency recovery

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| `HR_S256_ADMIN_EMERGENCY_RECOVERY_V1` | accepted 2026-09-28 by original Deployment Agent under standing nonproduction technical delegation; reviewed head `435fdd01…`, Spec `0e80887d…`, review `0a636410…`, acceptance `a1520e2f…`; effective after canonical integration | contracts; production apply none | distinct peer-authenticated fixed action/ID, genuine CTO-free qualification prerequisite, one whole-host s256 cut, old effect UNKNOWN/no replay and conflict-specific restrictions |

## Bounded governance adoption

The [§15 distribution update](AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V3.md#15-accepted-explicit-update-for-one-historical-predecessor)
is accepted for activation on main. It concerns the identity of one historical predecessor only.

| Spec | Lifecycle | Scope | Activation |
|---|---|---|---|
| [AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V3](AGENT_DEVELOPMENT_GOVERNANCE_ADOPTION_V3.md) | accepted by mayf3 2026-10-15; V2 superseded | exact upstream PR #21 fixes plus local bounded-development routing; no product implementation or production effect | docs-only activation separately approved from #497 CI; effective after final-head review and main merge |


## Standing Operational Delegation V1 — 总委托框架

| Spec | Lifecycle | Authority role | Discovery / control binding |
|---|---|---|---|
| [AGENT_CORE_STANDING_OPERATIONAL_DELEGATION_V1](AGENT_CORE_STANDING_OPERATIONAL_DELEGATION_V1.md) | Owner mayf3 authorized acceptance recorded 2026-11-07; reviewed proposed `3f5fb808`; activation requires independent final-HEAD review and main merge | existing lawful responsibility chains / A-B-C Spec acceptance / conditional Captain and SRA operation framework; implementation none; no operation issued here | [Owner provenance](../reports/standing-delegation-formal-20261107/source-provenance.json), [§8 controls](../reports/standing-delegation-formal-20261107/control-bindings.md), [acceptance transaction](../reports/standing-delegation-formal-20261107/acceptance-transaction.md) |

本件是总委托框架，下面 SRA V1 是标准发布子机制；两者互补，`supersedes: []`，不替代任何
既有权威。main 文档激活、Auth 唯一主体、Captain 任命、控制生效和单窗 Mandate 分开核验；
本地台账/索引/JSON不单独产生签发权。具体控制缺口保留在清单，不声明本轮已适配。

## Standing Release Authorization V1

| Spec | Lifecycle | Implementation / production authority | Acceptance binding |
|---|---|---|---|
| [AGENT_CORE_ADMISSION_RUNTIME_RELIABILITY_V1](AGENT_CORE_ADMISSION_RUNTIME_RELIABILITY_V1.md) | Owner mayf3 authorized acceptance transaction recorded 2026-11-10 under standing delegation §3C (fault-isolation reliability); reviewed head `7f4cf5b5` (PR #609), non-author independent review PASS `FROZEN_BLOCKER_UNION=[]`; #554 B-face governing spec (A-face already closed via #555) | contracts; admission runtime reliability implementation per spec semantics | upstream: #554 (issue), #555 (A-face fix, merged) |
| [AGENT_CORE_WORKFLOW_HUMAN_GATE_PROTOCOL_V1](AGENT_CORE_WORKFLOW_HUMAN_GATE_PROTOCOL_V1.md) | Owner mayf3 authorized acceptance transaction recorded 2026-11-09 under standing delegation §3B (policy semantics Owner-decided via owner-20261108-three-unified items[3] and backlog-convergence items[3]); reviewed head `9c08ddcc` (PR #627), non-author review FAIL→author-chain fix→delta recheck B1/B2 PASS `FROZEN_BLOCKER_UNION=[]`; original 2026-11-06 task directive carried NOT_LOCATED | contracts; HUMAN_GATE request structuring only — a gate request grants no execution power | upstream (non-authoritative): agent-control#1352 comment 6622750077 |
| [AGENT_CORE_FLEET_WINDOW_AUTHORITY_VALIDATION_V1](AGENT_CORE_FLEET_WINDOW_AUTHORITY_VALIDATION_V1.md) | Owner mayf3 authorized acceptance transaction recorded 2026-11-09 under standing delegation §3C; reviewed head `f3e8340a` (PR #685), non-author independent review PASS_WITH_TBD (`FROZEN_BLOCKER_UNION=[]`, receipt `docs/reports/fleet-window-authority-v1-20261109/independent-review.md`); factual UNKNOWNs (caller/reader/rollback/wiring/installed-loaded-profile) carried as open facts, all acceptance methods NOT_EXECUTED until evidenced | contracts; implementation of the six-refusal validation wiring on the B fleet-window entry; production apply none; D-side adaptation out of scope (source repo unlocated per PR #684 Δ0) | upstream (non-authoritative): PR #683 census §3 Δ1/Δ2, PR #684 Δ0, appointment registration CAPTAIN-APPT-REG-20261109-01 |
| [AGENT_CORE_STANDING_RELEASE_AUTHORIZATION_V1](AGENT_CORE_STANDING_RELEASE_AUTHORIZATION_V1.md) | Owner mayf3 authorized acceptance transaction recorded 2026-11-07; **ACTIVE_ON_MAIN=YES** (2026-11-09; non-author independent final-HEAD review PASS at main `9529e9a5f042a52f0e2355a3b1dc027339be374f`, spec blob `750504f2d9c27202543a70c6e68d3aba1001928e` unchanged since merge `55f442c7`; contract semantic delta NONE; reviewer session `01a1be9e-29d8-7143-b23a-e62c2600674f`) | implementation none; conditional controlled operation only after original §§1/6 appointment/effectiveness/control qualification and complete §§3/4 per-window Mandate; no window issued here | `rulings[id=owner-20261107-sra-formalization]`; PR #648 semantic source `61b97d326e337057cd1f71c0a6ff0dc37ab72ec2`; reviewed proposed head `8fdd5e9dc4f9cf525188d6ac19f986e0191e9604`; [transaction receipt](../reports/sra-v1-formalization-20261107/acceptance-transaction.md) |

The root draft is retained as historical source and links to this unique formal
Spec. This transaction does not appoint a Captain, qualify controls, issue W7,
activate a deployment controller/profile, or perform production operations.

## R4 recovery succession transaction

| Authority | Branch lifecycle | Implementation | Activation / preserved boundary |
|---|---|---|---|
| [PPR V1](AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V1.md) | superseded → PPR V2 (accepted 2026-11-08, PR #664) | historical contracts; no longer current; production none | direct successor PPR V2; ordinary generation=1 closed-proof obligations and historical acceptance retained |
| [WAE V3](AGENT_CORE_WORKFLOW_AGENT_EXECUTION_V3.md) | superseded → PPR V1 → PPR V2 | historical | full body and acceptance retained |
| [Recovery Liveness V1](AGENT_CORE_WORKFLOW_RECOVERY_LIVENESS_V1.md) | superseded → PPR V1 → PPR V2 | historical | full body and historical scoped effects carried |
| [RBAH V1](AGENT_CORE_READBACK_AGING_HANDOFF_V1.md) | accepted limited semantic; dependency pointers migrated | none; production none | WEC/Svc companion gates remain; no new reason implementation |
| [RTH V1](AGENT_CORE_REFUSAL_TERMINAL_HANDOFF_V1.md) | accepted limited proposal semantics; NEW, supersedes [] | none; production none | main merged PR #658 (`b6ddc2a6`); owning Core whole successors accepted in PR #664; paired Svc formal acceptance in implementation base still required before new protocol implementation |
| [AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5](AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5.md) | accepted 2026-11-08; whole successor to WEC V4; bounded unlocked-read timing | implementation contracts; production none | `rulings[id=owner-20261108-three-unified].items[1]`; PR #664 merged `e8d6d333`; semantic source `e6e32698`; reviewed head `e6e32698` |
| [AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2](AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2.md) | accepted 2026-11-08; whole successor to PPR V1; inherits WAE V3 + Recovery Liveness V1; bounded planned admission + refusal terminal | implementation contracts; production none | `rulings[id=owner-20261108-three-unified].items[1]`; PR #664 merged `e8d6d333`; semantic source `e6e32698`; reviewed head `e6e32698` |

Branch statuses do not establish active main authority before those ordered merges.

## Routing configuration generation policy authority

| Spec | Current lifecycle | Implementation authority | Authority role |
|---|---|---|---|
| [AGENT_CORE_ROUTING_CONFIG_GENERATION_POLICY_V1](AGENT_CORE_ROUTING_CONFIG_GENERATION_POLICY_V1.md) | accepted 2026-11-08 under Owner mayf3 delegated ruling; NEW, supersedes []; effective after main merge | implementation contracts after exact accepted revision enters implementation base; production none | `$.rulings[id=owner-20261108-phase-receipt-deltas].items[4]`; reviewed head `cad041d8`; exact-content generation publication and bounded trusted-generation continuation; implementation requires separate RE_PREFLIGHT |

## Exact execution escalation receipt

[AGENT_CORE_WORKFLOW_EXECUTION_ESCALATION_RECEIPT_V1](AGENT_CORE_WORKFLOW_EXECUTION_ESCALATION_RECEIPT_V1.md) is accepted under delegated authority at reviewed proposal 92e33c0cfb0ff4c28c8dd23d6ccefe5794f7c8be for the bounded native read after interruption. Implementation requires both accepted main revisions. No supersession or production authority.
