# Workflow Trace · 从实例 ID 复核续办、重试和工具结果

**在本次已登记的双 Agent 隔离工作流中，获准的机器读端只传实例 ID，就能取得所有应用层原件。** 最终配对有 18 次实栈记录。7 次完整交付，每次独立签收两遍，10 次故障验证均无完整签收，意外中断 1 次。未完成的执行和中断的交付分开计数。普通身份不能凭 ID 读取他人的会话。没有为历史实例、任意工作流、生产环境或容量基准签发通过结论。

本记录补充[首次实栈报告](WORKFLOW_TRACE_WTI1_ISOLATED_ACCEPTANCE_20261226.md)，按新版本重新取证。它不改变产品、授权或部署约束。

- [查询与复现](../../examples/workflow-trace/README.md) · [获准的发起端](../../packages/broker/src/capabilities/workflow/trace.js) · [受管读端](../../packages/execution-history/src/workflow-trace-consumer/managed.js) · [受管接收器的原件迭代方法](../../packages/execution-history/src/workflow-trace-reader/bundle.js)
- [程序规范](../specs/AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1.md) · [Core 实施规范](../specs/AGENT_CORE_WORKFLOW_TRACE_IMPLEMENTATION_V1.md) · [交换约定](../contracts/workflow-trace-v1/WIRE.md) · [既有数据调查](../investigations/WORKFLOW_TRACE_COVERAGE_20261226.md)
- [逐行清单与版本](workflow-trace-wti1/retry-index.json) · [实栈脱敏输出](workflow-trace-wti1/retry-observations.ndjson) · [时间窗、启动前拒绝和容量观察](workflow-trace-wti1/components.json)

## 一、一个有三种重试的实例

```js
const { coverage, finished } = await workflowTrace.read({ workflowInstanceId })
if (!coverage.complete) throw new Error('incomplete workflow trace')
```

应用预先安装获准的机器客户、目标实例和受管接收器。调用者收到核验结论与完成回执。接收器内部按 `view.execution()` 读取执行事件，按 `view.sessions()`、`history()`、`attempts()` 逐场读取含单个头部的原始 JSONL，按 `modelAttempts()` 和 `toolCalls()` 读取请求、应答、工具参数、RPC 输入输出、返回值、模型所见内容和 `transports()`。工具失败后的物理重发也各有实际请求和响应。禁止调用方传入任意处理函数、目标、另一主体或导出路径。认证头、凭据和模型未暴露的内部状态在采集域外。

在受管 Debug 程序中，本次交付的本地 `workflowTrace` 单独绑定到已验证的包。可以从业务提交追到其完整会话。以下代码在接收器的有效期内使用，不能在发起端展开回执。

```js
const view = workflowTrace.read({ workflowInstanceId })
for (const { submissionId } of view.submissions()) {
  const step = view.submission(submissionId)
  for (const bytes of step.session.history()) { /* 原始会话 */ }
  for (const attempt of step.session.attempts()) {
    for (const request of attempt.modelAttempts()) { /* 包含失败请求 */ }
    for (const call of attempt.toolCalls()) {
      for (const bytes of call.input()) { /* 本次 RPC 的输入 */ }
      for (const bytes of call.output()) { /* 本次 RPC 的输出 */ }
      for (const send of call.transports()) { /* 每次下游发送 */ }
    }
  }
}
```

[反查方法](../../packages/execution-history/src/workflow-trace-consumer/submissions.js)用原生提交、事件、决定与启动标识逐件连接到实际工具发送。按发起 Visit 和代次连到原请求、意图、全部计划、轮次及其模型请求。`step.model` 定位真正发起该工具的模型响应，`step.following` 定位收到工具结果的请求。即使两个会话使用同名的工具调用标识，也不能仅按该标识拼接。见[错配与跨会话测试](../../packages/execution-history/test/workflow-trace-reader/submissions.test.js)。

下表只用最终合并版 `cvm / continuation-transport`。每次执行均有独立的 attempt、消息及轮次身份。两次 503 为隔离模型代理注入的请求失败。第一位 Agent 首轮没有调用工具。

