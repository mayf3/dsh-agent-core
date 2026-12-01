# CORE-1 验收对照：投递前 WAL 栅栏

**范围**：仅 CORE-1。产品级 WEC5/PPR2 全量验收保持 `NOT_RUN`；本表只报告隔离机制证据。
执行入口：`evidence/core1-wal-fence/run-chain.sh`；CI：`.github/workflows/core1-wal-fence.yml`。
每次运行写入独立目录（`runs/<UTC>` 或 `CORE1_OUT`）；本表不把历史回执当成当前运行。

## 一、原 Contract／AC → 模型 → Lean → 实现 → 运行证据

| 原 AC（选定范围） | 模型性质 | Lean 声明（primitives 钉扎 4c96b8c3） | 实现入口（被测提交） | 运行证据 | 结果与限制 |
|---|---|---|---|---|---|
| ACC-WEC4-005 `after delivery_started` 崩溃边界、重启零重投（S1:988-1010） | WAL 锁存单调；置位后无 begin | `begin_delivery_requires_clear_fence`；决策表 126 行 | engine.js:103-106；ledger.js:303-305；ledger-events.js:171-183 | `after-wal`/`lost-ack` 场景 = UNKNOWN（效果未知保留，无第二 POST）；`mutation dropped-wal` = TRACE_DRIFTED | 隔离 SIGKILL，非掉电 |
| ACC-WEC4-005 `before delivery_started` 崩溃（同 AC） | 崩溃前缀同身份接回 | `blocked_recovery_is_same_attempt` | recovery/automatic.js:36-39；automatic-ledger.js:13-18 | `before-wal` = TRACE_CONFORMANT；恢复副本复跑回基线 | 单一路径，调度公平性未建模 |
| ACC-WEC1-008-003 故障注入点、负例 deliver 零次（S1:902-908） | UNKNOWN/终态不可重开投递 | `unknown_cannot_begin_delivery`、`terminal_cannot_begin_delivery` | projection.js:52-58；engine.js:208-214 | `lost-ack`/`after-wal` 的 OriginalKey 查询与 reconcileAfterStart 均为 UNKNOWN/拒绝 | 覆盖 before/after delivery_started 与丢 ACK；"after Owner plan" 不在本批 |
| ACC-PPR-002 投递前阻塞的同身份恢复（S2:800-807） | 恢复是阶段推进非新代 | `blocked_recovery_is_same_attempt` | engine.js:86-131；ledger-admission.js:76-110 | `fixed` = TRACE_CONFORMANT；`mutation stale-generation` = TRACE_DRIFTED | 自动路径；三 writer 竞争未全覆 |
| （WEC5 正控要求，S1:902-905） | 正常成功路径可达 | `begin_delivery_requires_clear_fence` | **engine 层**：`admitDueIntent` 真实派发（`test/core1-engine-dispatch.test.js`，独立 TEST 节点） | 引擎测试 1：Router 调用一次；调用时持久账本已有同一 attempt 的 `delivery_started` 且无 `run_delivered`；随后 `run_delivered` 落账 | loopback Router |
| （S1:995 持久化失败边界） | 追加/同步失败不得进 Router | 同上 | engine 层两处独立注入：① 对 `delivery_started` 的 `appendFileSync` 失败；② admission 首次文件发布（`attempts.jsonl` 建文件后的目录 `syncDirectorySync`）失败 | 引擎测试 2（fence 追加失败）：Router 0 次，`delivery_failed`/NEEDS_REVIEW 保留，无 fence/无 `run_delivered`；引擎测试 3（首次文件发布目录同步失败，发生在 fence 之前）：Router 0 次，异常上抛，`attempt_planned` 义务保留可重放，无 fence/无 delivery | 仅进程级注入；目录同步路径在 fence 之前，不代表 fence 阶段同步失败 |

**证据层级区分**：模型证明在钉扎 primitives 内成立（其 CI 内核审计）；本仓 `--check-receipt` 校验钉扎回执；决策表逐字节重生成比对。**未证**：一般代码精化证明（`NOT_PROVED`）；产品/生产级验收（`NOT_RUN`）。

## 二、八行验收矩阵（facility 层，本批实际结果）

