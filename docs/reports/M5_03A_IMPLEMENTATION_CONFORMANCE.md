# M5-03A 委派读与极性核验记录

## 授权、计划和运行前提

以 [Core #722](https://github.com/mayf3/dsh-agent-core/pull/722) 合入的 `58e443759e8c15f8870cb9b4eef5d28384a1fc67` 为实施基线。依据[已接受的委派规格](../specs/AGENT_CORE_WORKFLOW_DELEGATION_PROJECTION_POLARITY_V1.md) CTR-M5A-001..007，路由为 REUSE / EXEC_PLAN / CONTROLLED。先验证对端版本和受信调用路径，再接入预检、投影及探针，最后执行双锚差分、真实对端隔离互操作、基线对照与独立固定头复审。提交、树和 CI 信息由实施 PR 记录。

- [Svc #153](https://github.com/mayf3/svc-workflow/pull/153) 接受的接口规格在 `d8366c7e966899f47066e716e16cc30d17bc198d`。[Svc #154](https://github.com/mayf3/svc-workflow/pull/154) 合入 `8949e0ea9a6675a8d0dc061d665888b22c3e18e3`，与审查头 `61649f1363a7afd71b652e43ce63cede181586c3` 同树 `477573999a8670402a745775ec0036f1ad8817e7`。Product V14 和 Architecture v0.4.8 在原有读权限之外仅允许受信的新增通道。沿用 Svc 的当前原生主体与访问分类。
- 运行时只接受可信启动方提供的 `workflowDelegation` 配置。未配置时不提供此委派服务。只有受信父进程可持有 `workflowDelegationAccess`。授权方须先配置同域、受限的实际主体与服务证书、会话登记、摘要许可、可撤销的 Svc Grant 和独立核验者。未完成注册或失去注册服务一律关闭委派，不允许退回模型直接读。
- `resolveTask(turn)` 必须以实时的 Agent、进程代次、Turn 和非主任务 Session 查独立的当前登记。仅在确认普通任务时返回显式 null。未知应抛错或返回 undefined。委派登记返回 `coordinates.js` 的闭集，含精确实例、Visit、双方 Principal、目标 Session、用途、绑定和摘要策略。禁止依据会话前缀、提示、Agent 自报或旧回执合成。投影发放者和探针使用独立的非委派 Turn。
- `channel` 与 `verifierChannel` 分别使用配置的 HTTPS 回环地址、专用 CA、客户端证书与私钥、按当前实际 Agent 取得自身直接令牌的 `tokenFor`。可在隔离测试中注入受信函数。禁止由模型或子进程注入。业务生产配置、真实主体和证书登记不在此变更内。控制面过载、时钟不可信或配置异常须停用委派。进程内签发及探针服务对已接收的原始 ID 设 65,536 个上限，耗尽时拒绝再签和新探针。句柄不落盘，重启或离开本次 Turn 后须重新签发。

## 实施与验收

| 验收项 | 控制与可复核结果 |
|---|---|
| ACC-M5A-001..002 | `parent-rpc-relay.js` 从真实进程提取相关性，`reconciliation/current-turn.js` 核对活动槽位、记录和实时执行。Broker 在 HTTP 与 LOCAL 分流前拦截委派详情及等效读取。实际主体每次通过身份目录反向核对。隔离 1630c051 两次预检均拒绝，零普通详情请求。授权正例仍经原生凭据和权限路径，可见性不由参与关系决定。 |
| ACC-M5A-003..004 | 同一次 snapshot-v1 成功读校验当前 assignee、版本、Visit 和服务签发元数据。只保留不可变绑定及八字段投影。RFC 8785 有限值域重算 SHA-256。每次消费前后核对实时 Session、任务、身份、期限和受信的一次性相关决定。覆盖未知字段、错误摘要、错误身份、旧代次、状态漂移、再转发、过期、超时与原句柄撤权。 |
| ACC-M5A-005..006 | 97cab340 受控探针独立于业务写者。HTTP 404 及服务请求、判定 ID 后由不同的实际 Principal 经独立通道取得两种关联 MATCH。空与非空的有序协助单和计数精确保持，写入与 HR 记录为零。对监测器另注入写与升级作为正控。缺任一互证、重放、错配或不确定时输出 unknown。 |
| ACC-M5A-007 | Lean 4.19.0 两份输出按原始 SHA-256、场景数及内容核对。极性 6/6、组合披露 16/16。模型的逻辑 ID 映射为隔离 UUID。作用域和独立许可为测试输入。版本和摘要变更由受控对端重算，比对实际消费结果。 |
| ACC-M5A-008 | 另以合入的 Svc 真实发布路由执行 8 次受审计调用。协作者两次预检拒绝，主责成功签发并消费，独立探针收到 404 和两次 MATCH，撤销后的新 epoch 拒绝再次消费。核对 PG 中原始记录、摘要和相关 ID。业务事件、命令与协助单无增量。 |

## 复现

在独占、无真实凭据且默认禁止出站的临时环境中执行。使用临时 HOME、单独的回环端口、只监听私有 socket 的临时 PG16 和一次性 TLS 身份。不得以内网、生产数据库或真实身份回退。

1. 按照锁文件离线安装依赖，补齐仓库所需的 Harness peer。测试环境为 Node 26.7.0 和目标 Node 25.6.1，pnpm 11.7.0，Harness 源坐标 `514ab7b0029141b88c807704764d0d3e1eea1da4`，dsh-tools 0.1.0-rc.8。指定 NGC_HARNESS_ROOT 为配套原生构建副本。测试临时端口和目录通过外层沙箱映射，旧测试里的 /tmp/home、/tmp/ws 也定向到独占临时目录。
2. [原锚](https://github.com/mayf3/primitives/tree/8e608dc618980a7208844643541e0ba426c17b4c/domains/agent-workflow/lean) 构建 AgentWorkflow.M5Oracle，按 mustAllow、mustReject 各自顺序输入 allowed、verifiedRejection、unknown，直接调用 oracleStdin。与 `test/identity/m5-delegation/polarity.jsonl` 比原始字节。[第二锚](https://github.com/mayf3/primitives/tree/5a389dc9aa233e8014522565d68321c200d87240/domains/agent-workflow/lean) 直接调用 M5DistributedOracle.emit，完整 SHA-256 `686c2f2b29127d5208e02bb0c28ff9d878d894ee1348cbed73c06282019311da`，提取 core. 前缀行核对 core.tsv。六行按契约映射，两个 fail 在 JS 仍分别为 fault 和 safetyViolation。
3. 在仓库根目录运行 `node --test --test-concurrency=1 packages/production-runtime/test/identity/m5-*.test.js packages/production-runtime/test/identity/workflow-delegation.test.js`。指定 M5_TEST_PORT 与 M5_TEST_TLS_DIR，提供 ca.pem、server 和 client 各自的 .pem 与 .key，服务端 SAN 为 127.0.0.1。缺网络夹具时的跳过不算通过。
4. 参照 [Svc 的隔离测试说明](https://github.com/mayf3/svc-workflow/blob/8949e0ea9a6675a8d0dc061d665888b22c3e18e3/tests/m5_delegation_transport/README.md)。使用独立驱动包，复用该固定版一字未改的 src、migrations、测试模块和 Cargo.lock。驱动清单仅禁用无关二进制，保留 lib 和依赖。将原 tests/m5_delegation.rs 与本仓 `packages/production-runtime/test/identity/m5-delegation/peer.rs.txt` 顺序拼入驱动的 tests/core_peer.rs。隔离环境另设 NODE_BIN 和 M5_CORE_PEER 为 Node 和本仓 peer.mjs 绝对路径，运行 `cargo test --locked --offline --test core_peer -- --exact core_peer --nocapture --test-threads=1`。临时令牌和 PEM 通过管道传送。未运行任何生产程序。

## 既有断言修订与证据边界

对 58e44375 和候选使用同一环境及 12 个相关测试文件。基线 138/141，3 处旧预期与已接受规则冲突。按 SCHEDULER_CONTROL_PLANE_RELIABILITY_V1 第 143–176 行，将传输未知和结构化未知均改为断言只调用一次 create 和一次相同 logical_key 的 list，仍为 STILL_UNKNOWN，并补确定性错误原样传递。按 AGENT_CORE_AGENT_SESSION_MESSAGING_V2 第 399 行及既有停止屏障，已结束和伪造 Turn 在到达网关前必须失败。无改动 Scheduler 业务逻辑、CORE-1 受保护的三份源码或探针哈希。

IMPLEMENTATION_CONFORMANT 仅覆盖以上坐标和隔离场景。真实的任务登记来源、凭据链、跨机时钟、授权撤销传播、业务接单和恢复均须独立核验。未实施线上激活、部署或验收。

## 固定头复审后的补证

在 1bc88302 复核中发现登记未知与确定失效共用拒绝分支。现在查不到可信登记、登记格式异常均返回 unavailable，已确认不再受委派返回 denied。消费前和确认期间均测试，均无披露。额外核对 404 的错域、错实例和错探针，两个互证均使用原注册关系查对。对同一签发的相同字节、根、版本和时窗，实际 validateTransportMorphism 返回 MATCH。仅撤去独立披露许可后，传输回执完全相同，消费仍拒绝。

以上 8 次审计后，使用同一非参与者在同一隔离库内追加 4 次受信调用。GLOBAL_WORKFLOW_READER 的预检拒绝，普通详情 GET 为 0。增加 GLOBAL_WORKFLOW_AUDITOR 后预检允许，原生 GET 一次返回 full。委派态再签发请求均为 0。另以独立未委派身份及预登记反向许可分别挑战快照，前者 masked，后者能读但不是当前主责，两者均无投影。共 12 项审计、一次原始签发、零业务增量。

测试分两组。目标 Node 上 148 项，包含 12 份原测试与身份接线。Node 26.7.0 上 16 项，包含 TLS、投影、极性与两份模型差分。首次结构检查发现顶层测试目录超出既有目录例外，已按既有 identity 边界组织，复核无新增违规。初次移动后临时沙箱少列 identity 目录元数据，管道提前关闭。补齐该精确路径的只读元数据后重跑通过。
