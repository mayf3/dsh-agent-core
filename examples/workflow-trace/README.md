# 通过实例 ID 读取受保护的 Workflow Trace

本目录验证 WTI/1 的新建隔离域。每个主体有独立的 MachineClient、Principal、Agent 和初始空白 canonical main。同一个主体可多次办理，退回创建新的 Visit，同一 Visit 续办则产生新执行代次。入口仅接受登记的双任务、五人串行及双人多轮配置。模型步骤在本次配置下仅允许一次 SERVER 重试。新增提供方、任意图或新工具不能沿用旧实验的准入。

## 已经得到执行和读取许可的程序怎样使用

`examples/workflow-trace/joint-run.mjs` 在服务启动、执行封存、来源认证和受管接收器安装后绑定 `workflowTrace`（本例局部变量 `api`）。调用方只需提供实例 ID。

```js
const {coverage,finished} = await workflowTrace.read({workflowInstanceId})
if (!coverage.complete) throw new Error('incomplete workflow trace')
```

也可以按 `open({workflowInstanceId}) → inspect(handle) → consume(handle)` 操作。目录预览返回 PENDING，只有接收方完成逐件核验并签收后，调用方才能得到 VERIFIED。重复预览需要新许可。句柄用过、超时或者失去授权后不可恢复。接收器与读取服务是不同进程。

只有已登记的受管进程能在本次交付期间访问原文。发起方的 `read` 仍然只返回覆盖结果与回执。受管进程内的 [Debug 读取方法](../../packages/execution-history/src/workflow-trace-consumer/managed.js) 绑定本次已核验的包。交接前核验签名、范围、时限和机器主体。这个本地对象只读一次，不受理用户提供的回调或处理脚本。它在本次交付结束时失效。内部的 `finished` 是接收器已核验字节的凭据，发起方要在释放结果和审计再次核对后才会报告完整。

```js
// Inside the installed workflow-debug program, in the current delivery only.
const view = workflowTrace.read({workflowInstanceId})
for (const {submissionId} of view.submissions()) {
  const item = view.submission(submissionId)
  for (const chunk of view.original(item.origin,'ORIGINAL')) { /* creation request */ }
  for (const plan of item.plans) {
    for (const chunk of view.original(plan,'LEDGER')) { /* each WEC plan */ }
  }
  for (const chunk of item.model.response()) { /* the stream that authored this tool */ }
  for (const chunk of item.applied.response()) { /* the actual transition response */ }
}
```

[提交反查](../../packages/execution-history/src/workflow-trace-consumer/submissions.js)以提交、事件、命令、实际发送、所属轮次和工具标识逐件连接。每一项包含原始请求 `origin`、发起 Visit `visit`、`activation`、`intent`、全代 `plans` 和本次 `plan`、整场 `session`、`attempt`、`tool` 及物理发送 `sends`。其中 `applied` 是实际完成该提交的发送，`generators` 保留产生工具调用的模型步骤及其失败重试，`model` 是生成该调用的那一次成功请求，`following` 是读取工具结果的成功请求。同一工具调用 ID 可以出现在不同轮次。提交的发起 Visit 来自提交原件，流转后进入的 Visit 则由业务事件记录。

已安装的接收器内部还可以继续迭代同一个 `view`。实际入口见 [recipient.js](../../packages/execution-history/src/workflow-trace-reader/recipient.js) 和 [bundle.js](../../packages/execution-history/src/workflow-trace-reader/bundle.js)。每个正文方法都迭代原始字节。调用方不能指定回调、文件、目标、代理身份或另一实例的会话。

