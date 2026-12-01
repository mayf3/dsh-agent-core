# CORE-1 需求—模型—证明—实现映射（投递前 WAL 栅栏）

权威：`AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5`（S1，accepted 2026-11-08）、
`AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2`（S2，accepted 2026-11-08）。
模型：primitives `AgentWorkflow.ExecutionRecovery` @ `9500d8e2`（= `4c96b8c3` main 祖先），
Lean 4.19.0，`PASS_CONDITIONAL_MODEL_PROOFS`（pilot 报告 docs/reports/MODEL_CENTERED_PILOT_WORKFLOW_RECOVERY_V1.md §2）。
本文件按 Evidence Graph 注释格式声明追溯关系；坐标哈希由编译器对文件字节复核。

<!-- @evidence-node {"id": "CORE1.REQ.WAL", "kind": "REQ", "critical": true, "coordinate": {"path": "docs/specs/AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2.md", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 698}} -->
REQ-WAL：投递路径中，同一 attempt 的 `delivery_started` 必须在 Router 投递调用之前持久化成功；
持久化失败不得继续调用 Router（S2:698-699 提交序列；CTR-WAE-012/013；S1:325）。
<!-- @evidence-node {"id": "CORE1.REQ.UNKNOWN", "kind": "REQ", "critical": true, "coordinate": {"path": "docs/specs/AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2.md", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 710}} -->
REQ-UNKNOWN：`delivery_started` 已存在时，重启/缺 ACK/否定读回不得自动授权重复投递；
UNKNOWN 与成功、失败分别保留，不得借新建 request/attempt/generation 消除（S2:710-713；S1:750-751、406、543-544）。
<!-- @evidence-node {"id": "CORE1.REQ.RECOVERY", "kind": "REQ", "critical": true, "coordinate": {"path": "docs/specs/AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2.md", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 683}} -->
REQ-RECOVERY：满足既有恢复资格（仅正向精确 `never_existed`）与新鲜核验（同锁 fresh replay + CAS，
身份七元组不变）的投递前阻塞，按原身份恢复；没有 WAL 本身不是恢复授权（S2:683-696、801-807）。
<!-- @evidence-node {"id": "CORE1.REQ.SUCCESS", "kind": "REQ", "critical": true, "coordinate": {"path": "docs/specs/AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5.md", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 902}} -->
REQ-SUCCESS：正常成功路径必须真实可达；不得以禁止全部投递换取安全检查通过（S1:902-905 正控要求）。

<!-- @evidence-node {"id": "CORE1.SPEC.PPR2", "kind": "SPEC", "coordinate": {"path": "docs/specs/AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2.md", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 698}} -->
<!-- @evidence-node {"id": "CORE1.SPEC.WEC5", "kind": "SPEC", "coordinate": {"path": "docs/specs/AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5.md", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 325}} -->
<!-- @evidence-node {"id": "CORE1.MODEL.EXECUTION-RECOVERY", "kind": "MODEL", "coordinate": {"path": "docs/reports/MODEL_CENTERED_PILOT_WORKFLOW_RECOVERY_V1.md", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 16}} -->
<!-- @evidence-node {"id": "CORE1.THEMES.EXECUTION-RECOVERY", "kind": "THM", "coordinate": {"path": "evidence/core1-wal-fence/decision-table.provenance.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}} -->
THM 载体：`step_preserves_identity`、`blocked_recovery_is_same_attempt`、`begin_delivery_requires_clear_fence`、
`unknown_cannot_begin_delivery`、`terminal_cannot_begin_delivery`（primitives `4c96b8c3`，内核审计由其 CI 承担，
Core CI 以 `--check-receipt` 校验钉扎回执新鲜度）。
<!-- @evidence-node {"id": "CORE1.LEAN.DECISION-TABLE", "kind": "LEAN", "coordinate": {"path": "evidence/core1-wal-fence/receipts/primitives-lean-verification.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}, "evidence_state": "UNKNOWN", "reason": "模型证明由钉扎 primitives CI 承担；此处为判定表派生绑定，不冒充内核回执。", "bindings": {"CORE1.MODEL.EXECUTION-RECOVERY": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}, "CORE1.THEMES.EXECUTION-RECOVERY": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->
LEAN 决策表：126 行（7 相位 × 2 栅栏 × 9 事件），由钉扎模型生成；独立 Oracle 的有限判定面。

<!-- @evidence-node {"id": "CORE1.MAP.SAME-ATTEMPT-PROJECTION", "kind": "MAP", "coordinate": {"path": "evidence/core1-wal-fence/primitives-pin.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}} -->
MAP： concrete→abstract 投影 = attempt.phase→模型相位（planned/resolutionBlocked/deliveryStarted/
outcomeUnknown/runDelivered/settled/needsReview），`deliveryStartedAtMs!==undefined`→deliveryStarted；
身份三元组 attempt/dispatch/instance/owner 直通。允许的 stuttering：restart 重放、只读查询、进程在 WAL 前退出、
拒绝类事件、恢复检查审计、Router 次级副作用、陈旧身份 CAS 拒绝——均为无抽象状态变化的实现内部步骤。
<!-- @evidence-node {"id": "CORE1.CODE.LEDGER", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/ledger.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 303}} -->
<!-- @evidence-node {"id": "CORE1.CODE.LEDGER-EVENTS", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/ledger-events.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 171}} -->
<!-- @evidence-node {"id": "CORE1.CODE.ENGINE", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/engine.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 103}} -->
<!-- @evidence-node {"id": "CORE1.CODE.LEDGER-ADMISSION", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/ledger-admission.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 209}} -->
<!-- @evidence-node {"id": "CORE1.CODE.PROJECTION", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/projection.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 52}} -->
<!-- @evidence-node {"id": "CORE1.CODE.AUTOMATIC-LEDGER", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/recovery/automatic-ledger.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 13}} -->

