# Workflow 实例到会话的覆盖性核查

```text
INVESTIGATION_ID = INV-WTI-20261226
REPOSITORY = mayf3/dsh-agent-core
SUBJECT = workflowInstanceId → 执行、会话、工具与业务回执
OPENED_AT = 2026-12-26T08:42:00+08:00
CLOSED_AT = 2026-12-26T08:53:00+08:00
OWNER = Agent Core maintainers
DISPOSITION = proposed design input
IMPLEMENTATION_ALLOWED = NO
```

本文是本机只读调查的脱敏汇总。日期为观察窗口，无跨服务事务快照。原始会话、工具参数、凭据及可识别用户的信息均不随文入库。下列计数可用于设计反例，不能替代上线验收。

## 1. 范围与坐标

- Core 活动进程入口指向 `app-20261223-41ca33391/scripts/production-runtime.mjs`。对照提交 `41ca3339157a8af2efc8cf8385e4341dd37b9d9e`，运行目录的 execution-history 包与该工作树一致。提案基线 `ec4ff1733d8c40b735d0b17f7e49eaa1c6386dce` 的该包也相同。旧工作树 `2d6c64455` 缺这个包。
- Svc 的本机受控端口 `GET /version` 返回 `ecac11c2a986d4e16546edcc19a4d5a278398523`、clean。观察器对应本机 `wf-observer@f9c512475228cb5b5c4592b5bd4cff7cdc118161`。使用已有只读接口及其 `src/pg.js` 的只读事务核对坐标，无业务操作。
- Agent Core 以下相对路径以启动参数指定的运行根为基准。先盘点目录和账本，再调用现有加载器及纯投影函数，按稳定 ID 做集合比较。没有在运行根建立反查索引，没有申请令牌，没有向 Agent 发消息。授权复核仅在具备相同数据访问权限的环境中进行。
- 对照既有 [记录普查](EXECUTION_HISTORY_RECORD_CENSUS_AND_CORRELATION_GAPS_V1.md)、[会话追溯普查](SESSION_CENTRIC_EXECUTION_TRACEABILITY_CENSUS_V1.md) 及 [EH V1](../specs/AGENT_CORE_EXECUTION_HISTORY_QUERY_V1.md)、[SCT V1](../specs/AGENT_CORE_SESSION_CENTRIC_EXECUTION_TRACEABILITY_V1.md)。

## 2. 可重做的观察

### OBS-INV-WTI-01　双向集合

08:45 左右读取 `workflow-execution/attempts.jsonl`，23,246 行、15,966,273 字节，无坏行，未截断。该文件仍在追加，复核时比较对象集合，勿把行数作为固定断言。以 `attempt_planned` 为分母，按实例、Visit、Intent、Owner 四元组与 Svc `workflow_activations` 中的 DISPATCH_INTENT 对账，另按实例和 Visit 核对 `workflow_node_visits`。按账本代次复算 [attemptId](../../packages/workflow-execution/src/attempt-identity.js#L27)。

| 方向 | 观测 |
|---|---|
| Core → Svc | 217 个实例、637 个 Visit、637 个不同 Intent、669 个不同 Attempt。669 组均匹配且派生 ID 一致。 |
| Svc → Core | 同 217 个实例有 742 个派发 Intent，637 个匹配。差集 105 个，按关停记录分为已流转 94、取消 5、无关闭记录 6。 |
| Svc 事件 | 1,308 条有 command_id，causation_id 和 correlation_id 均无值。 |
| 解案后重试 | 16 个带 assistanceResume 的计划通过现有证据校验，按 case、实例、Visit、两事件序号联回请求和解决事件及成功回执。均有新投递与原生消息。分母不含其他解案。 |

### OBS-INV-WTI-02　回执到消息

629 条 `run_delivered` 均有 agent、session、message、request 和对账句柄。按 [同代计划和回执](../../packages/workflow-execution/src/engine.js#L122) 核对 requestId 与 attemptId 一致。另 40 个计划没有这种回执。活动目录 `homes/*/sessions/*/*/session.jsonl` 共 11,104 份，涉及 91 个 Agent。复核时同时比对目录 Agent、原生日志头 session、`user/message.data.id`、`source.kind=workflow_execution`、来源实例、Visit 和 Attempt。只计唯一 user/message，不叠加 inbox/spliced。

- 155 次独立会话投递全部命中。474 次主会话投递在对应当前 main 文件均未命中。在 `sessions/*/archive/*.jsonl` 唯一命中 248 次，额外的 `.jsonl.archived-20261225` 文件补回 180 次。合计 583/629，余 46 次在此范围未知。
- 观察器 `GET /api/runs?hours=168&limit=200` 返回 154 个实例。选出 同一治理定义下的 14 个实例，逐个读 timeline，共 81 个 Visit、83 个事件、66 次提交。Core 有 68 个计划与 67 个投递，均投递到 main。当前文件命中 0，普通归档命中 41，加上改名归档命中 67。
- 三份压缩账本归档中计划和投递的 ID 集合均被活动文件覆盖。未验证所有归档事件及其他设备或备份。匹配执行消息不证明业务完成或整场会话可读。

### OBS-INV-WTI-03　离线复现的关联和解析差异

- 将现有 `projectAttempts` 结果送入 [buildWorkflowRoot](../../packages/execution-history/src/correlate/workflow-root.js#L77)，隔离 Svc、索引与通信审计输入。对 598 个有投递的 Visit 比较 R3 目标与按 requestId 找到的同代回执。24 个多代 Visit 的最新尝试和首条投递分属不同代，其中 7 个指向不同会话，1 个最新代无投递。无关 Agent 的空 main 作为合成对照，[buildSessionRoot](../../packages/execution-history/src/correlate/session-root.js#L37) 仍关联出 455 条 R3。此为离线归因反例，未验证线上跨权披露。
- 对上面 155 份独立会话调用 [原生投影](../../packages/execution-history/src/loaders/session-journal.js#L134)。按 data.id 命中 155，按投影 messageId 命中 0。158 个 turn/start 的时间投影均非有限数值。原生 1,898 对工具调用和结果，Core 读到非空结果 1,898 个，观察器 `src/sessions.js:73–107` 离线解析出 3,796 个调用项、1,898 个空结果预览。
- 在 41ca33391 对照工作树运行 `node --test --test-reporter=spec packages/execution-history/test/*.test.js`，118 项通过。用例未覆盖以上全部情形。

### OBS-INV-WTI-04　访问边界

Core 启动配置指向本机 Auth。[Broker](../../packages/broker/src/gateway.js#L370) 对两个查询面要求 execution-history 资源。Auth 运行工作树 `52daa524e27621774556fa7a5eee68bcb450a772`，健康检查报告 V1 1.12.0，合约摘要与该目录生成文件一致。受众清单无 execution-history，`dist/src/lib/oauth/v1/direct.js:20–24` 拒绝未注册资源。与其他版本源码区分。未实际调用授权接口。

## 3. 判断与处置

`CLM-INV-WTI-01` SUPPORTED。单方向从回执向外搜索或单查当前目录，无法证明全体参与者已取齐。先按权威来源列出应有对象，再逐项核对。仅扩大页面、增加全文搜索无法纠正跨代归因。依据 OBS-INV-WTI-01..03。

`CLM-INV-WTI-02` INFERRED。上述部署的标准查询授权预计不通。以今后真实权限链验证为准。依据 OBS-INV-WTI-04。

本记录支撑 [Workflow Trace 基础设施设计](../specs/AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1.md)。更换数据代次、读写器、归档策略或授权合约后，复测相同反例并重新声明样本边界。
