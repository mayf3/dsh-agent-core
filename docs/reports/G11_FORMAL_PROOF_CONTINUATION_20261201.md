# G11 形式化证明续修与集成

## 授权、坐标与停止条件

用户要求“那你继续修复形式化证明”，承接已授权的 G11 recovery 源码修复。此任务只增强已审阅三文件补丁的证明与复核，不改变恢复权限或执行生产恢复。

- Repository: `mayf3/dsh-agent-core`
- 隔离父提交: `397bb4025bed96f7dda69b077422fd86d5fe9c00`
- 已审阅运行时补丁: `b32c66870b9b04d5bce343ea5d250090361616d1`
- 原 carrier 基线: `21696607eab1d1f22db6261c711533f021e34255`
- 隔离集成工作树: `/Users/yanfenma/.codex/worktrees/workflow-g11-proof-integration-20261201/dsh-agent-core`
- PRIMARY_AUTHORITY: `AGENT_PROCESS_LIFECYCLE_HARDENING_V4` 在本父提交中 accepted/contracts，承接 C-015/C-023/C-024/C-025；V3 为 superseded 历史。
- AUTHORITY_ACTION = REUSE
- PLAN_LEVEL = BRIEF
- ASSURANCE_LEVEL = DURABLE
- ROUTE_STAGE = IMPLEMENTATION
- MUTATION_AUTHORIZATION = VALID（上述用户请求）
- ISOLATED_WRITE_SURFACE = YES
- IMPLEMENTATION_ALLOWED = YES（仅模型、验证、证据与非 required CI）
- MERGE_TO_CURRENT_MAIN = NOT_APPLICABLE（历史 carrier，不能整包合并/部署）
- OPERATION_ALLOWED = NO
- DONE_WHEN = 窄模型证明、实际 guard/REAP 路径对应、负控、干净编译及公理审计完成并经独立复核；结果提交至原 standalone 分支。
- EXPANSION_TRIGGER = 真实实现对应不成立或证明扩大为未经授权的恢复/准入语义；仅暂停受影响结论。

## 必须保留的解释边界

V4-C027–031 允许精确可信 cut 后的独立新执行链保留旧 UNKNOWN fence；这不改变旧 fence 的 termination proof 和清理要求。本切片证明 exact-generation operator 与既有 REAP 收尾路径，不声称所有原始 UNKNOWN 无条件阻止任何新执行，也不证明其他 cut/admin abandonment 机制。

原 carrier 全应用已知基线失败仍按上一轮记录保留。当前安装包的三个前像曾逐文件对应此补丁；这不等于整个 carrier 与安装包一致。正式入口、权限、真实 child/tool 终止与 durable projection 仍各有既有责任，模型不制造现场终止证据。

## 复核入口

`python3 formal/recovery/verify.py --lean PATH --node PATH --out PATH`。CI 仅在原 standalone 分支 push 或人工 dispatch 时执行，使用 Lean 4.19.0、固定摘要的官方 Linux release 与 Node 26.7.0，保留执行回执；不设置 required branch protection。

## 集成证据

待完成后绑定精确证明提交、独立复核与 CI run；未执行的结果不记 PASS。