| 参与方 | Visit 内代次 | 物理模型请求状态，按发生次序 | 工具与下游 | 结果 |
|---|---:|---|---|---|
| 第一位 Agent | 1 | 503 → 200 | 0 次 | 完成文本回复，未提交。账本保留该轮 |
| 第一位 Agent | 2 | 503 → 200 → 200 | 1 次工具。预查 404，提交 401 → 200 | 沿用原生 main，提交一次，读取工具结果 |
| 第二位 Agent | 1 | 200 → 200 | 1 次工具。预查 404，提交 200 | 独立 main，提交一次，读取工具结果 |

**OBS-WTI-RETRY-01**　[核对续办](../../examples/workflow-trace/continuation.mjs)时，WEC 先记录 `run_ended_no_submission`。等待 60136 毫秒后，同一 Visit 再核对仍无新业务事件或提交，判为 `stale_no_progress`。两次检查点不同，原始账本前缀不变，原会话首轮仍在。新代有自己的计划和身份。全案 15 项 WEC 原始账本记录。单独的默认续办用例实等 60148 毫秒。快速续办和带缺页的续办用例设置 1,500 毫秒，不能借作默认等待证据。

**OBS-WTI-RETRY-02**　[核对物理调用](../../examples/workflow-trace/transport.mjs)时，预查 404 表示未命中相应义务。首个 POST 的 401 由隔离 Svc 在原身份检查后、业务命令入账前合成。Broker 使用原策略重新取票并重发。首发与重发使用同一操作、相同原始输入和幂等键，各自有不同的启动与调用身份，后者明确指向前者。实际工具共两次，底层四个操作、五次发送。Svc 全案 32 次调用、3 个工作流事件、2 个提交、8 次 outbox 投递。仅工具下游的五次发送属于上述操作计数。没有用真实客户凭据过期来触发拒绝。

**OBS-WTI-RETRY-03**　[接收验证](../../packages/execution-history/src/workflow-trace-reader/recipient.js)逐件消费原字节并核对签名、链和关联。Core 的 155 个事件、Harness 的 348 个原生成员和 Svc 的 5 个分区均与各自清册相符。Svc 分区展开为 134 个成员。三方合计 637 个成员、697 条边、37 次交接、606 个正文对象、314071 字节，两个会话合计 271 行。缺失、多出、冲突各为零。两次交付的内容身份一致，交付身份和回执不同。共核验 1058 帧审计记录。

### 机器怎样判断是否取全

