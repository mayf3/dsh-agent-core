# 通知截止时间从配置到落盘的对应

固定 DSH 源码为 `372d5896d130812ec265e7097b62c63f55d4c536`（B）。原合同 `docs/specs/NOTIFICATION_INGRESS_SERVICE_AUTH_AND_IDEMPOTENCY_V1.md:434–442` 的 C-IDM-010d/011 规定超时后返回并持久化 `outcome_unknown`，迟到结算只追加证据。默认期限为 300000 ms，可以覆盖。合同未规定覆盖值的上限。本目录说明 B 和 Node v25.6.1 已有的数值语义；超范围值未来应被拒绝还是分段等待，有待产品合同决定。

| 主张 | Lean 模型及证据 | B 与运行时对应 |
| --- | --- | --- |
| 对已被 JS 精确表示的正整数 n，1 ≤ n ≤ 2³¹−1 时归一化延时等于 n，n ≥ 2³¹ 时为 1。 | `faithful_iff` 给出充要条件，`early_threshold_witness` 给出溢出时已经跨过有效阈值、却尚未达到请求阈值的逻辑时刻。 | `packages/notification-ingress/src/auth.js:146,240–255` 校验正整数并保留请求值；`deliver-handler.js:24,170` 将其交给定时器。Node 二进制内置 `timers:115–118` 用 `_idleTimeout` 入队，`internal/timers:134,179–206` 将上界外的正数归一为 1。本次核对两个内置源码的哈希，并观察四个原生定时器的实际入队参数。 |
| 对任意非空有限回调序列，首次结算决定结果；后续任意有限事件保持该结果。 | `settled_retains_winner` 按事件序列归纳；`both_tie_orders` 分别证明截止先到和 Router 先到。 | `deliver-handler.js:15–40` 先到者设置 settled；Router 先到会取消计时器。截止先到时 `deliver-handler.js:45–53,94–110` 分别记录迟到证据及未知结果。`idempotency.js:251–267,284–297` 保护终态并追加迟到事件。 |

[Lean 模型与全部公理输出点](Deadline.lean) · [固定源码核验与三项变异](run.py) · [原生计时器与受控顺序适配器](observe.mjs)

四个输入 1、300000、2147483647、2147483648 的原生有效延时依次为 1、300000、2147483647、1 ms。对每个输入，各自令 Router 接受、以 `AGENT_NOT_FOUND` 拒绝、以普通错误拒绝，再分别触发两种回调先后，共 24 组。每组经过真实配置加载、handler、写盘、同键重放与重开读取；对比结果类别、未知来源、HTTP 响应描述符状态及迟到事件数。闸门只控制回调先后，鉴权服务和 Router 使用本地替身。同一逻辑时刻的两个就绪事件可按任一顺序处理；不预设哪个先得到 Node 调度。基于真实原生计时器的既有默认/溢出 handler 对照另行逐字节复跑。[既有回执](../../repository-foundations-20261202/notification-deadline/observation.json)

模型以首次回调及写盘成功为条件；没有回调时不提供完成保证。实际墙钟响应时间、操作系统调度、JSON 对超大整数的舍入、磁盘故障和业务投递留在证明边界外。观测的状态码来自单个 Router 错误代码和一个普通错误样本。Lean 原语对输入和结果的数学证明、原生源码读证、有限的真实实现对照各有其范围。

在仓根可执行以下命令，从其他目录使用脚本绝对路径即可。运行器要求本地 Git 对象、Python 3.14、Lean 4.19.0 和 Node v25.6.1。可用 `LEAN_419`、`NODE_2561` 指定二进制。所有变异与文件存储都位于本次临时目录。

```sh
python3.14 docs/evidence/formal-continuation-20261203/deadline/run.py --check
```

[稳定回执，包括内核公理、固定对象与差分结果](verification.json)
