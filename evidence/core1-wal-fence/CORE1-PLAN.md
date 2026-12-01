# CORE-1 实施计划：投递前 WAL 栅栏的消费者验证闭环

状态：CURRENT_PHASE = CONSUMER_INTEGRATION；PHASE_LOCK = ON；WAVE0_STATUS = CLOSED。
本文件是 Wave 1 CORE-1 的实施计划与范围声明，随本 PR 提交供审查。

## 0. 固定基线（开工时新鲜度复核）

| 依赖 | SHA | 复核结果 |
|---|---|---|
| dsh-agent-core（本仓） | `71d02e3c0d907d7b08f37fbefdb721b480bfab1b` | 与任务书一致，main 未前进 |
| primitives（公共工具/模型钉扎） | `4c96b8c3e1d9494941d1737d4f86106d1037377b` | Wave 0 关闭态，未前进 |
| 权威 Spec | `AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5`（S1）、`AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2`（S2），均 `accepted 2026-11-08` | 按现行文本引用；旧注释/历史报告仅定位用 |
| 并行改动 | PR #708（router routes，100 文件） | 不并入本批；本批不改动 router 路由面，冲突面为零 |

## 1. 目标（一句话）

让当前 Core 实现中的「`delivery_started` 持久化先于 Router 投递」这一栅栏，被既有 Spec 义务、primitives 数学模型与 Lean 决策表、真实实现测试、Adapter/Trace/Assumption 链和本仓新增 CI 共同持续检查；真实代码偏差可被自动发现并留下可重放证据。

## 2. 复用与自产边界（不改 primitives）

**复用（generic 入口，`4c96b8c3` 钉扎检出上运行）：**
- `tools/project_adapter.py run`（runner，stdlib-only）；
- `tools/execution_recovery_oracle.py --table`（独立 Oracle worker）；
- `tools/trace_validate.py`（trace 完整性/因果/版本判定）；
- `tools/evidence_graph.py build/validate`（映射追溯编译）；
- `tools/assumption_freshness.py run/check`（探针执行与新鲜度审计）；
- `tools/verify_lean.py --check-receipt`（钉扎回执新鲜度，无需 Lean）；
- 模式模板：batch4 SUT driver、`recovery-trace-contract.json` 形状、`core-test-execution.json` 回执形状、mutation patch 格式。

**Core 自产（本 PR 全部新文件）：**
- SUT worker 复用钉扎 primitives 的 `core_recovery_adapter.py`（运行时将其 driver 写入 Core 检出；六方法 JSONL RPC；loopback Router；Router POST 时从账本字节计算 fence；SIGKILL 复用既有 `blocked-recovery-process.js`）；本仓不自产 driver。
- `evidence/core1-wal-fence/decision-table.tsv` + provenance：由钉扎 primitives 的 Lean `ExecutionRecoveryDecision` 生成（命令/退出码/三方哈希留痕）；
- `core1-adapter-suite.json` 生成器（哈希实时计算）；
- `core1-trace-contract.json` + trace runner（raw/normalized/manifest）：允许转移从钉扎决策表生成；观测相位、`deliveryStarted` 位与 attempt 身份取自 adapter 的独立 Oracle 重放，并逐事件与实际追加的账本字节对齐；五列决策表（含 fence 位）由 `trace-check.py` 直接校验，缺观察时 `collector_status=unknown`；
- 探针 profile 刷新（`core_revision` → 当前被测提交，loaded_sources 重算）+ graph 兼容 context 生成器（版本/绑定取图节点坐标，TTL 900s 单次链窗口；读取被测 scratch 树，不读可变工作树）；
- 变异 patch（复用 primitives 已审查的三个 patch：dropped-wal 改 `ledger.js#appendEvent`、post-wal-router 改 `recovery/operation.js`、stale-generation 改 `attempt-identity.js`）；Engine 层正控与存储失败注入（`test/core1-engine-dispatch.test.js`，经真实 `admitDueIntent`；覆盖 append 与目录 sync 失败，Router 均为 0）；
- `run-chain.sh` 一键复现（独立运行目录，三态变异记录含 copy/run id，恢复副本复跑；执行回执与编译图保留在运行目录）+ CI 工作流 `.github/workflows/core1-wal-fence.yml`；
- 执行回执生成器：status/exit_code 由实际 TAP、场景结果与 trace 控制派生，`executed_at`/`execution_window` 取运行元数据，`tested_revision` 绑定实际被测提交；
- 映射文档（@evidence-node 注释）与 AC 对照表。