**OBS-WTI-RETRY-06**　最后两个组按 [CTR-WTI-011](../specs/AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1.md#ctr-wti-011--完备性与准确性的机器判定) 核验 `requestedView=FULL`、`profile=PROTECTED`、`denominatorKnown=true`、`attribution=EXACT`。上述实例比对 8 个分区、41 个正文组、69 项来源义务。每次交接有发送方记录，Svc 还要单独核验本方收到的调用。实际交接次数与三方义务合计分别计算。办理结果只引用 Svc 第 3 个事件和工作流版本 3。每一组的引用及摘要只在受管接收器内验证，公开记录保留计数。

[来源与接收器核算](../../packages/execution-history/src/workflow-trace-consumer/accounting.js)依赖原有入口清册、原生会话、逐边检查和封印。核对每个有序分区、全部正文引用、交接义务与关联边。受管接收器通过 `view.evidence()` 重算每个集合的摘要。带有未知项、缺原件或未结项的包不得走这条路径。清单内交付仍为待验。只有[最终检查](../../packages/execution-history/src/workflow-trace-consumer/verdict.js)核对本次签名、页数、时限、审计前后权限及受管端可用性后，发起方才能得到 `complete=true`。

此前各组实际进行了归因核验，但字段写作 `attribution=VERIFIED`，且没有显式分母标记。保留旧回执原文。下文各组的“完整”按该版实测返回值统计。只有 `cva/cvm` 具有这次修正的判据，其他组不能作为通过新版机器判据的证据。

## 二、观察坐标

`cvm` 中达到场景预期的实例起止范围为 2026-12-26T07:15:19.373Z 至 2026-12-26T07:32:34.544Z，均为 UTC。四个来源使用以下固定检出。源码树相同的候选与合并提交仍分别启动、分别计数。

| 仓库 | 合并提交 | Git 树 |
|---|---|---|
| core | `32f9ea60eee84d71e5eacfead0b13e146c44981b` | `482cc3e733040fbf6b4305d5adfaae2c0286d2c6` |
| auth | `dc25846d9093e848b664707a1a21109fa96759f9` | `3d954cfa6ceb8d22bcde32e704d41fedc0128688` |
| svc | `70c5afee41e5f4144ebff4def92a4cfd4e1e1542` | `8d8dbb162ef67b254e699a3a931f614ef32aaf7f` |
| harness | `e502ae9f14ec5855cf3bf50eae7619a98a2e5d7a` | `ecda1cbd52857514f515ec1bc5a8d295fd768f2c` |

| 输入 | 本轮实测值，摘要为 SHA-256 |
|---|---|
| authContractDigest | `ac2bc8c45ef4ef01eaa319da139133ef2ce7e1f503c931c43243eb4a6db3bd9d` |
| svcDigest | `62b05fc8050ee0f8b6f1b50bb7c07e01191834bcc84d21d2bdfb2c3d5405727a` |
| modelRuntime | `98a87a22a77f58696a5dc416f10b828d161fc01bdac5298bc0d4e6227f1d710c` |
| weights | `5ee4f07cdb9beadbbb293e85803c569b01bd37ed059d2715faa7bb405f31caa6` |
| harnessBuild | `3a6e97a454eb85f48130b330f1011e08f7cac1cbbdda482e583c4e9495e3ead6` |
| policyVersion | `1` |

**OBS-WTI-RETRY-04**　每轮使用独立临时数据库、目录、密钥和新的合成工作流。实际进程包含 Auth 的隔离 OAuth/JWKS 和独立身份目录、Svc Axum 及 PostgreSQL 16、Core WEC、Router、Broker、Harness 私有 CLI、llama.cpp 10210 与本地 Qwen2.5 3B GGUF、独立受管接收器。Forum 与 KICK 终点为隔离的 HTTPS 接收端，证明到达该端并收到 ACK。试验没有连接生产业务、读取真实会话或追认站外效果。清理后的临时身份和原件不再可用。

## 三、最终合并版的实际交付

表中请求数按物理模型调用计，斜线后为其中的重试数。发送数只含工具下游。正文页数为每次完整消费的页数。时延直接取自每轮输出，单位为毫秒，目录预览本身始终为待核验。实例列为合成标识承诺的前 12 位，全值见逐行记录。

| 场景 | 实例摘要 | 执行 | 请求 / 重试 | 发送 | 原生日志行 | 对象 | 字节 | 页 | 目录 | 两次读取 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| no-retry | 96c73336dfab | 2 | 4 / 0 | 4 | 129 + 276 | 668 | 321248 | 19 | 2232 | 10299 / 10319 |
| joint | e5182b38adce | 2 | 5 / 1 | 4 | 130 + 129 | 526 | 266286 | 19 | 1745 | 8040 / 8225 |
| all-retries | 9ab641c6479d | 2 | 8 / 4 | 4 | 132 + 134 | 551 | 281778 | 19 | 2203 | 11323 / 10407 |
| continuation-fast | b584d5826de9 | 3 | 7 / 2 | 4 | 148 + 271 | 752 | 373598 | 22 | 2982 | 15273 / 12735 |
| continuation | fdcde6b23935 | 3 | 7 / 2 | 4 | 146 + 317 | 796 | 390644 | 22 | 2167 | 9800 / 10034 |
| transport | f37ccf81d8e5 | 2 | 5 / 1 | 5 | 130 + 131 | 532 | 267682 | 19 | 1695 | 8470 / 8264 |
| continuation-transport | 7f25c8f996cc | 3 | 7 / 2 | 5 | 145 + 126 | 606 | 314071 | 22 | 2109 | 10312 / 9934 |

每个正例的预览都未提前判为完整。两次读取均验证 `sourceOK && viewOK && complete`、`FULL`、`FINAL`、义务已结、差集空、旧句柄失效、独立签收以及撤权后拒绝新读。失效的句柄不能作为重新取得原文的依据。8 个不允许的选择器输入均被拒绝。每个正例的两次交付均分别反查到 2 条办理提交。

## 四、有意制造的失败

| 最终版场景 | 观察 | 结论 |
|---|---|---|
| `lost`、`corrupt` | 分别交付 18/19 和 1/19 页，逐项验证 12 种差异 | 原文少页或字节不符，零完整回执 |
| `transport-lost` | 18/19 页，17 种差异 | 工具操作成功不能代替实际交付 |
| `continuation-lost` | 21/22 页，19 种差异 | 保留首轮及续办分母 |
| `continuation-transport-lost` | 21/22 页，24 种差异 | 末页未交付，即使带有重试的流转已经提交也不签收 |
| `source-exit`、`receiver-exit` | 分别为 `INTERRUPTED`、`NOT_FOUND_OR_DENIED` | 只到预览。进程丢失不能沿用旧证明 |
| `cutoff` | 已交付 3 个消息，下一次放行中止 | `INTERRUPTED`，停发、移除许可、重新申请被拒均有记录 |
| `exhausted` | 首轮 503、503，1 个计划，工具为零 | `OUTCOME_UNKNOWN`，1 个未决项，不签收 |
| `after-commit` | 两次业务流转已提交，末次模型步骤连续失败，复核业务状态未变 | `OUTCOME_UNKNOWN`，1 个未决项，不重发业务，不签收 |

**OBS-WTI-RETRY-05**　差异数取自[差异注入检查](../../examples/workflow-trace/drills.mjs)，表示场景内执行的检查数，多个场景共享检查。重复的相同请求只接纳一次。未签收的场景不得推断“从未发送”或“已成功撤销”。除专门的 cutoff 外，上表非完整样本的撤权字段均为 `UNCONFIRMED`。失败处置保留原始未决语义。

## 五、全部试验及意外中断

`cta/ctm` 为续办候选及其合并版，`tra/trm` 为工具重试候选及其合并版，`epa/epm` 为签发时间修复的候选及合并版，`sda/sdm` 为受管单 ID 读取和提交反查的候选及合并版，`cva/cvm` 为覆盖判据修正的候选及合并版。固定 Auth 提交 `dc25846d9093e848b664707a1a21109fa96759f9`。每行有独立来源和制品，不能把较早版本的样本并入最后一组。达到预期包括预期拒绝，只有“完整”列表示有完整签收。

| 组别 | Core | Harness | Svc | 实测 | 达到预期 | 意外中断 | 完整 | 完整回执 |
|---|---|---|---|---:|---:|---:|---:|---:|
| cta | c2f434815816 | e006e6ba78a9 | 9ae1b7a333b6 | 4 | 4 | 0 | 3 | 6 |
| ctm | 646a47a15690 | e006e6ba78a9 | 9ae1b7a333b6 | 14 | 13 | 1 | 5 | 10 |
| tra | 8a133593bd7f | e006e6ba78a9 | 70c5afee41e5 | 6 | 5 | 1 | 3 | 6 |
| trm | b157da6bb669 | e006e6ba78a9 | 70c5afee41e5 | 18 | 17 | 1 | 7 | 14 |
| epa | 432431da7453 | 29f45b4c8dae | 70c5afee41e5 | 5 | 5 | 0 | 3 | 6 |
| epm | deeb3d4f349d | e502ae9f14ec | 70c5afee41e5 | 17 | 17 | 0 | 7 | 14 |
| sda | 9e0679d8958a | e502ae9f14ec | 70c5afee41e5 | 8 | 8 | 0 | 4 | 8 |
| sdm | a364d90b6f40 | e502ae9f14ec | 70c5afee41e5 | 17 | 17 | 0 | 7 | 14 |
| cva | b48412b8b2df | e502ae9f14ec | 70c5afee41e5 | 8 | 8 | 0 | 4 | 8 |
| cvm | 32f9ea60eee8 | e502ae9f14ec | 70c5afee41e5 | 18 | 17 | 1 | 7 | 14 |
| 全部 | — | — | — | 115 | 111 | 4 | 50 | 100 |

累计 115 次中有 61 次如期拒绝完整交付。下列意外停止均保留原记录，不补签。补测均新建实例，无一重放旧案。行号从 1 开始。

| 行号 | 组别 | 场景 | 阶段 | 中止原因 | 隔离模型对端的观察 |
|---:|---|---|---|---|---|
| 16 | ctm | continuation | execution-POLL-1 | INTERRUPTED | FAULT_503, TEXT_BEFORE_TOOL, FAULT_503, MISMATCH |
| 23 | tra | joint | execution-POLL-0 | INTERRUPTED | FAULT_503, MISMATCH_INSTANCE |
| 37 | trm | transport | execution-POLL-1 | SNAPSHOT_EXPIRED | FAULT_503, MATCH, FINAL_TEXT, MATCH |
| 106 | cvm | corrupt | execution-POLL-1 | INTERRUPTED | FAULT_503, MATCH, FINAL_TEXT, MISMATCH_TRANSITION |

- `ctm` 的第二次执行出现模型动作不匹配。当时的诊断没有记录哪一个字段不同，不能推断副作用。另一个实例上通过默认续办测试。
- `tra` 的普通场景发现模型返回的实例不符。未封口前缀有 1 个计划、1 条提示、1 个未决项，观察到的工具、工具发送与流转计数均为零。
- `trm` 第二位 Agent 交接时遇到时间窗拒绝。未封口前缀有 2 个计划、2 条提示、1 个工具、3 次工具下游发送和 1 个未决项。原运行未记录签发时间戳，无法确定此次拒绝的唯一原因。
- `cvm` 的首个损坏场景在注入故障前中止。隔离模型第二位 Agent 返回的流转定义与下发要求不符。未封口前缀有 2 个计划、2 条提示、1 个工具、2 次工具下游发送、1 次流转和 1 个未决项。另起实例到达预定损坏检查并如期拒绝交付。

### 单独核实时间窗

**OBS-WTI-CLOCK-01**　旧 Harness 先取签发时刻，第二次读取时钟再加 60,000 毫秒计算截止时刻。用旧表达式独立重现两次读取相隔 1、5、100 毫秒时，区间长分别为 60,001、60,005、60,100 毫秒，原 Core 校验器全部拒绝。修复后的签发端用同次读数推导截止时刻，并取安装许可过期与 60 秒的较早值。组件试验对旧版、候选和合并版各测试 7 组，生效区间分别通过 4、7、7 组，全部在精确到期时拒绝。组件复核固定 Core 在 `trm`，时间校验源码与最终版相同。该试验独立于上面的实栈拒绝。

另有 5 次在旧 Core 检出中配新 Harness 安装，模块路径不同，在 `preflight.mjs` 的安装校验就被拒绝。全部为 `NOT_STARTED`，未创建实例，另记在组件清单，未计入任一组实栈结果。新配对仅替换受审版本引用和构建说明，未放宽校验条件。

### 容量反例

**OBS-WTI-CAPACITY-01**　在 `trm` 的 Node 26.7.0 上给[对象校验器](../../packages/execution-history/src/workflow-trace-reader/content.js)输入 1 GiB 合成字节，分 4,096 块，每块 256 KiB。逐块与全对象摘要验证通过。再用同样的字节和源页格式通过[暂存层](../../packages/execution-history/src/workflow-trace-reader/pages.js)，按现有 512 MiB 编码预算写入。已验证 1,534 页，编码 536,734,749 字节，读回原文前缀 402,128,896 字节。第 1,535 页需要 349,894 字节，暂存层返回 `RESOURCE_LIMIT`。Python 独立重算完整与前缀摘要，6 种负例均被拒绝。此处为组件观察，没有运行授权交付或签收。对外中断码须以实际 API 所见为准。

在 `sdm` 和 `cvm` 上分别重新执行相同的组件测量并独立校验，完整对象、读回前缀、停止页和限额均与 `trm` 相同。[读取端](../../packages/execution-history/src/workflow-trace-reader/index.js)和[接收器](../../packages/execution-history/src/workflow-trace-reader/recipient.js)均保留限额。不能从这个对象校验结果推导出 1 GiB 的端到端交付。WTI-016 的并发、时延、吞吐和内存也未达成验收。

## 六、证据强度与复查

| Evidence | 目标与依据 | 可以支持的结论 | 尚不能支持的结论 |
|---|---|---|---|
| EVD-WTI-RETRY-01 | CTR-WTC-001、003..006。OBS-WTI-RETRY-01..04，最终版正例 | 从创建预留、Visit、intent、执行、会话、消息到工具发送和回执全代逐件核对 | 任意分支、混合主会话、子 Agent、共享根或所有供应商行为 |
| EVD-WTI-RETRY-02 | CTR-WTC-002、007..009、CTR-WTI-011。OBS-WTI-RETRY-03..06 与故障记录 | 指定不确定或不完整场景不会产生完整签收。独立权威确认的业务效果不被错误重放 | 任意断点恢复、所有调用方、所有存储故障或全局零误签率 |
| EVD-WTI-CLOCK-01 | CTR-WTC-001、003。OBS-WTI-CLOCK-01 与时间窗清单 | 单次取时和严格有效期可配对，过期仍拒绝 | 旧运行的唯一故障归因、跨机时钟一致性 |
| EVD-WTI-CAPACITY-01 | CTR-WTC-010、CTR-WTI-016。OBS-WTI-CAPACITY-01 | 特定打包方式在预算边界明确被拒绝 | 线上容量合格、保留删除与重启恢复完备 |

[逐行清单](workflow-trace-wti1/retry-index.json)给出原始输出、版本和制品的关联。每条 NDJSON 的 SHA-256 包含行尾 LF，整文件为 `64867b43e7f322c43a0bb78d9f32996df8c07436c1058f7689afc4b5ce69f05f`。可在仓库根目录复核文件与行记录。

```sh
python3 -I -B - <<'PY'
from pathlib import Path
from hashlib import sha256
import json
d = Path('docs/reports/workflow-trace-wti1')
m = json.loads((d / 'retry-index.json').read_text())
for file, expected in m['checksums'].items():
    assert sha256((d / file).read_bytes()).hexdigest() == expected
rows = (d / 'retry-observations.ndjson').read_bytes().splitlines(keepends=True)
assert len(rows) == len(m['rows']) == m['totals']['examined']
for i, (s, b) in enumerate(zip(m['rows'], rows), 1):
    doc = json.loads(b)
    assert s['row'] == i and sha256(b).hexdigest() == s['sha256']
    assert doc['versions'] == m['inputs'][s['series']]['sources']
    assert doc['scenario'] == s['scenario'] and doc['accepted'] == s['accepted']
print(m['outcomes']['cvm'])
PY
```

离线复核另对脱敏输出做 250 组改变输入的负控，覆盖省略早期中断、篡改代次、物理发送、撤权、签收、分母和旧版本归因字段等，全部被拒。单靠公开清单只能验证记录一致性，不能重新取得已销毁的身份或重新签收。复验正文需要在受控环境依上文固定版本启动新实例，按原生清册和对端独立观察重新比对，不能把本记录或被测索引当作预期值。

**放行范围**　通过的是列明的隔离验收路径。既有历史继续按来源能力标为 `BEST_EFFORT` 或未知。首次生产身份、Auth 切换、控制权、恢复演练和容量均需另行核实。未开生产读口，未以测试身份替代生产授权。