转移 → 实现锚点（71d02e3c0）：
- blockResolution：ledger-admission.js:76-110（resolution_blocked 分类）；ledger-events.js:405。
- beginDelivery：engine.js:103-106（栅栏调用序）；ledger.js:303-305/:377-380（append+fsync）；
  ledger-events.js:171-183（单次性/相位守卫）。
- confirmDelivery：engine.js:106-123（Router 回执→run_delivered）。
- reconcileSettled / reconcileNeedsReview：projection.js:21-62；ledger-events.js reconciled 分支。
- observeUnknown / rejectAfterStart / readOnlyRecheck / recordHandoffMetadata：projection.js:52-58
  （NOT_SENT 永不越过 delivery_started）、engine.js:208-214、S1:543-544 状态表。

<!-- @evidence-node {"id": "CORE1.TRANSITION.BEGIN-DELIVERY", "kind": "TRANSITION", "coordinate": {"path": "packages/workflow-execution/src/engine.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 105}} -->
<!-- @evidence-node {"id": "CORE1.VERIFIER.PRIMITIVES-TOOLS", "kind": "VERIFIER", "coordinate": {"path": "evidence/core1-wal-fence/primitives-pin.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}} -->

测试与证据节点（TEST 需链接 CODE+MODEL；执行回执由 run-chain.sh 产出后绑定）：
<!-- @evidence-node {"id": "CORE1.TEST.OBSERVATION-CAS", "kind": "TEST", "coordinate": {"path": "evidence/core1-wal-fence/receipts/test-observation-cas-receipt.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}, "evidence_state": "PASS", "test_source": {"path": "packages/workflow-execution/test/observation-cas/blocked-recovery-restart.test.js", "sha256": "PIN_AT_RUN"}, "bindings": {"CORE1.CODE.LEDGER": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}, "CORE1.MODEL.EXECUTION-RECOVERY": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->
<!-- @evidence-node {"id": "CORE1.TEST.ENGINE-DISPATCH", "kind": "TEST", "coordinate": {"path": "evidence/core1-wal-fence/receipts/test-engine-dispatch-receipt.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}, "evidence_state": "PASS", "test_source": {"path": "packages/workflow-execution/test/core1-engine-dispatch.test.js", "sha256": "PIN_AT_RUN"}, "bindings": {"CORE1.CODE.ENGINE": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}, "CORE1.MODEL.EXECUTION-RECOVERY": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->
<!-- @evidence-node {"id": "CORE1.TEST.ADAPTER-CHAIN", "kind": "TEST", "coordinate": {"path": "evidence/core1-wal-fence/receipts/test-adapter-chain-receipt.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}, "evidence_state": "PASS", "test_source": {"path": "evidence/core1-wal-fence/run-chain.sh", "sha256": "PIN_AT_RUN"}, "bindings": {"CORE1.CODE.ENGINE": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}, "CORE1.MODEL.EXECUTION-RECOVERY": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->
<!-- @evidence-node {"id": "CORE1.TRACE.FIXED-SEGMENT", "kind": "TRACE", "coordinate": {"path": "evidence/core1-wal-fence/receipts/trace-receipt.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}, "evidence_state": "PASS", "bindings": {"CORE1.CODE.ENGINE": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}, "CORE1.MODEL.EXECUTION-RECOVERY": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}, "CORE1.MAP.SAME-ATTEMPT-PROJECTION": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}, "CORE1.VERIFIER.PRIMITIVES-TOOLS": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->

探针（定义属 Core；执行/审计由钉扎 primitives 工具完成）：
<!-- @evidence-node {"id": "CORE1.ASM.RESTART-WAL", "kind": "ASSUMPTION", "coordinate": {"path": "packages/workflow-execution/test-support/recovery-assumption-probes.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 25}, "current_probe_id": "CORE1.PROBE.RESTART-WAL"} -->
SIGKILL 后新进程读取同一 attempt 与同一含 `delivery_started` 的字节。
<!-- @evidence-node {"id": "CORE1.ASM.RECOVERY-RUNTIME", "kind": "ASSUMPTION", "coordinate": {"path": "packages/workflow-execution/test-support/recovery-assumption-probes.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 35}, "current_probe_id": "CORE1.PROBE.RECOVERY-RUNTIME"} -->
新子进程以钉扎 Node 版本加载三个钉扎模块的精确字节。
<!-- @evidence-node {"id": "CORE1.ASM.ROUTER-READBACK", "kind": "ASSUMPTION", "coordinate": {"path": "packages/workflow-execution/test-support/recovery-assumption-probes.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 45}, "current_probe_id": "CORE1.PROBE.ROUTER-READBACK"} -->
loopback 路由对原 request 返回原关联回执（503 注入与恢复前后一致）。

原始 AC（本批选定并可隔离执行的部分；完整定义见 S1:988-1010 / 902-908）：
<!-- @evidence-node {"id": "CORE1.ACC.WEC4-005", "kind": "ACCEPTANCE", "coordinate": {"path": "docs/specs/AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5.md", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 988}, "evidence_state": "UNKNOWN", "reason": "隔离机制证据已执行（本批）；该 AC 的产品级全量执行仍 NOT_RUN，见 CORE1-ACCEPTANCE.md。", "bindings": {"CORE1.REQ.WAL": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}, "CORE1.REQ.UNKNOWN": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->
ACC-WEC4-005（选定范围：before/after delivery_started 崩溃边界 + 同 visit 竞争 + 重启重放，
隔离进程/账本环境 = 该 AC 的定义方法）。产品级全量验收仍 NOT_RUN，见 CORE1-ACCEPTANCE.md。
<!-- @evidence-node {"id": "CORE1.ACC.PPR-002", "kind": "ACCEPTANCE", "coordinate": {"path": "docs/specs/AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2.md", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 800}, "evidence_state": "UNKNOWN", "reason": "隔离恢复回归已执行（本批）；产品级全量执行仍 NOT_RUN。", "bindings": {"CORE1.REQ.RECOVERY": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->
ACC-PPR-002（选定范围：投递前阻塞的同身份恢复；第二 delivery_started / 新 identity 即失败）。
<!-- @evidence-node {"id": "CORE1.ACC.WEC1-008-003", "kind": "ACCEPTANCE", "coordinate": {"path": "docs/specs/AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5.md", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 902}, "evidence_state": "UNKNOWN", "reason": "隔离故障注入已执行（本批）；产品级全量执行仍 NOT_RUN。", "bindings": {"CORE1.REQ.SUCCESS": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->
ACC-WEC1-008-003（选定范围：before plan / after Owner plan / before delivery_started / after
delivery_started 四个故障注入点，负例 deliver 零次；隔离执行）。

关系（REQ→MODEL、ACC→REQ、TEST→CODE+MODEL、TRACE→四元、PROBE→ASSUMPTION、LEAN→THM+MODEL）：
<!-- @evidence-link {"from": "CORE1.REQ.WAL", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "demands_by", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.REQ.UNKNOWN", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "demands_by", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.REQ.RECOVERY", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "demands_by", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.REQ.SUCCESS", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "demands_by", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.ACC.WEC4-005", "to": "CORE1.REQ.WAL", "relation": "accepts", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.ACC.WEC4-005", "to": "CORE1.REQ.UNKNOWN", "relation": "accepts", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.ACC.WEC1-008-003", "to": "CORE1.REQ.SUCCESS", "relation": "accepts", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.TEST.OBSERVATION-CAS", "to": "CORE1.CODE.LEDGER", "relation": "exercises", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.TEST.OBSERVATION-CAS", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "exercises", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.TEST.ENGINE-DISPATCH", "to": "CORE1.CODE.ENGINE", "relation": "exercises", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.TEST.ENGINE-DISPATCH", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "exercises", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.TEST.ADAPTER-CHAIN", "to": "CORE1.CODE.ENGINE", "relation": "exercises", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.TEST.ADAPTER-CHAIN", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "exercises", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.TRACE.FIXED-SEGMENT", "to": "CORE1.CODE.ENGINE", "relation": "observes", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.TRACE.FIXED-SEGMENT", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "observes", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.TRACE.FIXED-SEGMENT", "to": "CORE1.MAP.SAME-ATTEMPT-PROJECTION", "relation": "observes", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.TRACE.FIXED-SEGMENT", "to": "CORE1.VERIFIER.PRIMITIVES-TOOLS", "relation": "observes", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.LEAN.DECISION-TABLE", "to": "CORE1.THEMES.EXECUTION-RECOVERY", "relation": "derived_from", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.LEAN.DECISION-TABLE", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "derived_from", "coordinate": {}} -->
<!-- @evidence-link {"from": "CORE1.ACC.PPR-002", "to": "CORE1.REQ.RECOVERY", "relation": "accepts"} -->

<!-- @evidence-node {"id": "CORE1.TRANSITION.BLOCK-RESOLUTION", "kind": "TRANSITION", "coordinate": {"path": "packages/workflow-execution/src/ledger-events.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 405}} -->
<!-- @evidence-node {"id": "CORE1.MAP.TRANSITION.BLOCK-RESOLUTION", "kind": "MAP", "coordinate": {"path": "evidence/core1-wal-fence/core1-mapping-revision.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}} -->
<!-- @evidence-node {"id": "CORE1.CODE.TRANSITION.BLOCK-RESOLUTION", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/ledger-events.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 405}} -->
<!-- @evidence-link {"from": "CORE1.MODEL.EXECUTION-RECOVERY", "to": "CORE1.TRANSITION.BLOCK-RESOLUTION", "relation": "defines"} -->
<!-- @evidence-link {"from": "CORE1.TRANSITION.BLOCK-RESOLUTION", "to": "CORE1.MAP.TRANSITION.BLOCK-RESOLUTION", "relation": "implemented_by"} -->
<!-- @evidence-link {"from": "CORE1.MAP.TRANSITION.BLOCK-RESOLUTION", "to": "CORE1.CODE.TRANSITION.BLOCK-RESOLUTION", "relation": "points_to"} -->
<!-- @evidence-node {"id": "CORE1.MAP.TRANSITION.BEGIN-DELIVERY", "kind": "MAP", "coordinate": {"path": "evidence/core1-wal-fence/core1-mapping-revision.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}} -->
<!-- @evidence-node {"id": "CORE1.CODE.TRANSITION.BEGIN-DELIVERY", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/ledger-events.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 171}} -->
<!-- @evidence-link {"from": "CORE1.MODEL.EXECUTION-RECOVERY", "to": "CORE1.TRANSITION.BEGIN-DELIVERY", "relation": "defines"} -->
<!-- @evidence-link {"from": "CORE1.TRANSITION.BEGIN-DELIVERY", "to": "CORE1.MAP.TRANSITION.BEGIN-DELIVERY", "relation": "implemented_by"} -->
<!-- @evidence-link {"from": "CORE1.MAP.TRANSITION.BEGIN-DELIVERY", "to": "CORE1.CODE.TRANSITION.BEGIN-DELIVERY", "relation": "points_to"} -->
<!-- @evidence-node {"id": "CORE1.TRANSITION.CONFIRM-DELIVERY", "kind": "TRANSITION", "coordinate": {"path": "packages/workflow-execution/src/ledger-events.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 182}} -->
<!-- @evidence-node {"id": "CORE1.MAP.TRANSITION.CONFIRM-DELIVERY", "kind": "MAP", "coordinate": {"path": "evidence/core1-wal-fence/core1-mapping-revision.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}} -->
<!-- @evidence-node {"id": "CORE1.CODE.TRANSITION.CONFIRM-DELIVERY", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/ledger-events.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 182}} -->
<!-- @evidence-link {"from": "CORE1.MODEL.EXECUTION-RECOVERY", "to": "CORE1.TRANSITION.CONFIRM-DELIVERY", "relation": "defines"} -->
<!-- @evidence-link {"from": "CORE1.TRANSITION.CONFIRM-DELIVERY", "to": "CORE1.MAP.TRANSITION.CONFIRM-DELIVERY", "relation": "implemented_by"} -->
<!-- @evidence-link {"from": "CORE1.MAP.TRANSITION.CONFIRM-DELIVERY", "to": "CORE1.CODE.TRANSITION.CONFIRM-DELIVERY", "relation": "points_to"} -->
<!-- @evidence-node {"id": "CORE1.TRANSITION.RECONCILE-SETTLED", "kind": "TRANSITION", "coordinate": {"path": "packages/workflow-execution/src/ledger-events.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 220}} -->
<!-- @evidence-node {"id": "CORE1.MAP.TRANSITION.RECONCILE-SETTLED", "kind": "MAP", "coordinate": {"path": "evidence/core1-wal-fence/core1-mapping-revision.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}} -->
<!-- @evidence-node {"id": "CORE1.CODE.TRANSITION.RECONCILE-SETTLED", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/ledger-events.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 220}} -->
<!-- @evidence-link {"from": "CORE1.MODEL.EXECUTION-RECOVERY", "to": "CORE1.TRANSITION.RECONCILE-SETTLED", "relation": "defines"} -->
<!-- @evidence-link {"from": "CORE1.TRANSITION.RECONCILE-SETTLED", "to": "CORE1.MAP.TRANSITION.RECONCILE-SETTLED", "relation": "implemented_by"} -->
<!-- @evidence-link {"from": "CORE1.MAP.TRANSITION.RECONCILE-SETTLED", "to": "CORE1.CODE.TRANSITION.RECONCILE-SETTLED", "relation": "points_to"} -->
<!-- @evidence-node {"id": "CORE1.TRANSITION.RECONCILE-NEEDS-REVIEW", "kind": "TRANSITION", "coordinate": {"path": "packages/workflow-execution/src/ledger-events.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 220}} -->
<!-- @evidence-node {"id": "CORE1.MAP.TRANSITION.RECONCILE-NEEDS-REVIEW", "kind": "MAP", "coordinate": {"path": "evidence/core1-wal-fence/core1-mapping-revision.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}} -->
<!-- @evidence-node {"id": "CORE1.CODE.TRANSITION.RECONCILE-NEEDS-REVIEW", "kind": "CODE", "coordinate": {"path": "packages/workflow-execution/src/ledger-events.js", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 220}} -->
<!-- @evidence-link {"from": "CORE1.MODEL.EXECUTION-RECOVERY", "to": "CORE1.TRANSITION.RECONCILE-NEEDS-REVIEW", "relation": "defines"} -->
<!-- @evidence-link {"from": "CORE1.TRANSITION.RECONCILE-NEEDS-REVIEW", "to": "CORE1.MAP.TRANSITION.RECONCILE-NEEDS-REVIEW", "relation": "implemented_by"} -->
<!-- @evidence-link {"from": "CORE1.MAP.TRANSITION.RECONCILE-NEEDS-REVIEW", "to": "CORE1.CODE.TRANSITION.RECONCILE-NEEDS-REVIEW", "relation": "points_to"} -->
<!-- @evidence-node {"id": "CORE1.VERIFIER.ASSUMPTION-FRESHNESS", "kind": "VERIFIER", "coordinate": {"path": "evidence/core1-wal-fence/primitives-pin.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}} -->
<!-- @evidence-node {"id": "CORE1.PROBE.RESTART-WAL", "kind": "PROBE", "coordinate": {"path": "evidence/core1-wal-fence/receipts/probe-ledger.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}, "probe_context": "PIN_AT_RUN", "blind_spots": ["进程 SIGKILL 不等同掉电持久性", "loopback 通道不等同真实业务通道"], "bindings": {"CORE1.ASM.RESTART-WAL": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RESTART-WAL", "to": "CORE1.ASM.RESTART-WAL", "relation": "probes"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RESTART-WAL", "to": "CORE1.SPEC.PPR2", "relation": "binds_spec"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RESTART-WAL", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "binds_model"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RESTART-WAL", "to": "CORE1.CODE.LEDGER", "relation": "binds_code"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RESTART-WAL", "to": "CORE1.MAP.SAME-ATTEMPT-PROJECTION", "relation": "binds_mapping"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RESTART-WAL", "to": "CORE1.VERIFIER.ASSUMPTION-FRESHNESS", "relation": "binds_verifier"} -->
<!-- @evidence-node {"id": "CORE1.PROBE.RECOVERY-RUNTIME", "kind": "PROBE", "coordinate": {"path": "evidence/core1-wal-fence/receipts/probe-runtime.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}, "probe_context": "PIN_AT_RUN", "blind_spots": ["进程 SIGKILL 不等同掉电持久性", "loopback 通道不等同真实业务通道"], "bindings": {"CORE1.ASM.RECOVERY-RUNTIME": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RECOVERY-RUNTIME", "to": "CORE1.ASM.RECOVERY-RUNTIME", "relation": "probes"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RECOVERY-RUNTIME", "to": "CORE1.SPEC.PPR2", "relation": "binds_spec"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RECOVERY-RUNTIME", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "binds_model"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RECOVERY-RUNTIME", "to": "CORE1.CODE.LEDGER", "relation": "binds_code"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RECOVERY-RUNTIME", "to": "CORE1.MAP.SAME-ATTEMPT-PROJECTION", "relation": "binds_mapping"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.RECOVERY-RUNTIME", "to": "CORE1.VERIFIER.ASSUMPTION-FRESHNESS", "relation": "binds_verifier"} -->
<!-- @evidence-node {"id": "CORE1.PROBE.ROUTER-READBACK", "kind": "PROBE", "coordinate": {"path": "evidence/core1-wal-fence/receipts/probe-router.json", "sha256": "PIN_AT_RUN", "revision": "PIN_AT_RUN", "line": 1}, "probe_context": "PIN_AT_RUN", "blind_spots": ["进程 SIGKILL 不等同掉电持久性", "loopback 通道不等同真实业务通道"], "bindings": {"CORE1.ASM.ROUTER-READBACK": {"revision": "PIN_AT_RUN", "sha256": "PIN_AT_RUN"}}} -->
<!-- @evidence-link {"from": "CORE1.PROBE.ROUTER-READBACK", "to": "CORE1.ASM.ROUTER-READBACK", "relation": "probes"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.ROUTER-READBACK", "to": "CORE1.SPEC.PPR2", "relation": "binds_spec"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.ROUTER-READBACK", "to": "CORE1.MODEL.EXECUTION-RECOVERY", "relation": "binds_model"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.ROUTER-READBACK", "to": "CORE1.CODE.LEDGER", "relation": "binds_code"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.ROUTER-READBACK", "to": "CORE1.MAP.SAME-ATTEMPT-PROJECTION", "relation": "binds_mapping"} -->
<!-- @evidence-link {"from": "CORE1.PROBE.ROUTER-READBACK", "to": "CORE1.VERIFIER.ASSUMPTION-FRESHNESS", "relation": "binds_verifier"} -->
