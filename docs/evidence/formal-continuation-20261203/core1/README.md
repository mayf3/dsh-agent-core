# CORE-1 投递栅栏的定理消费记录

DSH 在固定提交 `372d5896d130812ec265e7097b62c63f55d4c536` 通过 `evidence/core1-wal-fence/primitives-pin.json` 选取 `primitives@4c96b8c3e1d9494941d1737d4f86106d1037377b`。完整九步链生成 71 份被摘要绑定的工件。原图的测试覆盖 3/3、轨迹 1/1、探针 3/3、具名定理 0/1。将投递栅栏的一个模型性质绑定到实际内核回执后，研究图的定理变为 1/1。原图与研究图的产品验收均为 0/3。分母 1 指本次选中的一个定理。[逐项回执](receipt.json)

## 需求、状态与定理

| 层次 | 绑定及边界 |
| --- | --- |
| 需求 | 消费者 `CORE1.REQ.WAL` 引用 PPR2 §698–702，原文要求同一 attempt 的持久化 `delivery_started` 先于首次 Router 投递，并保持单次性。B 的 `CORE1-MAPPING.md:9–11` 写明追加失败必须阻止投递。 |
| 模型 | `AgentWorkflow.ExecutionRecovery.Attempt` 由 identity、phase、deliveryStarted 布尔栅栏组成。两个接纳 `beginDelivery` 的 `Step` 构造器均以旧栅栏为 false 作前提，并把新栅栏置为 true。|
| 定理 | 对任意前态 `a`、后态 `b`，`Step a .beginDelivery b → a.deliveryStarted = false`。完整符号 `AgentWorkflow.ExecutionRecovery.begin_delivery_requires_clear_fence`，见钉扎原语 `domains/agent-workflow/lean/AgentWorkflow/ExecutionRecovery.lean:96`。fresh 内核回执的具名声明审计与编译环境审计均记录传递公理 `[propext]`。|
| 实现 | B 的 `packages/workflow-execution/src/engine.js:105–106` 先调用 `recordDeliveryStarted()`，后调用 `deliverRun()`。本次聚焦套件及原链负控在临时检出运行。把实际 WAL、崩溃恢复和所有 Router 路径精化到 `Step` 尚无全称证明。掉电持久性及实际业务验收另需对应环境证据。 |

研究图在 B 的完整已解析映射中，将原来指向判定表来源记录的 THM 和声明为 UNKNOWN 的 LEAN 两个占位节点替换为具名定理与新内核回执。另加独立的上游 MODEL、PROP，并保持现有实现测试所绑定的消费者 MODEL。记录的有向路径为 `CORE1.REQ.WAL → MODEL → PROP → THM`，内核回执同时指向 THM 和 MODEL。箭头表达此局部性质对需求的支持。它本身只给出一次抽象投递转移的前置条件。

## 反例

| 变更 | 原生图的实际结果 | 针对这一需求的结论 |
| --- | --- | --- |
| 正确绑定 | 定理、性质和内核证据各 1/1 | 接受选定的栅栏前置条件 |
| 改成不存在的符号、改声明摘要、只改定理版本 | 三次分别给出符号不存在、源码摘要不符、坐标版本不符，定理均回到 0/1 | 三次均拒绝 |
| 删除内核回执的该条编译声明，仍保留同名公理清单，并重算载荷摘要 | 失去具名编译审计证据，定理回到 0/1 | 同时核对实际生成的内核回执摘要，拒绝 |
| 改为同模块内另一个已经审计的身份保持定理 | 能找到此定理，原生图定理仍为 1/1 | 读取已生成图的完整符号并与所选栅栏命题比较，拒绝 |
| 将人工投影中的所有上游修订一致改写为消费者 B | 图的坐标内部一致，原生图定理仍为 1/1 | 原生回执没有 `repository_head_at_run`；补核实际 kernel 检出 HEAD 及所选 Git 原件，拒绝 |
| 移除 PROP 到 THM 的边 | 定理仍为 1/1，性质为 0/1，原生 validate 退出 0 | 核对从原需求到内核的实际边，拒绝 |

此处“核对”建立在已评审的需求到定理选择、可信本地 Git 对象、固定版本的图工具及 Lean 内核上。它能发现指定映射的变异；选择栅栏前置条件是否足以回答另一个产品命题，仍需评审其语义。所有实验中原有测试、轨迹、探针和产品验收的覆盖计数均与基线相符。

## 复跑

需要本地 DSH 和 primitives 两份 Git 对象库、Lean 4.19.0 的 elan 工具链、Node 26.7.0、Bash 和 Python 3.14。原消费链包含本机临时进程、子进程重启测试和回环地址测试服务。运行位置可任意。下例从 DSH 仓根引用入口。

```sh
python3.14 docs/evidence/formal-continuation-20261203/core1/run.py
```

若 primitives 位于其他目录，可传 `--primitives /path/to/primitives`。入口建立两个临时检出，实际执行上游 `tools/verify_lean.py --domain agent-workflow`、消费者 `run-chain.sh` 和原生 `evidence_graph.py validate`。恢复基线时复核本次链内工件的所有 71 个摘要，重建图的各项覆盖须等于原始链。内核回执包含工具链平台标识，归档的逐字节复验环境是 macOS arm64。每次新运行均生成本次瞬时原始回执，核对后临时目录自动释放；归档保存全部原生 Lean JSON 及消费实验的稳定摘要。

[可复跑入口](run.py) · [原生 Lean 回执，gzip](lean-verification.json.gz) · [稳定实验结果](receipt.json)
