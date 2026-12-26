# 工作流求助如何到达本人，以及拒收后由谁接办

这是基于主线的入口盘点、实施计划和验收边界。它不新增产品权威、授权或部署步骤。

## 开始时的判定

```text
SPEC_GOVERNANCE_MODE = PREFLIGHT
TARGET_REPOSITORY = mayf3/dsh-agent-core
REVIEW_TARGET_HEAD = f6fe0e2e9c05d452fe5beeaa220c51d3ddc156f9
BASE_HEAD = f6fe0e2e9c05d452fe5beeaa220c51d3ddc156f9
CURRENT_BASE_HEAD = f6fe0e2e9c05d452fe5beeaa220c51d3ddc156f9
ROUTE_STAGE = IMPLEMENTATION
AUTHORITY_ACCEPTED_IN_BASE = YES
GOAL_OR_TARGET = 仅将有据且绑定当前原案的问题送交 Svc 复核，退回后原案仍可由有权 Owner 办理
CURRENT_GAP = 受限复查沿用旧路由，指引误把缺证等同转人条件，写请求与当前问题未逐项核对
OBSERVATIONS = 下表按基线源码列出入口与权限，未以运行数据推断行为
WORKING_GUESS = NOT_APPLICABLE
AUTHORITY_ACTION = REUSE
PRIMARY_AUTHORITY = AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1@f6fe0e2e9c05d452fe5beeaa220c51d3ddc156f9
RELATED_AUTHORITIES = 见下方固定版本
IMPLEMENTATION_AUTHORITY = contracts
ATOMIC_SPEC_IMPLEMENTATION_PERMITTED = NO
PLAN_LEVEL = EXEC_PLAN
ASSURANCE_LEVEL = CONTROLLED
EXECUTION_MANDATE = VALID
MUTATION_AUTHORIZATION = VALID
ISOLATED_WRITE_SURFACE = YES
CONTROLLED_RUNBOOK_REQUIRED = YES
SPEC_GAP_DEPENDENCY = NONE
EVIDENCE_REVIEWABILITY = PASS
LIVE_AUTHORITY_GAP = NONE
OWNER_DECISION_REQUIRED = NO
EMERGENCY_STATE = NONE
EMERGENCY_ACTION = NONE
INCIDENT_REFERENCE = NOT_APPLICABLE
BASE_IMPACT = BOUNDED
IMPLEMENTATION_ALLOWED = YES
MERGE_READY = NO
OPERATION_ALLOWED = NO
EVIDENCE_NEEDED = 先证、实际代码对照、隔离服务留案及恢复读回、独立终审
DONE_WHEN = 下方各门通过且跨仓组合及审阅头一致
EXPANSION_TRIGGER = 接口或权威变更、真实目标、授权范围扩大、基线漂移
NEXT_REAL_ACTION = 先完成离线证明与公理审计，再收紧旧契约实现
NEXT_ACTION = CONTINUE
```

Core 权威均取以上基线。按架构 §§3–4、D-008、WEC V5、Owner Obligation V2、PPR V2、GCR V2、
[Owner Followup V1](../specs/AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1.md) CTR-OF-001…008 和
[Human Gate V1](../specs/AGENT_CORE_WORKFLOW_HUMAN_GATE_PROTOCOL_V1.md) CTR-HG-001…002
划分职责。以上仅复用现有契约，排除 WEC V6 提案。配对 svc-workflow 基线
`aee0f428deba44e58dbd50f390b0ca944f3ff16a` 已含 accepted 的
SVC_WORKFLOW_OWNER_FOLLOWUP_V1、SVC_WORKFLOW_ASSISTANCE_DECISION_HANDOFF_V1、
SVC_WORKFLOW_DELEGATION_AND_ESCALATION_AUTHORITY_V1（CTR-M5B-007）和
SVC_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V3。Svc 保留当前 Owner、授权、目标、已做措施、
四项来源、指定人、问题和原子写入的最终判断。Core 不能准入用户收件箱、补签、折叠单案或按消息自报的紧急程度转人。
若要改归属、历史规则、治理效果、传输协议或授予上述权力，停在相应边界重新预检。新增受控语义或整体替代须先起草权威、独立评审、由 Owner 或明确受权的维护者接受后再实施。

## 入口清单

路径以 `packages/` 为根。搜索业务操作、HTTP 路径、唤醒键、HUMAN_REQUIRED 及其消费者，区分引发求助、写升级、转交通知与普通消息。

