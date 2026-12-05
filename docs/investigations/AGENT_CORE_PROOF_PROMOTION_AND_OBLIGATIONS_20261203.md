---
investigation_id: AGENT_CORE_PROOF_PROMOTION_AND_OBLIGATIONS_20261203
status: proposed
date: 2026-12-03
implementation_authority: false
---

# 恢复证明的跨仓归属与下一批证明义务

DSH 的实现坐标为 `372d5896d130812ec265e7097b62c63f55d4c536`。本地证据提交 `4c42d07804a3f417b9ea82486130b0ba8760b201` 保存了此前 39 条具名定理、测试输入和逐项回执。该提交在独立工作树完整复验通过。三仓使用的是本地 Git 对象。[39 条定理的综合回执](../evidence/formal-continuation-20261203/verification.json)

## 三个仓库各自保存什么

| 仓库 | 本轮归入的内容 | 适用边界 |
| --- | --- | --- |
| agent-development-governance | 审查“这项决定可以依据哪些观测”，并核对需求选定的命题、独立版本、编译声明和证据边。用错误绑定和同观测异事实的例子检验该方法。 | 这是治理源仓的评审指导和可执行案例。新增强制分发门禁需要另行接受并由消费仓采用。 |
| primitives | 复用已有的观测分解定理 `fiberConstant_iff_factorsThrough`。加入可靠判读器在冲突时须弃答的定理，以及区分无样本、有一致答案、样本冲突的可执行有限判读器。 | 对观测相同的状态，有限判读结果的可靠性需要一个连接全部可能状态的论证。覆盖对应观测的全部候选是一种充分条件。缺样本和已有反例都可能表现为无法给答案，后续要补的证据不同。 |
| dsh-agent-core | 保留通知计时、W2/W3 强杀、工作流 handle、投递前栅栏和原业务验收的实现映射。用真实消费者模型导入共享 Lean 模块，并保留一项新的持久化反例。 | Node 数值上限、通知 JSON 格式、七元组身份和六项交接资格都受 DSH 或对应外部服务合同约束。DSH 原实现的 `primitives-pin.json` 仍以该实现版本为准。 |

治理仓案例位于本地提交 `0b5af1829c8d56f42641a5ac2d2446a33a88cb57` 的 `docs/rationale/model-guided-development/DSH_AGENT_CORE_EVIDENCE_CASES_20261203.md`。原语仓本地提交为 `a85d641a112a5de413fb7a28d7ba351835d1955f`，父版本为 `af16dfa46b4cd6b5a028416ba194c6aeaa5e8fa8`。共享实现及定理位于 `meta/lean/PrimitiveCore/Abstraction.lean`、`meta/lean/PrimitiveCore/FiniteObservation.lean`。原语仓收录了 12 条新增具名定理，官方全仓内核回执共 183 条。DSH 的 6 条消费者定理单独核验，使用上述新提交。原 CORE-1 实验使用的共享原语仍固定在 `4c96b8c3e1d9494941d1737d4f86106d1037377b`。

在 DSH 的研究入口，只有 W2 时，枚举器算出 `known false`。把实际也可发生的 W3 加回去，两者的持久阶段相同，答案变为 `conflict`。再加入同键、可信的 Router 入口计数，两个样例分别得到 `known false` 和 `known true`。这多出的字段能回答“是否调用”。消费者是否持久接纳以及原业务是否完成，需要各自的读回。实验证据同时校验了不匹配的另一个真定理无法满足调用方的 Lean 类型。[共享定理的 DSH 调用点](../evidence/recovery-observation-consumption-20261203/ConsumeObservation.lean) · [跨仓读回](../evidence/recovery-observation-consumption-20261203/receipt.json)

## 依赖顺序与验收