```js
for (const row of view.execution()) {
  // Iterate every Core and Svc event with parents and typed object descriptors.
  for (const object of row.objects) {
    for (const bytes of view.original(row,object.stage)) { /* local consumer */ }
  }
}
for (const session of view.sessions()) {
  for (const bytes of session.history()) { /* original JSONL including the single header */ }
  for (const attempt of session.attempts()) {
    const {nodeVisitId,dispatchIntentId,attemptId,generation,turnExecutionId,messageId} = attempt
    for (const request of attempt.modelAttempts()) {
      // Inspect attemptOrdinal, retryOf, statusCode and outcome.
      for (const bytes of request.request()) { /* exact serialized request */ }
      for (const bytes of request.response()) { /* original response chunks */ }
    }
    for (const tool of attempt.toolCalls()) {
      // arguments(), input(), output(), returned() and presented() remain separate.
      for (const bytes of tool.input()) { /* RPC input */ }
      for (const bytes of tool.output()) { /* RPC output */ }
      for (const send of tool.transports()) {
        // Each underlying request and response has separate launch and invocation IDs.
        for (const bytes of send.response()) { /* original application response */ }
      }
    }
  }
}
```

单 Visit 时 `session.participant` 顶层的尝试字段指向最后一代。多 Visit 共享一条流时，按 `session.attempts()` 的 Visit、派发意图和尝试 ID 查找，轮次与代次分别计数，`participant.turns` 和 `session.attempts()` 保留全部代次，包括工具数为零的首轮。`session.modelAttempts()` 和 `session.toolCalls()` 分别遍历整场会话中的请求和工具。

只有预先审定并安装在隔离接收器内的程序能访问这些字节。本例固定消费程序读取全部对象、工具呈现和模型流，重新计算每场会话的原始摘要，向父进程返回计数和签名。普通 Agent、浏览器、模型和命令行不能拿走原文。禁止把消息内容当作命令执行。认证头、密钥、令牌以及模型不可见内部状态在采集域外。

## 如何判断结果

- `coverage` 分列来源、披露、交付、最终性、业务结果、差集和缺口。模型请求数包括 503。模型重试数只计真实再次发出的请求。工作流 attempt 按 WEC 计划数单列，工具与实际发出的下游请求也分别计数。
- `differences` 的 `expected` 和 `observed` 分别来自独立清册和收到的记录，`members` 逐源统计事件数。Core 按事件键核原账，Harness 按进程流顺序核原生对象。Svc 以分区为单位核对数量和有序成员摘要，包含零成员分区，另对照原生事件、请求、提交和发件义务。
- 每次执行都核对原生工作流事实、按事件生成的通知义务、Core 写前记录和真实账本、身份解析、Router、Harness JSONL、TLS 网关观察、Broker 记录及受管接收方。跨域关联使用签名交接、实际消息 ID、进程代和轨迹代。不按时间相近、文本或 main 名称猜测。
- 目录或正文不一致、丢页、过期、确认未知以及授权中断不能签出完整结果。未知根和权限不足统一拒绝。读请求不重做业务动作。接收器验证两个独立交付的原始成员承诺相同。两份交付使用新的快照、许可、签名和回执。
- 旧 EH 只读投影始终保持 BEST_EFFORT。受保护入口没有历史回填、隐式降级、用户入口或导出。仅支持同一在世进程、同一会话内下述一次 WEC1-004 续办。更换进程或轨迹代、共享或混合会话、子工作流、求助恢复、其他重试原因、任意工具和其他提供方需要分别准入。此例不证明这些路径、线上投递或规模目标。


### 按 WTI-011 核对完整性

发起端读取一次并使用返回的 `complete` 和 `finished`。结果的顶层 `requestedView`、`profile`、`denominatorKnown`、`finality`、`disclosure`、`delivery`、`verifiedThroughCut`、`complete`、`businessOutcome` 和 `gaps` 与 `coverage` 内相应值相同。这个安装只接受 `FULL`、`PROTECTED`、`FINAL`。闭包核验通过才会报告 `structure=VERIFIED`、`attribution=EXACT`、`content=VERIFIED`。之前的隔离构建把归因记为 `VERIFIED`，缺少明确的分母标记。旧记录保留原值，不能直接当成本版结果消费。

