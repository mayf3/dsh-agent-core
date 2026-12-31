# 用已有执行历史检查一次局部对照

在已有读取和二次分析授权的进程里，使用 [EH 结构化查询](../../docs/specs/AGENT_CORE_EXECUTION_HISTORY_QUERY_V1.md#41-查询坐标与结果形状) 返回的同一实例、同一 self 查看者的全部页。此示例不发起查询，无服务、文件或发送入口，未注册为工具。请勿将实测原件放入仓库。

```js
import { diagnose, evidenceDigest } from './diagnose.mjs'

const input = { workflowInstanceId, agentId, pages, trials, layer: 'WORKBENCH_OPERATION' }
const subject = evidenceDigest(input)
const finding = diagnose(input, review)
```

- `pages` 使用按游标排列的原始 `{ok:true,result}` 或直接的 `result` 数组。身份和实例来自调用方受信上下文。限定已终止或已走到终点的单链，明细、创建、逐次流转和未截断的提交须能对账。原始提交中的 `requirementSha256`、`artifactSha256` 分别关联本次要求和试验材料。模型及派工详情不从这些服务记录推断。
- `trials` 是四次独立采集的原始观察，顺序为拒绝、通过、拒绝、通过。具体形状见[合成单元测试](diagnose.test.mjs)。`task.input`、`task.demand`、`task.material`、`task.gate` 为四个固定摘要。模型、任务及环境的设置是同结构的标量字段树。两组只改变一个叶子，同组两次设置与有序操作结果一致。检查项全过，写入、网络、子进程均明确未发生。模型参与须另有每轮实际调用次数和独立复核的四份不同凭据摘要。
- `review` 由受信调用方从独立复核原件中核验并投影，含 `author`、`reviewer` 两个不同主体、`verdict: 'PASS'`、全真的 `checks` 和指向上述 `subject` 的 `evidenceSha256`。涉及模型调用还需 `checks.modelEvidence`。调用方必须先核对访问权、复核者身份、原始输入、提交与试验出处以及观察和操作结果的对应关系。摘要只能检查所给输入一致性，不能证明来源真实、采集次数、身份或权限。缺独审时应省略第二个参数，结果保留 `HOLD`。

`sourceStatus: 'SERVICE_SLICE'` 只说明上述记录内部一致。EH 报告保留 [BEST_EFFORT 边界](../../docs/specs/AGENT_CORE_WORKFLOW_TRACE_IMPLEMENTATION_V1.md#ctr-wtc-010--保管成本与兼容)。`CONTROLLED_COMPARISON` 只标出本次条件下最早出现差异的操作及变化的设置，供人复核。未观察因素、模型质量、业务交付和全程因果均未证。结果不授予执行、重派、恢复或改动权限。仅在原授权范围内使用受审的技术标签及结果。

根目录运行 `node --test examples/execution-history/diagnose.test.mjs`，无需安装依赖或启动服务。