| 基线入口 | 实际作用与保留边界 |
| --- | --- |
| workflow-execution/src/instruction.js、projection.js，broker/src/capabilities/workflow/dispatch.js、assistance.js 的 open | 执行者或系统遇阻开启 OWNER_PENDING，保留实例、访问和版本。没有本人决定，不能把任务未提交计为请求。 |
| product-api/src/index.js、workflow-execution-routes.js 的 owner-assistance-wakes，production-runtime/src/workflow/owner-assistance-followup.js | 首唤 wfassist-案号，解析当前 DOMAIN_OWNER，沿原主会话投递。Owner 查 detail、owner_inbox、decision_routing 后办理。异常只认原键同目标 Router 事实。 |
| 同一 wakes 的 GOVERNANCE_CHILD_REVIEW，owner-assistance-review-wake.js，assistance.js 的 resolve_current_governance_review | 治理回流保留独立键及服务端引用。基线文案误导缺证即转人。不得伪装复测或借普通轮处理已有治理绑定。 |
| broker/src/gateway.js，capabilities/workflow/assistance.js、assistance-followup.js | 通用工具经授权 Broker。分类和接单是 PUT decision-routing、custody。唯一直接人工升级写为 workflow_assistance_action.escalate_to_human → POST /internal/v1/assistance-cases/{assistanceCaseId}/escalate-to-human。保留原载荷和业务错误透传。 |
| 同目录 t3-oracle-guard.js、owner-obligation-guard.js、owner-operation-registry.js | 可拦截的 T3 及原 Owner 效果路径仍由各自守卫和 Svc 写点判定，透过客户端检查不构成授权。LEGACY 走原规则，UNKNOWN 保留归属核查。 |
| product-api 的 owner-assistance-followups，production-runtime/src/workflow-execution-runtime.js、workflow/owner-followup-consumer.js、owner-assistance-followup-{contract,runner,disposition}.js | 受限通道仅明确配置后运行。配对服务投递，核对本人通道，持久受理后才 ACK。原案每轮受限建议的 escalateToHuman 经受信端口提交。禁止从 ACK 推断已问、送达、回答、解案或完成。 |
| 同一 runner 的 reconcile 与 consumer 重启恢复，owner-assistance-followup-retest.js | 旧写不明只核原操作。禁止改键重投或跨轮覆盖。拒收留在 Svc 的原责任和 Owner 收件箱。解案及原业务恢复另需复测及原授权。 |
| workflow-execution/src/attention.js，scheduler/src/{auto-reconcile,self-ops/diagnosis,watchdog/routing}.js，agent-router/src/r28-recovery-*.js | 技术注意项、巡检和 itops/HUMAN_GATE 的恢复警报可触发关注。不能据此创建 Svc 的问题、宣告本人已签或覆盖单案。 |
| production-runtime/src/workflow/hr-escalation-guard.js、notification-ingress/src/deliver-handler.js、agent-router/src/ingress-delivery.js、feishu-connector/src/reply-card.js | HR 唤醒、Agent 通知和通道回复各守原收件人。显示消息或卡片没有工作流写权限。本人指定问题、创建者门、可信应急和签字单案的可见性由 Svc 与客户端另验。 |

## 执行和证据边界

1. 在本仓独立工作树只改上述指引、受限轮与对应离线模型和回归检查。先跑
   `python3 formal/owner_followup/verify.py --lean lean --out /tmp/core-owner-followup-evidence`，使用所锁定的 Lean 4.19.0。
   证明仅覆盖给定受信输入下的判定，代码须单独以服务真实投影形状对照。
2. 对照新鲜 detail 与当前 routing。Svc 的 detail 可以没有 decisionRevision，routing 的
   decisionRevision 和 questionDraftDigest 必须和提交的 decisionRouting 同时相符。旧建议、旧访问、
   旧 Owner、旧修订、空证据、缺少问题或无效指定均无新写。非空引用仅供定位，缺少真实来源仍须由 Svc 拒绝。
   专用路径、截止、回执不明分别验证。保留原案、访问、责任人、截止、缺口、可核的旧操作与下一步，无法证实承接时明确报未闭环。
3. 联验由隔离运行方按固定三仓头与临时 Auth、Svc、Core、Personal 环境执行。合成 Owner 只访问当轮回环地址。
   在已分类而独立来源未发布时通过真实 Broker 提交同案，要求 422 decision_routing_guard_failed。
   再读 detail 和 owner_inbox，核对同一案、访问、Owner、版本和未关闭责任，且无问题。
   补齐来源后另发已授权的新命令，读回 HUMAN_REQUIRED 和确切问题。不得自动重投结果未知的写。
   密钥只驻进程，业务回执仅保留脱敏标识和判定。身份、目标或状态不符立即停止写，保留待核。
   受限宿主未实际启用时不得将 Broker 验收记为补充轮实证，也不得据此替代 CTR-OF 的完整验收矩阵。
4. 原始证据与当前头交独立复核。合并前重核主线和语义变动。无生产授权、真实派单或部署。回退限还原本轮代码，保留原案、未决意图和去重记录。