**明确不做：** 不改 primitives 任何文件；不建第二套验证器；不动 svc-workflow；不整合历史线；不升级 GitHub 计划；不碰生产。

## 3. 性质→义务→锚点（详细表见 CORE1-ACCEPTANCE.md）

| # | 性质 | Spec 义务 | 实现锚点（71d02e3c0） |
|---|---|---|---|
| P1 | WAL 先于 Router | S2:698-699、S1:325、CTR-WAE-012/013 | engine.js:103-106；ledger-events.js:171-183（二次拒绝）；ledger.js:303-305/:377-380（append+fsync） |
| P2 | 持久化失败不得进 Router | S1:995（ACC-WEC4-005 边界） | engine.js:105 同步 append；`ledger.js#appendAndSync` 的 append+fsync；目录发布 sync 失败同样在 Router 之前 |
| P3 | 已有 WAL 不自动重投 | S2:710-712、S1:750-751 | engine.js:208-214 reconcile；projection.js:52-58（永不越过 delivery_started） |
| P4 | UNKNOWN 独立保留 | S1:406/:543-544、S2:710-713 | projection.js:23-28 基线 UNKNOWN；不新建 request/attempt/generation |
| P5 | 同身份恢复（资格+新鲜核验） | S2:683-696、S2:801-807 | automatic.js:36-39；automatic-ledger.js:13-18 CAS；attempt-identity.js:47-53 |
| P6 | 正常路径可达 | S1:902-905（ACC-WEC1-008-003 正控） | 正控命令序列必须 run_delivered |

模型复用：primitives `AgentWorkflow.ExecutionRecovery`（`9500d8e2`，已为 `4c96b8c3` main 祖先）的定理映射沿用 pilot 报告 §2 的五行映射；本批补足的是**消费者侧执行证据**，不是新定理。

## 4. 验收矩阵（场景 → 链上判定）

八行矩阵见 CORE1-ACCEPTANCE.md；每行绑定 adapter step / trace transition / 测试名与回执。判定词汇沿用现有协议：`TRACE_CONFORMANT` / `TRACE_DRIFTED` / `TRACE_INCOMPLETE` / `STALE` / `UNKNOWN`；变异检出 = 真实语义分歧（非仅源码哈希变化），恢复后正控必须 `TRACE_CONFORMANT`。Trace 负控覆盖 identity、state、missing-event、missing-observation、stale 与 fence-bit tamper；Engine 测试覆盖正常派发、append 失败与目录 sync 失败。

## 5. CI（本仓最小工作流）

`.github/workflows/core1-wal-fence.yml`，两个 job：
- `core1-chain`：钉扎检出 primitives → 回执新鲜度 → 钉扎一致性 → 既有聚焦测试（真实子进程/崩溃/竞争）→ 探针 PASS → 映射图 build+validate → adapter+oracle 全链 → trace 校验 → 变异负控（要求非零退出且为语义分歧）→ 恢复正控 → 执行回执入图并 validate；全部回执（含 `artifacts/` 与编译图）上传 `core1-receipts-<run_id>` artifact。
- `lean-decision-table`：lean-action 重生成决策表并与提交表逐字节比对（钉扎 SHA 下模型→可执行表的闭合）。

CI 成功 ≠ 强制合并门禁（D4 未决，见任务书 §6）：两者分开报告。

## 6. 完成条件对照

任务书 §八 的 7 条完成条件逐条映射到本文件 §3–§5 与 CORE1-ACCEPTANCE.md 的执行回执；CORE-1 范围外的整体 exactly-once、生产端到端、其他仓库明确不声称。
