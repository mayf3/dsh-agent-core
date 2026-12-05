# WAL 围栏后的交付责任

同一次尝试已经写入 WAL 时，发送方仍可能不知道对端有没有持久接收。精确读回可以确认接收事实；责任移交另需完整资格，原始验收另需业务证据。

| 合同或来源 | 数学模型与 Lean 结论 | 实现对照与边界 |
| --- | --- | --- |
| B 的 `AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2` CTR-PPR-003 与 `AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5` | `reachableSafe` 与 `noRepeatSend` 约束所有可达状态。重启消耗易失发送许可；WAL 后发送前崩溃也无法盲重发。 | B 的 `packages/workflow-execution/src/engine.js:103` 先写 WAL；`ledger-events.js:171` 拒绝再次写入同 attempt 的围栏。独立运行 `test/core1-engine-dispatch.test.js` 三项，在 Router 入口读账本及分别注入 append、directory sync 失败。 |
| CTR-PPR-003 精确身份 | instance、visit、dispatch intent、owner、attempt、request、generation，其中 request 等于 attempt。每个身份绑定收件人与载荷标识，最多一次接收提交。`everyKeySafe` 与 `otherKeyUnchanged` 覆盖不同键任意交错。 | B 的实际 engine 与 ledger 在合成 Router 边界再次打开账本。SQLite 试验接收者以七元组为主键并保存完整信封。 |
| CTR-PPR-004 可靠移交 | 必须具备合法接收方、同意图可读回事实、精确合法 admission、后续消费者、答复验证和持久 retrigger。`ackAloneInsufficient` 构造已接收、有 ACK 仍不能移交的可达状态。`responsibilityCovered` 保证原始工作未闭合时，发送方仍持责或接收方已持久接管。 | 六个布尔值表示外部核验结果。SQLite 试验只实现收件、去重与冲突拒绝。权限、答复认证与持久 retrigger 均未在真实服务认证。 |
| CTR-PPR-003/004 区分交接与原始业务事实 | `positiveTrace` 展示丢 ACK、重启、重复收件、重新取得 ACK 和合格交接后原 AC 仍开着；独立 `attestOriginal` 与 `closeOriginal` 才完成模型中的闭合。提前关闭与额外发送各有可达状态上的反例。 | B 的 `run_delivered` 只是相应 engine 账本事件。本轮未据此推断接收方已持久落盘或原 AC 已达成。 |

**资格和进展。** `invalidate` 表示消费前发生撤销或过期。`revokedBlocksHandoff` 证明即使已有 ACK，先前资格失效后也不能移交，需要对该键重新核验。有效移交假定每次现实资格变化在消费前可观察，且同代资格自最近一次核验到交接仍有效。发现权限变化、校验签名/时效、决定是否撤销均属外部职责。提交完成后保留的是历史交接证明。

`deliverThenHandoff` 构造一条满足前提的有限调度。更强的 `eventuallyHandoff` 对每条符合前提的无限轨迹证明最终移交。起点须已有持久收件和完整资格，此后没有 ACK 丢失、重启或资格失效，同键读回与本地交接须满足弱公平。单凭已发送无法推出抵达。模型假定单键原子提交、固定身份绑定、可信认证和跨重启保存持久事实。既有授权的投递前恢复、全量版本 CAS、跨服务认证及事项最终业务成功仍需各自核验。

**本地故障观测。** 两次实验均在 B 发送端只留下 `attempt_planned → delivery_started`，没有返回 ACK。合成接收者在 SQLite 提交前或提交后被实际 SIGKILL，发送端随后也被 SIGKILL。新进程打开数据库分别读到 0 和 1 条记录。后一情景直接向 inbox 重放原信封仍只有 1 条；改载荷并保留七元组时触发冲突。两次读取之间以及这两项再检查期间，发送方账本字节保持不变。进程强杀没有验证整机掉电。实验未访问真实 Router、接收服务或生产环境。

**机器对照。** `beforeCommitWitness` 与 `afterCommitWitness` 各证明一条从空状态出发、以同一键重启的合法轨迹。Lean 从各自的终态计算 `[WAL, sends, commits, ACK]`。复验器独立从发送账本、Router 边界日志、重开后的 inbox 和 ACK 返回日志取值，逐字段比较，提交前为 `[true,1,0,false]`，提交后为 `[true,1,1,false]`。这里的 receive 代表已提交的收件事实；提交前已到达消费者的消息仍未建立 custody。额外的正常 ACK 对照组实际返回了同键收件回执，观测为 `[true,1,1,true]`，检验返回日志确实能区分 ACK 的有无。

**历史证据。** B 收录的四份 adapter 回执绑定 `04e07015513e49334b87c479caac5664f4bd4d99`。WAL 后发送前崩溃最终观察到 0 次 Router 请求，发送后丢 ACK 观察到 1 次，二者均为 `needsReview / UNKNOWN`。WAL 前情景在之后通过原授权恢复路径时观察到 1 次。独立检查另将正常路径的 4 个历史事件按因果父节点串联。原产品 AC 仍为 `NOT_RUN`。

从任意目录执行本目录的 `python3.14 run.py --check`，指定脚本位置即可。依赖为含 B 的本地 Git 仓库、Lean 4.19.0、Node v25.6.1、Python 标准库 SQLite。可通过 `LEAN_419` 和 `RESPONSIBILITY_NODE` 指定二进制。运行只写临时目录，复核全部具名定理的公理及[固定回执](verification.json)。[模型](Responsibility.lean) · [复验入口](run.py)
