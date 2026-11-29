# CORE-1 验收对照：投递前 WAL 栅栏

**范围**：仅 CORE-1（`delivery_started` 持久化先于 Router 投递）。产品级全量 WEC5/PPR2 验收
保持 `NOT_RUN`；本表只报告隔离机制证据，不冒充生产端到端验收。

执行入口：`evidence/core1-wal-fence/run-chain.sh`（本地一键；CI 为
`.github/workflows/core1-wal-fence.yml` 的 `core1-chain` + `lean-decision-table` 两 job）。
当前回执：`evidence/core1-wal-fence/receipts-local/chain-receipt.json`（27 份回执哈希清单）。

## 一、原 Contract／AC → 模型 → Lean → 实现 → 运行证据

| 原 AC（选定范围） | 模型性质 | Lean 声明（primitives 钉扎） | 实现入口（71d02e3c0） | 运行证据 | 结果与限制 |
|---|---|---|---|---|---|
| ACC-WEC4-005 `after delivery_started` 崩溃边界、重启零重投（S1:988-1010） | WAL 锁存单调；置位后无 begin 转移 | `begin_delivery_requires_clear_fence`；决策表 126 行 | engine.js:103-106；ledger.js:303-305/:377-380；ledger-events.js:171-183 | `after-wal` 场景 = `UNKNOWN`（效果不确定按原规则保留）；`lost-ack` = `UNKNOWN`；迟到观察无第二投递 | 隔离进程/账本证据；掉电持久性 NOT_PROVEN |
| ACC-WEC4-005 `before delivery_started` 崩溃（同 AC） | 崩溃前缀可同身份接回 | `blocked_recovery_is_same_attempt` | recovery/automatic.js:36-39；automatic-ledger.js:13-18 | `before-wal` 场景 = `TRACE_CONFORMANT`（原身份恢复后 run_delivered） | 一次成功路径；调度公平性未建模 |
| ACC-WEC1-008-003 四个故障注入点、负例 deliver 零次（S1:902-908） | UNKNOWN/终态不可重开投递 | `unknown_cannot_begin_delivery`、`terminal_cannot_begin_delivery` | projection.js:52-58；engine.js:208-214 | `lost-ack`/`after-wal` 的 `queryOriginal`/`reconcileAfterStart` 均为 UNKNOWN 或拒绝；无第二 POST | 真实 SIGKILL 子进程；非真实通道 |
| ACC-PPR-002 投递前阻塞的同身份恢复（S2:800-807） | 恢复是相位推进而非新代 | `blocked_recovery_is_same_attempt` | engine.js:86-131；ledger-admission.js:76-110 | `fixed` 场景 = `TRACE_CONFORMANT`（blockResolution→recoverBlocked→…→restart） | 三 writer 竞争仅覆盖自动路径 |
| （WEC5 正控要求，S1:902-905；**engine 层 admitDueIntent 派发正控待补**） | 正常成功路径必须可达 | `begin_delivery_requires_clear_fence`（正例分支） | engine.js:105-123 | `normal-success` = `TRACE_CONFORMANT`（planned→delivery_started→run_delivered） | 仅 loopback Router |

**Lean 证据边界**：证明在钉扎 primitives 模型内成立（其 CI 内核审计）；本仓
`--check-receipt` 校验钉扎回执新鲜度；决策表由钉扎 Lean 程序逐字节重生成比对。
**未证**：本表不声称一般代码精化证明；`PROJECT ADAPTER` 为有限有界比对。

## 二、八行验收矩阵（facility 层）

| 场景 | 观察结果 |
|---|---|
| 正常成功路径 | `normal-success`: WAL 先于 Router（driver 在 POST 时从账本字节计算 fence=true），run_delivered 记录 ✓ |
| 关键追加/同步失败 | `mutation dropped-wal`（ledger.js 丢弃 delivery_started 追加）：`TRACE_DRIFTED`，POST 观察 fence=false ✓ |
| WAL 前进程退出 | `before-wal`: `TRACE_CONFORMANT`，原身份接回 ✓ |
| WAL 后、落账前退出 | `after-wal`: `UNKNOWN`（不盲目重投；不确定性保留）✓ |
| Router 接纳、ACK 丢失 | `lost-ack`: 无第二次投递；`UNKNOWN` 保留 ✓ |
| 自动/人工恢复竞争、旧代迟到 | `stale-generation` 场景 `TRACE_CONFORMANT`；`mutation stale-generation` 为 `TRACE_DRIFTED` ✓ |
| Trace 缺事件/版本漂移 | trace-check 三控：`TRACE_CONFORMANT` / `TRACE_INCOMPLETE`（丢行）/ `STALE`（版本漂移）✓ |
| 隔离副本破坏 WAL 前置 | `dropped-wal`、`post-wal-router`、`stale-generation` 三个真实变异全部被链检出；恢复后字节一致、正控 `TRACE_CONFORMANT` ✓ |

## 三、环境与信任边界

- 隔离：tmpdir 账本、127.0.0.1 loopback Router、fork 子进程；不触碰生产进程/端口/真实围栏。
- 受控 Router 替代了真实业务投递通道（明确替代的边界）；本批不验证远端回执真实性。
- 进程 SIGKILL ≠ 掉电可靠性；文件系统/存储故障模型前提未验证。
- 探针：`CORE.ASM.RESTART-WAL` / `RECOVERY-RUNTIME` / `ROUTER-READBACK` 在本批执行并审计
  （含 503 注入 FAIL → 恢复 PASS 的 lose/recover 序列）；TTL 300s，回执在 `receipts-local/`。
- CI 成功 ≠ 强制合并门禁：本仓 main 未配置分支保护（D4 未决），两者分开报告。

## 四、后续责任

- `CORE-1` 之外的恢复机制（自动预算、Owner-resume、scheduler 公平性）不在本批。
- 生产端到端 exactly-once、真实 Router/存储、svc-workflow 配对验收：未开始。
- 若后续修改 `engine.js`/`ledger.js`/`ledger-events.js`/决策表相关代码：链条应重新运行；
  本批的 receipts 只对 `71d02e3c0` 树负责。
