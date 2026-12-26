# Workflow Trace · 四仓隔离验收

**给定一个新建的、已登记的双 Agent 工作流实例 ID，获准的机器读端能取回这两位 Agent 的完整应用层会话和执行历史。** 正例中，两次独立交付都由受管接收器验证全部原件后签收。测试覆盖每个模型步骤最多一次服务器错误重试，以及工具调用和下游请求。该结论限于下文版本和准入范围。旧实例保持 `BEST_EFFORT`，普通用户和 Agent 不能凭 ID 获得他人的正文。生产入口保持关闭。

本报告是观察与证据记录。它不修改产品约束、服务权限、授权期限或发布条件。

- [查询示例与实栈复现](../../examples/workflow-trace/README.md) · [受管接收端的会话和工具读取方法](../../packages/execution-history/src/workflow-trace-reader/bundle.js) · [单 ID 调用与两次签收核验](../../examples/workflow-trace/joint-run.mjs)
- [Program](../specs/AGENT_CORE_WORKFLOW_TRACE_INFRASTRUCTURE_V1.md) · [实施规范](../specs/AGENT_CORE_WORKFLOW_TRACE_IMPLEMENTATION_V1.md) · [WTI/1 交换规则](../contracts/workflow-trace-v1/WIRE.md) · [旧数据调查](../investigations/WORKFLOW_TRACE_COVERAGE_20261226.md) · [原联合设计评审](WORKFLOW_TRACE_WTI1_JOINT_REVIEW_20261226.md)
- [运行清单和逐行摘要](workflow-trace-wti1/index.json) · [脱敏实栈原始输出](workflow-trace-wti1/observations.ndjson) · [旧历史兼容对照](workflow-trace-wti1/legacy.json)

## 一、核验边界

在服务由可信管理者安装、来源身份验证和实例范围绑定完成后，业务调用只需一次读取。

```js
const {coverage, finished} = await workflowTrace.read({workflowInstanceId})
if (!coverage.complete) throw new Error('incomplete workflow trace')
```

`read` 自动完成目录、所有内容页和结束证明的交付。获准的接收程序在独立进程内使用 `view.execution()` 和 `view.sessions()`。每位参与者有 Visit、Intent、attempt、代次和轮次，`history()` 提供含头部的原生 JSONL 字节，`modelAttempts()` 逐次提供请求和响应，`toolCalls()` 区分原始参数、RPC 输入输出、工具返回、模型所见以及各次下游发送的请求和响应。受信任的调用方获得核验结论和签名回执。调用者不能指定导出目的地或任意处理函数。

- **OBS-WTI-E2-01**　每轮新建单租户单实例，两次直接派发由不同 MachineClient、Principal 和 Agent 承接。每位 Agent 在各自新建的 `main` 中执行一轮，模型先发起一个 `workflow_execute` 流转，再看到工具结果。每次试验使用新的数据库、密钥、工作目录和接收进程。
- **OBS-WTI-E2-02**　真实 Auth OAuth/JWKS、独立身份目录、Svc Axum 及 PostgreSQL、Core WEC、Router、Broker、Harness CLI 与模型适配器共同工作。模型由离线 llama.cpp 推理，隔离 TLS 代理按指定步骤注入 503。Forum 与 KICK 由隔离 HTTPS 接收端签收。只证明这些接收端的请求与 ACK，不能证明站外业务送达。
- **OBS-WTI-E2-03**　创建请求在取得实例 ID 前就有预留。创建回执绑定根。原生工作流事件、访问和交接、WEC 原始账本、目录、进程代、消息与工具身份配对。物理调用另有发送和收件证明。按调用坐标与原件摘要比对，时间、同名 main 或最终成功均不能建立关联。
- **OBS-WTI-E2-04**　从相互独立的原生清册与实际传输观察构建应有集合，逐项核验来源封印、分页、原始字节和关联。接收端再次消费、重算并核验全部对象，包含 503 响应和流片段。只有身份、授权、来源、交付、最终性与义务全部满足，缺口为空且披露范围为 FULL，才返回完整。单独预览为 PENDING。

## 二、固定版本与制品

最终产品代码的实测时间为 2026-12-26T05:01:47.774Z 至 2026-12-26T05:07:54.769Z。启动时核对制品，并在正常运行前后核对四个干净工作树。此后的纯报告提交不在实测树内。