| 场景 | 观察 |
|---|---|
| 正常成功路径 | 引擎测试 + `normal-success` CONFORMANT（WAL 先于 Router，fence 在 POST 时从账本字节核验） |
| 关键追加/同步失败 | 引擎注入测试：append 与目录 sync 失败时 Router 均 0 次；`mutation dropped-wal`（ledger#appendEvent 丢弃）TRACE_DRIFTED |
| WAL 前进程退出 | `before-wal` CONFORMANT；恢复后按原身份接回 |
| WAL 后、落账前退出 | `after-wal` UNKNOWN（不盲目重投） |
| Router 接纳、ACK 丢失 | `lost-ack` UNKNOWN；无第二次投递 |
| 自动/人工竞争、旧代迟到 | `stale-generation` 场景 CONFORMANT；`mutation stale-generation` TRACE_DRIFTED（CAS 拒绝） |
| Trace 缺事件/版本漂移/缺观察 | 七控：CONFORMANT；identity-tamper DRIFTED；state-tamper DRIFTED；missing-event INCOMPLETE；missing-observation UNKNOWN；stale STALE；fence-tamper DRIFTED |
| 隔离副本破坏 WAL 前置 | 三个真实变异全部 TRACE_DRIFTED/rc=1；应用后逐路径哈希变化、撤销后逐路径哈希一致（含存在性）；恢复副本复跑回基线（lost-ack 保持 UNKNOWN） |

变异三态证据见每次运行输出中的 `mutation-record-*.json`（`CORE1_OUT` / CI artifact；schema v3：每路径 before/applied/restored、三次运行的 status/rc/回执哈希，以及 `run_id`、`tested_revision` 和实际变异副本 `copy.id`）。提交目录中的 `receipts-local/` 是历史运行（revision 04e070155），不是当前证据。

## 三、Evidence Graph 消费结果（本批运行）

结构 validate PASS；覆盖：requirements 4/4、models 1/1、transitions 5/5、mappings 6/6、
tests 3/3（observation-cas、engine-dispatch、adapter-chain）、traces 1/1、probes 3/3、assumptions 3/3。
theorems 0/1：模型证明由 primitives CI 承担，本仓图内未接入内核回执作为独立证据节点；
acceptance 0/3：原 AC 的产品级全量执行仍 NOT_RUN。这两项是保留缺口，不冒充已验证。

Trace：契约转移集由钉扎决策表生成（非本次 rows）；观察相位、`deliveryStarted` 位与
attempt 身份取自 adapter 的独立 Oracle 对持久账本的重放，并逐事件与实际追加的账本字节对齐；
五列决策表（含 fence 位）由 `trace-check.py` 直接校验，另有 `fence-tamper` 负控；
缺少必要观察时 `collector_status=unknown`，由 pinned validator 返回 UNKNOWN（`missing-observation` 控制），而不是默认通过。
账本内非模型事件计入 provenance；Router POST 由 adapter 消费为 `router_transport_observation` stutter 并在 trace 回执 provenance 中计数（`router_post`）；消费编译器实际产出的图（不自赋 VERIFIED/coordinate_valid）。

## 四、环境、回执与版本

- 隔离：tmpdir 账本、127.0.0.1 loopback、fork 子进程；不触碰生产。
- 探针：三探针实执行并审计；context TTL 900s（单次链窗口），过期即失效。
- 回执：每次运行独立目录；`artifacts/` 保留进入图的 TEST/TRACE 回执，
  `evidence-graph.json` 保留本次编译图，`resolved-CORE1-MAPPING.md` 保留解析后的映射，
  `chain-receipt.json` 递归哈希全部运行产物。执行回执的 status/exit_code 由实际 TAP、
  场景结果和 trace 控制派生；`executed_at`/`execution_window` 来自运行元数据，
  `tested_revision` 绑定实际被测提交；adapter 聚合回执同时绑定六个场景回执的 SHA-256。
  CI 以 `core1-receipts-<run_id>` artifact 保存。
- 历史回执 `receipts-local/`：顶层文件为 `c664e6db3` 原始字节（revision 04e070155）；`superseded-e6b0f63/` 收录 e6b0f63 期间新增的四个历史文件（其一绑定 20da8c9b）。两者都不代表当前运行。
- SIGKILL ≠ 掉电持久性；loopback ≠ 真实通道；CI success ≠ 分支保护（D4 待决）。

**已知限制（trace）**：segment 完整性只覆盖所采集的账本；一个自洽的“整体漏行”（连初始状态一起改）无法在没有独立 watermark 的情况下被发现——本批不做水位协议。

## 五、后续责任

CORE-1 之外的恢复机制、生产 exactly-once、真实 Router/存储、svc 配对验收：未开始或 NOT_RUN。