`coverage.businessOutcome` 只引用 Svc 已核验的事实、工作流状态版本和事件序号。`business` 仍为原事实字符串。该事实仅表示两次工作流流转已提交。签收结果与工作流办理结果分别核对。一次读取中的当前授权不能用于以后的读请求。受管进程在核收阶段看到的清单保留 `delivery=PENDING`、`complete=false`。即使接收器已签名，发起端也要重新核对该次回执、全部页、来源放行结果和审计前后的许可，才能返回完整结果。

受管接收端可以在同一 `view` 上查明每一组的分母。以下方法仅在受管代码中可用。

```js
for (const group of view.evidence()) {
  const { expected, fulfilled } = group.sets
  for (const ref of group.members('fulfilled')) { /* 本组的实际引用 */ }
}
```

[清册核验](../../packages/execution-history/src/workflow-trace-consumer/accounting.js)分列有序分区、按来源及分类和阶段归组的对象、各源交接义务与图边。每组提供 `expected, fulfilled, notApplicable, inFlight, unresolved, unexpected, conflicting` 的计数、排序摘要和成员迭代器。分区引用是事件键与原始成员摘要，保持源端数字顺序。对象引用是对象 ID、来源版本和元数据摘要。义务和图边使用完整的结构化引用。清单另有各独立来源的封印及检查点。每条实际交接在发送方登记义务，发到 Svc 时另在 Svc 侧登记。同一次交接不能据此计为两个执行。

只有分母已知且全部结清的包才能进入这个读端。合法空分区有独立封印。缺少来源或差集非空会阻断完整签收，不能将未知投影成空集合。发起方只得到 `coverage.accounting` 中的分区数、对象组数和各源义务合计，看不到原生引用或清单中的核对摘要。

## 旧历史的边界

独立的 [legacyHistory](../../packages/execution-history/src/workflow-trace-reader/legacy.js) 仅汇总原 self 权限可见的执行历史投影。它逐页核对原报告 ID、根和查看者，只返回时间、来源、类别及覆盖提示。受保护入口不会自动切换到这里。

- `LEGACY_UNSEALED` 始终存在。历史材料缺少创建时的保护证据，`complete` 一律为 false，活动索引、归档和全部参与者范围未经证明。
- `limitsReached` 列出已返回内容触及的旧窗口，包括 12 个会话视图、50 条提交、2,000 条时间线事件。到达上限不能证明还有下一项。没有提示也不能证明全量。
- `TRUNCATED` 保留旧报告的明确截断，或表示提交页给出了未读取的后续游标。`SOURCE_UNAVAILABLE` 包括旧报告的缺口、完整性 PARTIAL 和缺少可用的提交分页元数据。提示中不含文件名、游标或正文。

## 在独立的本机环境复现

使用没有业务数据的新检出目录。此运行器需要非 root 的 macOS、sandbox-exec、Node 26.7.0、pnpm 11.7.0、PostgreSQL 16 客户端、Docker 本地缓存的固定 PostgreSQL 16 镜像、OpenSSL、Rust 工具链和可离线运行的 llama-server。本次采用 llama.cpp 10210、Qwen2.5 3B Instruct 的本地 GGUF 权重，以及 Harness 的 deepseek-official 兼容适配器。推理在本机 Unix socket 上运行。测试代理按所选场景返回受控 503，正常请求才进入推理。全程使用合成工作流、临时 TLS、真实数据库和临时客户。非 WTI 的 Forum 和执行唤醒使用受管隔离 HTTPS 接收方，不代表外部业务完成。

| 输入 | 固定版本 | 构建 |
|---|---|---|
| mayf3/auth-service | `dcdf91d99fd0b021a59646e566518486a87f150b` | `npm ci --ignore-scripts --no-audit --no-fund && ./node_modules/.bin/prisma generate && npm run contract:v1:prepare` |
| mayf3/svc-workflow | `5019aa7bc305cd92955dc903ae69cd0211cd8237` | 在运行目录内执行 `cargo build --locked --features wti-isolated --bin wti-svc-isolated`。迁移目录随构建固定 |
| mayf3/deepseek-harness | `b507f3d3ad71075669beba63c96c628fc1cd3b61` | `pnpm install --frozen-lockfile --ignore-scripts && pnpm run build:lib:host && node scripts/workflow-trace/build.mjs` |
| mayf3/dsh-agent-core | 含本目录的已审源码 | `pnpm install --frozen-lockfile`，在该隔离副本中连到同一 Harness 的 tools 和 llm 模块 |