| 仓库 | PR 与规范 | 提交 | Git tree |
|---|---|---|---|
| Core | [#746](https://github.com/mayf3/dsh-agent-core/pull/746) · [#749](https://github.com/mayf3/dsh-agent-core/pull/749) · [#750](https://github.com/mayf3/dsh-agent-core/pull/750) · [#751](https://github.com/mayf3/dsh-agent-core/pull/751) | `ca8b6a7d2811b9fa7375544aebc691f4e3ea1824` | `39ea6afc75653adbf902902deebfd793a9728779` |
| Svc | [来源约束](https://github.com/mayf3/svc-workflow/blob/9ae1b7a333b614a0824449cf566dadff0b6c0481/docs/specs/SVC_WORKFLOW_TRACE_SOURCE_V1.md) · [#177](https://github.com/mayf3/svc-workflow/pull/177) · [#178](https://github.com/mayf3/svc-workflow/pull/178) | `9ae1b7a333b614a0824449cf566dadff0b6c0481` | `3faca6a24d25cbf60655080a3990efafa050abad` |
| Harness | [捕获说明](https://github.com/mayf3/deepseek-harness/blob/6eef7ca32fff49a38114341a0066136eca6d98e7/.agents/notes/proposed/architecture/2026-12-26-workflow-trace-capture.zh.md) · [#14](https://github.com/mayf3/deepseek-harness/pull/14) · [#15](https://github.com/mayf3/deepseek-harness/pull/15) · [#16](https://github.com/mayf3/deepseek-harness/pull/16) · [#17](https://github.com/mayf3/deepseek-harness/pull/17) | `6eef7ca32fff49a38114341a0066136eca6d98e7` | `7db4ce56f2e3244617dd708bddad027e49bd2947` |
| Auth | [授权约束](https://github.com/mayf3/auth-service/blob/dc25846d9093e848b664707a1a21109fa96759f9/docs/specs/AUTH_WORKFLOW_TRACE_ACCESS_V1.md) · [#113](https://github.com/mayf3/auth-service/pull/113) · [#114](https://github.com/mayf3/auth-service/pull/114) · [#115](https://github.com/mayf3/auth-service/pull/115) | `dc25846d9093e848b664707a1a21109fa96759f9` | `3d954cfa6ceb8d22bcde32e704d41fedc0128688` |

macOS 26.6.2 arm64，Node 26.7.0，pnpm 11.7.0，PostgreSQL 16.16，Rust 1.98.1，llama.cpp 10210，Qwen2.5 3B Instruct GGUF，Harness `deepseek-official` 兼容适配器。Harness 仅指 mayf3 的 fork，设计说明保留本仓 proposed 状态。Svc 使用隔离特性构建。Auth 是固定的隔离签发程序。

| 固定输入 | SHA-256 |
|---|---|
| WIRE | `d48babd9e40622c31eb86d28b7a73da7ab6a9ec14007e868c36cdab62ccf5329` |
| vectors | `2aefe91e8b27d9141d9fcaa95b9679317eddd38031080a71442088b315bfe9df` |
| Auth 1.18.0 契约 | `ac2bc8c45ef4ef01eaa319da139133ef2ce7e1f503c931c43243eb4a6db3bd9d` |
| Svc 隔离二进制 | `3d0f6e7a4ce33cdb7b64efbaafd4cabc6290598e9d667560b2aed7ed2c285cc7` |
| Harness 配套构建 | `2025c9ff9c130ab5dfb6231546b518e28c00e49c1a0272451063cff2d77a6f99` |
| 模型服务可执行文件 | `98a87a22a77f58696a5dc416f10b828d161fc01bdac5298bc0d4e6227f1d710c` |
| 本地模型权重 | `5ee4f07cdb9beadbbb293e85803c569b01bd37ed059d2715faa7bb405f31caa6` |

清单中各摘要的对象不同。Auth 契约摘要不代表整个服务器制品。两次耗尽预算的场景停在执行期，输出中没有完成采集后才有的 Harness 核验字段。不能把其他场景的封存结果填入它们。

## 三、最终实栈结果

**OBS-WTI-E2-05**　`published` 系列共 10 次新实例试验，0 次未到达预定检查点。3 个完整读取场景各签收两次，7 个负例均没有完整回执。每次试验均确认本次临时环境清理。每条记录的 `accepted` 表示该场景按预期结束，只有 `result.coverage.complete` 为 true 才表示完整交付。

| 场景 | 实例摘要前缀 | 模型请求 / 重试 | 原生行 A + B | Harness 原生对象 | 三源成员 | 内容对象 | 字节 | 目录 ms | 两轮全读 ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `no-retry` | `031490ccee92` | 4 / 0 | 123 + 125 | 304 | 527 | 509 | 257388 | 2087 | 9540 / 11005 |
| `joint` | `04a33269591b` | 5 / 1 | 128 + 377 | 570 | 793 | 775 | 363844 | 2782 | 11092 / 12331 |
| `all-retries` | `e0dc679ca510` | 8 / 4 | 131 + 135 | 346 | 569 | 551 | 281776 | 2816 | 14523 / 12259 |

三例均核对 2 个 Visit 的 2 份执行计划、2 个参与者、2 场原生会话、2 次工具调用、4 次工具下游发送、23 次 Svc 请求、3 条已提交事件（含创建）、2 次提交、8 次发件投递和 27 次交接。工作流尝试次数与模型请求次数各自计数。

- Core 为 116/116 条事件。Svc 为 5/5 个分区，含 107 个成员。Harness 原生对象的应有数和实收数逐项相同。三源的缺失、意外和冲突均为 0。不同单位独立核验，不能把分区数和事件数直接相加。
- 以 `all-retries` 为例，4 个模型步骤各先收到一次 503，再收到一次 200。两场原生日志共 266 行，包含各自头部。以实际输入输出字节、物理请求次序和 `retryOf` 校验，未删掉首个失败。这里没有触发 WEC 的第二代计划或工具自身重发。
- 每轮 19 个内容页，另有清单及结束证明。第二轮重复检查目录。两轮共 43 个已确认交付，核验 932 帧审计记录。预览未报完整。两份回执、快照号和交付号均不同，内容一致。旧句柄被拒，停止签发和移除隔离授权后再读被拒。
- 目录指第二轮从 `open` 到首次 `inspect` 的墙上耗时。两轮全读分别从单次 `read` 开始及从再次 `open` 开始到消费结束。不同实例的真实模型输出和原生事件数会变化。以上为单机串行观测，未计算 p95。

### 负例与未决责任

| 场景 | 独立观察 | 读端结论 |
|---|---|---|
| `exhausted` | 第一模型步骤两次 503。1 个计划、1 次派发、0 个工具。保留原计划和 1 个未决交接 | OUTCOME_UNKNOWN，不进入签收 |
| `after-commit` | 先 3 次 200，最后一步连续 2 次 503。Svc 在注入失败前和停发后核对同一检查点、3 条事件、2 次提交、19 次服务调用。2 份计划、2 个工具，最后一次派发未决 | 保留已提交业务事实。本轮没有重发命令，不排空通知，不认定最终对话完成 |
| `cutoff` | 在第 4 次保留许可时停止读取。3 次交付已确认，下一次中止。排空后停发、移除 grant，原客户再次签发及读取被拒 | INTERRUPTED，没有第 4 次交付，撤销已实测 |
| `lost` | 同一页重取后仅交付 18/19 个不同内容页，随后提前结束 | 接收端拒绝签收，确认未知 |
| `corrupt` | 已接收 1 个内容页，重取时改动一个字节 | 接收端拒绝签收，确认未知 |
| `source-exit` | 目录交付后 Harness 退出 | 只交付目录，缓存内容未继续发出 |
| `receiver-exit` | 目录交付后接收端退出 | 只交付目录，不能用原句柄指定新接收端 |

**OBS-WTI-E2-06**　`lost` 和 `corrupt` 各自还核验 12 种材料差异，包含删原生条目、调换派发与会话、替换消息 ID、丢模型尝试或改变字节摘要。每次均被拒。相同页重复读取不会增加不同内容页数。已进入读取阶段的每个场景另拒绝 8 个非法选择，包括错误根和替换身份或视图。两次模型耗尽、丢页、损坏、断源和接收端退出的撤权结果均为 UNCONFIRMED，进程清理不能替代撤权证据。

## 四、全部门禁样本的分母

统计范围从 #749 最终受审头的首轮固定矩阵起。每组绑定独立提交。表中「满足预期」包含预期拒绝。「完整实例」仅计完成两次交付者。没有沿用任一次业务命令、测试凭据或根标识。开发调试阶段的局部试验未作为门禁正例。

| 系列 | Core 提交 | 总试验 | 满足预期 | 提前中断 | 完整实例 | 受管签收 |
|---|---|---:|---:|---:|---:|---:|
| candidate | `b7f304ad175e8b2e79deed57b501fae1abc043cc` | 11 | 9 | 2 | 3 | 6 |
| merged | `5c324362b3490a947b75bd2de543adeba4ea7f1d` | 9 | 9 | 0 | 3 | 6 |
| effects | `6c4f0ae866baa839e597df586bfa54119cc05e35` | 3 | 3 | 0 | 1 | 2 |
| final | `82d309b9458f24a0e5bc26f013b03f349de8a407` | 10 | 10 | 0 | 3 | 6 |
| published | `ca8b6a7d2811b9fa7375544aebc691f4e3ea1824` | 10 | 10 | 0 | 3 | 6 |

**OBS-WTI-E2-07**　candidate 的 `cutoff` 在 `execution-POLL-0`，candidate 的 `receiver-exit` 在 `execution-POLL-1`。原始受审头首轮 7/9 到达检查点，另外两个只留下通道中断与清理记录，不能证明具体原因，未计为预期拒签。重新以新根分别复验通过。首次失败仍在清单中。之后 #750 增加的合成响应分类不能回溯判断早期两轮。这里没有给出模型服务可用率。

`merged` 为 #749，`effects` 为 #750 受审头的两侧故障与正常对照，`final` 为 #750 合并提交，`published` 为 #751 合并后的实测版本。后两者均指仓库源码，不指线上发布。各组测试记录、源码版本、时间和工件信息均可逐行核验。

## 五、旧历史兼容对照

**OBS-WTI-E3-01**　另用真实 Core 旧查询库、可控的 Svc 合成分页夹具，在 #750、#751 受审头和 #751 合入版逐次运行 12 个条件。此部分不使用生产数据，也不计入真实服务正例。核对每份源文件内容清单，排除可重建查询索引。输入摘要、调用数、可见记录数及拒绝结果前后一致。

| 已知输入 | 观察与读端边界 |
|---|---|
| 201、2,000、2,001 个时间线事件 | 逐页收回 201、2,000、2,000 个。后两组提示窗口已达，最后一组另标明确截断 |
| 12 或 14 个匹配会话 | 都返回 12 个视图。提示相同，不推断第 13 个会话的存在 |
| 50 或 51 条提交 | 旧 EH 只请求首 50 条。两组都达上限，有可核对后续游标的一组另标截断 |
| 大于 8 MiB 的日志 | EH 的完整性维度为 PARTIAL 时，兼容层保留来源不足提示 |
| 4,001 个额外会话目录 | 旧索引在此夹具上漏掉匹配会话，结果标记来源不足。没有将该缺口还原为唯一原因 |
| 页间撤权、报告漂移、不可见实例 | 拒绝，不返回此前收集到的前缀 |

覆盖模式固定为 `BEST_EFFORT`，`denominatorKnown=false`、`complete=false`，一直保留 `LEGACY_UNSEALED`。已到上限与已证实截断是两个信号。此变更未增加读取次数、读取范围或历史回填能力。
## 六、这些结果能证明什么

下表按实施规范 §10 对读。没有用单一路径测试关闭整个 Program 的验收项。

| 证据 | 条款 | 当前可复核的范围 | 尚不能确认 |
|---|---|---|---|
| EVD-WTI-01 · OBS-WTI-E2-01…04 | ACC-WTC-001 | 固定 WIRE、向量、实栈角色间的编码交换与逐源核验 | 新角色与未登记的协议版本 |
| EVD-WTI-02 · OBS-WTI-E2-02…06 | ACC-WTC-002…003 | 首代、真实调用、模型重试、业务提交前后不确定的交接 | 每个写满、重启、旧写者与重投窗口，WEC 重入、独立唤醒或工具重发 |
| EVD-WTI-03 · OBS-WTI-E2-01…06 | ACC-WTC-004…005 | 两个新会话、两次直接派发、一个工具类型、模型请求响应和各阶段原件 | 多代归档与修复、同轮多根、委托、转交、人工办理、任意工具与提供方 |
| EVD-WTI-04 · OBS-WTI-E2-03…07 | ACC-WTC-006…009 | 封口、授权交集、断源、停发、两次读与独立签收、丢失及内容差异 | 所有并发竞态、共享用户、恢复后的授权、健康失败和零执行的全矩阵 |
| EVD-WTI-05 · OBS-WTI-E3-01 | ACC-WTC-010、ACC-WTI-015…016 | 合成旧格式的边界提示和拒绝 | 真实保留、强制删除、恢复、全量重建和容量目标 |

容量基准要求 10 个并发读端各读含 100 个 Agent、1,000 个会话、10 万事件、1 GiB 正文的实例。100 次样本首目录页 p95 不超过 3 秒，单流常驻内存增量不超过 128 MiB，聚合稳态吞吐不少于 20 MiB/s。该环境未做此压测。不能从三个目录时间推断达标。

配套检查包括 Core 在本次 #751 版本的关联回归 1,359/1,359，Harness 对应配对脚本 15/15 与适配器测试 93/93，Svc 隔离测试 24/24，Auth 隔离 16/16 和 OAuth 160/160。它们各自使用对应的测试环境，均不增加上表的实栈次数。Auth 的契约汇总为 45/46，既有 Prisma 文件 735 行超过 500 行上限。Harness fork 的 Issue lifecycle 和 Issue policy 检查有失败，另有专用运行器任务未完成。未改动这些检查的通过条件。

**生产未启用。** 本报告没有部署、变更现有客户或发放生产权限。Auth 生产切换的契约前置条件、正式来源和读端制品、具名授权、单一受控部署目标、恢复验证、独立签发与验收均需单独满足。不得将本次隔离客户、临时证书或测试入口用于共享服务。

## 七、如何复核

从包含本报告的 Core 工作树根目录运行以下命令。它核验本次观察文件的固定摘要、每条记录的原字节（含 LF）、顺序、场景、接受状态、版本关联和统计。它不连接任何服务。

```sh
node --input-type=module <<'JS'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
const sha = x => createHash('sha256').update(x).digest('hex')
const load = (name, expected) => {
  const data = readFileSync('docs/reports/workflow-trace-wti1/' + name)
  assert.equal(sha(data), expected)
  return data
}
const idx = JSON.parse(load('index.json', '430f1815a4845f8d9b7425ec74b1651df3be29d273e4a2833177659c53c00c60'))
const raw = load('observations.ndjson', 'd2a8625306932096e16323e7f7c0f4192330b6027cc648f6962e7f3e3277d876')
const old = load('legacy.json', '7d8a742c08664d5988969fc6620078a43019616624adb9097e8966e65a9d194b')
assert.equal(sha(raw), idx.checksums['observations.ndjson'])
assert.equal(sha(old), idx.checksums['legacy.json'])
assert.equal(idx.rows.length, 43)
const rows = raw.toString('utf8').split('\n')
assert.equal(rows.pop(), '')
assert.equal(rows.length, idx.rows.length)
const totals = Object.fromEntries(idx.outcomes.flatMap(Object.entries))
for (const [series, expected] of Object.entries(totals)) {
  const list = []
  for (const [i, record] of idx.rows.entries()) {
    if (record.series !== series) continue
    assert.equal(record.row, i + 1)
    assert.equal(sha(rows[i] + '\n'), record.sha256)
    const data = JSON.parse(rows[i])
    assert.equal(data.scenario, record.case)
    assert.equal(data.accepted, record.accepted)
    if (series === 'published') assert.deepEqual(data.versions, idx.sources)
    list.push(data)
  }
  const passed = list.filter(r => r.accepted).length
  const full = list.filter(r => r.result?.coverage?.complete === true)
  const receipts = full.flatMap(r => r.result.receipts)
  assert.equal(new Set(receipts).size, receipts.length)
  assert.deepEqual({examined: list.length, passed, incomplete: list.length - passed,
    full: full.length, receipts: receipts.length}, expected)
}
assert.equal(Object.values(totals).reduce((n, t) => n + t.examined, 0), rows.length)
console.log('Checked', rows.length, 'observations')
JS
```

这里的摘要用于核对已提交的脱敏输出。运行时的原件校验、签名验证和接收均在隔离域中进行。临时密钥及会话正文不随报告留存，离线摘要不能重新生成或独立验签原始回执。要重新验证全过程，请按[隔离实栈说明](../../examples/workflow-trace/README.md)固定四仓提交与可信输入，为每个场景创建新实例。两次早期中断不保证可以重现。比较成员、物理尝试、交付和拒绝条件，不能要求新运行复用旧实例、行数或回执。