| 优先级及负责方 | 待证命题与依赖 | 可判定的验收结果 |
| --- | --- | --- |
| P0 · DSH notification-ingress，磁盘编码与恢复 | 对合同允许的键和合法记录，每次成功发布的文件都能完整解析，重开后保留精确键与合法恢复状态。建模拟写入字节、截断、替换、同步及故障点。B 的该命题已有具体反例。 | 直接在 `idempotency-persistence.js:93–109` 的真实存取器上覆盖 ASCII、普通中文、补充平面字符、转义、多个键，以及替换／同步失败。证明字节长度和序列化相符，另行说明文件系统保证与未能确认的持久性。 |
| P0 · DSH workflow-execution，三条发送入口 | 对同一次尝试的任一执行前缀，每次 Router 调用都有唯一、先行、同键的持久 WAL；栅栏生效以后不得按同一尝试盲重发。需要把实际动作投影为共享模型的合法一步或不改变抽象状态的一步。 | 同时覆盖正常发送 `engine.js:105`、Owner 恢复 `owner-assistance-resume-engine.js:177`、自动／人工恢复 `recovery/operation.js:179`。逐入口比较追加失败、提交后崩溃、并发、丢 ACK；临时删掉任一入口的栅栏应使验证失败。 |
| P0 · DSH ledger / 恢复写入者，跨代隔离 | 新一代合法创建后，旧代读回、授权或延迟写入不能改变当前代的投影。单键状态机已给出每键安全，物理写入的锁、身份重验和比较并交换仍需映射。 | 对 `ledger-admission.js`、`ledger-records.js` 和 `owner-assistance-resume-ledger.js` 建模两个进程的先后次序。失效前驱的写入被拒，合法的下一代可以启动。复用 B 的 `test/observation-cas` 原用例做实现对照。 |
| P0 · DSH 与实际接收服务，责任移交 | 在交接提交的那个版本，合法接收方、同意图读回、精确接纳、下一消费者、有效答复和持久下一触发均成立。已有模型消费这六个判定，真实身份、时效和证据发行者仍是前提。 | 读回后到提交前撤权、过期、换代或回错键，提交方均保留责任。对端真实事务中有同键记录且条件持续有效时能交接。分开记录业务验收的权威读回。SQLite 夹具只覆盖收件、去重和冲突拒绝。[模型与已过用例](../evidence/formal-continuation-20261203/responsibility/README.md) |
| P1 · 调度器、DSH 与接收服务，恢复进展 | 对仍开放的义务，责任方和持久的下次触发始终可定位。在故障最终消退、读回及本地交接获得弱公平服务时，最终可完成交接。已有条件活性定理，待证的是实际消费链如何实现其前提。 | 中断后自动重新发现，健康项不会被持续失败项饿死。用无投递或不公平的无限轨迹检验去掉前提的反命题。有限运行轨迹用于对照，不能建立未来无限调度公平性。 |
| P1 · 通知合同 Owner 与 DSH，预算数值域 | 先选定超范围预算的合同语义，再证明配置解析、整数表示、定时器、迟到结算的组合。 | 补充 2⁵³ 附近的表示误差、两种回调顺序和宿主阻塞的边界。在缺少调度延迟界时只报告有效延时。[计时对照](../evidence/formal-continuation-20261203/deadline/README.md) |
| P1 · 证据图维护者与 DSH 消费方 | 同一条需求须追到指定命题、实际独立检出、完整编译记录和全部必需边。判断是否漏采整段事件，还需图外证据。 | 复用七种错误绑定。引入独立序号或水位来源后，移除一段内部仍自洽的事件，消费者也应报告缺口。[图负控](../evidence/formal-continuation-20261203/core1/README.md) |
| P1 · owner-guard，互斥的实现前提 | 对同一 home，同时获准持有写权限的活进程至多一个。B 的 `packages/owner-guard/src/index.js:63–83` 在读取持有者、判定 PID 与清理旧锁之间有多个步骤，文件身份与进程身份都需要建模。 | 先用两个并发申请者构造旧持有者退出、锁文件更换与迟到清理的调度。核对真实所有者与文件身份，验证无法删除新持有者的锁。本项为源码识别的待证问题。 |

**先修正存储前提。** 在固定 B、Node 25.6.1 和新临时目录中，两个合法请求的预留都成功。ASCII 键 `notice01` 的 JSON 是 394 字节，落盘 394 字节，重开后同键按合同进入 `outcome_unknown`。中文键 `例行通知` 的 JSON 是 402 个 UTF-8 字节，JS 字符串长度为 386 个 UTF-16 码元。最终文件只有 386 字节，JSON 尾部缺少 16 字节，重开返回 `IDEMPOTENCY_STORE_CORRUPT`。实现先按 UTF-8 写再以 `serialized.length` 截断。这次观察推翻“每个预留成功的合法键都可以重载”的实现前提，抽象状态机的内核证明依旧成立。实际试验没有调用 Router，也没有模拟整机掉电。[离线回执](../evidence/recovery-observation-consumption-20261203/storage/verification.json) · [原始存取入口的复验](../evidence/recovery-observation-consumption-20261203/storage/run.mjs)

上述队列按真实反例、出错后果和证明之间的依赖排序。它列出本次复核的关键义务，全仓其他包仍需按各自合同建立正常、失败、并发、恢复的覆盖分母。CORE-1 在固定 B 的原证据图仍为定理 0/1、产品 AC 0/3，上轮研究图为定理 1/1、产品 AC 0/3。[原图与研究图的同版本对照](../evidence/formal-continuation-20261203/core1/receipt.json)

## 本地重跑

在本报告所在的 DSH 检出中，使用含上述提交的原语对象库运行以下命令。第一条命令在临时检出重新审计 `PrimitiveCore`、复跑 DSH 观测、编译调用方和错误定理负控。第二条只读固定 Git 源码，在临时文件中对照两个请求标识。本机 Node v25.6.1 在 /usr/local/bin/node，其他机器可将 NODE_2561 指向同版二进制。核对结果以随仓归档的回执为准。

```sh
python3.14 docs/evidence/recovery-observation-consumption-20261203/run.py --primitives ../primitives
"${NODE_2561:-/usr/local/bin/node}" docs/evidence/recovery-observation-consumption-20261203/storage/run.mjs --check
```