每个伙伴按上表提交检出。预检按完整 Git 树固定同内容的合并提交。两套临时数据库都只走私有 Unix socket。容器不开放网络、主机目录或主机端口。一次只启动一套联验，出现清理未知须先核查资源归属。连续演进核验与未证范围见[验收 Spec](../../docs/designs/WORKFLOW_TRACE_EVOLUTION_V1.md)。

在 Core 根目录运行。前三个目录为对应仓库的绝对路径。三个 SHA256 值须来自受信构建和模型清册。预检核对伙伴 Git 树、安装路径和制品，启动前及清理前复核四个工作树。没有授权使用的模型或审核过的构建时不要运行。禁止把现有账户、服务地址、工作流或数据目录传入。

```sh
# Only in a fresh, disposable Core checkout
ln -s "$HARNESS/packages/core/tools" node_modules/@deepseek-ai/dsh-tools
ln -s "$HARNESS/packages/llm/llm" node_modules/@deepseek-ai/dsh-llm
node --test 'packages/execution-history/test/workflow-trace-*/*.test.js'

env -i PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin LANG=C \
  node examples/workflow-trace/joint.mjs --case joint \
  --auth "$AUTH" --svc "$SVC" --harness "$HARNESS" \
  --weights "$GGUF" --weights-sha "$GGUF_SHA256" \
  --llama "$LLAMA_SERVER" --llama-sha "$LLAMA_SHA256" --svc-sha "$SVC_SHA256"
```

每次运行会新建一个实例并用它的 ID 发起读取。不要将输出写入工作树。命令只输出去正文的 JSON。检查 `accepted`、`cleanup`、`live` 和 `result`。负例的 accepted 表示拒绝符合预期，完整性必须单看 `result.coverage.complete`。模型未遵循已登记动作、执行未核实、版本变化或清理不确定都会停止本轮。不得为弥补证据缺失重放原业务请求。

| --case | 预期 |
|---|---|
| author-review | 两个主体在自己的 main 中完成四次撰写和一次核验，按五次办理核对两条原生历史 |
| author-return | 核验后退回首节点，新 Visit 回到原作者，随后终止。核验六次办理和关联的原始返工原因 |
| podcast-five | 五个隔离主体走五次办理。使用合成输入，不读取或派发真实播客工单 |
| author-review-lost / author-return-lost / podcast-five-lost | 上述三条路径下丢最后一页，拒绝完整签收 |
| joint | 首个物理请求 503，随后成功。签收两轮，撤销后拒绝 |
| no-retry | 4 次成功，0 次重试 |
| all-retries | 两个 Agent 各两步，每步首次 503，重试成功，共 8 次请求 |
| continuation | 首个 Agent 的第一轮结束且未提交。等待 WEC 默认的 60 秒，复查后按同一 Visit 续办。两场会话、三次尝试、七次物理模型请求、两次工具和两次提交，双签并验证撤权 |
| continuation-fast | 相同路径使用 1500 毫秒测试等待，独立记录实测间隔 |
| continuation-lost | 短等待续办，验证无首轮、错序、错归属、缺失账本前缀等反例，并在丢页后拒绝签收 |
| transport | 第一个办理工具提交前模拟拒绝一次。Broker 原策略再发，原处理器提交成功，两次工具共五条实际发送 |
| transport-lost | 同一次真实工具重发，另验传输错配和末页丢失 |
| continuation-transport | 实等 60 秒续办，叠加工具重发。一次读取覆盖两场会话、三次执行、七次模型请求、两次工具、五次下游发送 |
| continuation-transport-lost | 短间隔续办叠加重发，做传输错配、漏代和缺页反例 |
| cutoff | 第四次三源保留期间停发，已确认三次，第四次中止，不出回执，验证撤销 |
| lost | 重读同一页后丢末页。接收器拒绝，交付未确认，不能宣称完整或撤权成功 |
| source-exit | 目录交付后退出 Harness，已缓存正文不得继续流出 |
| receiver-exit | 目录交付后接收器退出，持有的句柄不能换一个接收方 |
| exhausted | 首步两次 503，用尽本代预算。保留原计划和未决交接，零工具、零签收 |
| after-commit | 两个工具都完成业务提交后，在最后一次模型步骤返回两次 503。Svc 事前事后核对三条事件和两次提交，末次会话交接未知，禁止签收 |
| corrupt | 重读时改一字节。接收器拒绝，交付未确认，不能宣称完整或撤权成功 |

续办由 WEC 的 `reconcileOnce` 和 `pollOnce` 决定。工具提交前先核查 Svc 的命令、事件、提交、实际查询增量及 Core 账本前缀。复用同一个原生 `main`，第二轮带入第一轮用户消息和答复。校验新代次、请求、消息、执行标识和新的带签名交接，以及原生序列、两轮模型重试和每次输入输出。`witness.attemptHistory` 为各次实际请求的无正文投影，不构成完整性判定。测试不改时钟、不写入合成账本。

传输层的测试配置只从已登记的私有安装进入。Svc 完成原身份和签名检查、预留和正文落盘后，在第一次业务流转进入处理器之前给出固定合成 401。Broker 使用原生策略重新取票和重发。Svc 在事务内由原生回执核对两次幂等键绑定、首发零消费零写入和唯一成功。来源、Core 及接收器核对两份不同的启动和调用记录、同一操作、同一输入、原始两份响应和前次回执到下次发送的顺序。首个工具的 `transports()` 依次为预读 404、合成拒绝 401、提交 200，第二个为 404、200。此实验未触发真实令牌过期，不开放其他重试或额外工具。

所有丢页用例及 `corrupt` 还会分别改动独立核验材料，逐项确认闭包无法成立。已进入读取阶段的用例均从磁盘复查放行记录和进度文件，`auditProof` 记录核对结果。正常用例的 `directoryMs` 是第二次获取从 open 到首轮 inspect 的本机耗时。首屏和整包耗时分别记录。它们是合成单实例样本，无法代替 [Program 的负载验收](../../docs/specs/AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1.md)。

`after-commit` 在发出第一次故障响应前调用 Svc 内域核对，停发后再次读取。同一实例的命令、事件、提交、请求、响应和检查点必须一致。核对不排空通知，不补发工具，也不把业务提交算作会话签收。若在预定检查点之前中断，`accepted` 为 false。此时 `failure.observation` 仅包含合成推理请求数、响应分类、网关状态和停止后可观察的 Core 前缀计数。前缀不可读返回 null。分类在已知合成指令下细分字段集合、操作、实例、流转、版本、提交和多项差异，禁止记录原值。分类来自应用层响应与本次指令的比对，不代表 Harness 拒绝原因，不作为签收依据。

## 停用与边界

停止新许可，排空各来源与接收器，核实执行隔离和签发停止，再提交权限变化。确认不明保留 UNKNOWN。已有回执不能恢复读取权限。此命令清理其自建的临时进程和目录。生产客户端、凭据、开关、默认 Broker 清单和旧工作流不受影响。禁止将本例的测试客户、数据或启动器直接部署到生产。

[实施约束](../../docs/specs/AGENT_CORE_WORKFLOW_TRACE_IMPLEMENTATION_V1.md) · [线规](../../docs/contracts/workflow-trace-v1/WIRE.md) · [旧历史覆盖调查](../../docs/investigations/WORKFLOW_TRACE_COVERAGE_20261226.md)
