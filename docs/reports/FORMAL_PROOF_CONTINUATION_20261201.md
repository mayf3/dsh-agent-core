# 形式化证明续修与集成记录

## 当前授权与范围

用户在本次任务明确要求“那你继续修复形式化证明”，承接前一轮“直接改了，优化了，解决这些问题”的源码修复授权。本记录沿用当前修复 PR 的目标，新增可重现证明及代码对应检查；不产生产品新语义、接受记录或生产操作权限。

- Repository: `mayf3/dsh-agent-core`
- 本轮隔离集成父提交: `85d754c4184e5d1de362a5110ac646665e203e1b`
- 观察到的 main: `71d02e3c0d907d7b08f37fbefdb721b480bfab1b`
- 隔离工作树: `/Users/yanfenma/.codex/worktrees/workflow-core-formal-integration-20261201/dsh-agent-core`
- PRIMARY_AUTHORITY: SCHEDULER_TIMEOUT_OUTCOME_V3 C-026 与 SCHEDULER_SELF_HEALING_FROM_FEISHU_V1 C-SH-002；调度排序的已有实现与独立条件公平性评审。
- AUTHORITY_ACTION = REUSE
- PLAN_LEVEL = EXEC_PLAN（独立证明切片、集成复核、同一 PR 交付）
- ASSURANCE_LEVEL = DURABLE（证明可信度及持续检查，独立复核）
- ROUTE_STAGE = IMPLEMENTATION
- MUTATION_AUTHORIZATION = VALID（上述用户请求）
- ISOLATED_WRITE_SURFACE = YES
- IMPLEMENTATION_ALLOWED = YES（仅证明、检查、证据与非 required CI）
- OPERATION_ALLOWED = NO（没有生产部署、恢复或状态写入）
- SPEC_GAP_DEPENDENCY = NONE（本轮不改变既有 Contract 含义）
- MERGE_READY = NO（待新证明的编译、实现对应与独立复核）
- 现有 authority 的 paired-merge、外部接受文件等边界保持原状态；本轮不把文档存在当成这些前提已成立。

## Gap 与完成条件

源码修复已有执行测试，但对应关键算术、有限进展与恢复状态性质尚缺少与这些源码一致的 Lean 证明。文件哈希只能绑定版本，不能替代实现精化。

DONE_WHEN：本仓库新增切片从实际定义的转移推导结论；Lean 4.19.0 干净编译与全部可审计声明的传递公理白名单检查通过；实际实现绑定与有意义的负控通过；前提与未证明范围明确；独立审阅通过后提交并更新当前源码 PR。EXPANSION_TRIGGER：发现当前证明依赖错误的产品语义、假证据或无法闭合的实际实现对应；只暂停受影响断言，不扩大为产品重设计。

## 执行阶段

1. 独立切片：分别建立模型、关键不变量/进展定理以及实际代码检查，保留前提。
2. 集成：root 审阅切片的定义和假设，复跑干净验证，核对修改未触及运行时源码或生产状态。
3. 持续复核：新增 GitHub Actions，对 PR/main 执行固定 Lean 版本、实现绑定及负控；输出回执。此 job 不设置 required branch protection，不代替语义审查或生产验收。
4. 交付：保持当前 PR 与 standalone G11 分支的既有边界，公布定理、源码坐标和残余前提。

## CI 工具链来源

`formal/ci/toolchain-linux.json` 记录官方 Lean 4.19.0 Linux release 的精确 URL、asset ID、尺寸与实测 SHA-256。安装脚本只向新目录写入，下载后先校验摘要再解包；复核器再次确认 Lean 版本。摘要是从官方 HTTPS 下载的实际字节计算的，不称为上游签名或可重复构建证明。

## Integrated proof review

The initial MERGE_READY=NO above is the preflight snapshot. Root independently reviewed the complete model, verifier, source binding and conformance at `19abf8feed8e469d91bb7e922c47ce37d1cbe39f`, then ran the full CLI from that clean tree: exit 0. The 13 proof/implementation/tool inputs exactly match the author's committed slice and stayed unchanged during verification. Runtime packages and package manifests are unchanged from `85d754c4`.

| Executed check | Result |
| --- | --- |
| Lean 4.19.0 explicit theorems, including helper lemmas | 34 |
| All safe compiled declarations audited | 180 |
| Generated unsafe/partial implementation helpers separately inventoried; no theorem excluded | 136 |
| Actual logical axioms | propext, Quot.sound, Classical.choice only |
| Lean vectors / real JavaScript helper comparisons | 1,279 / 2,558 |
| Actual extracted tick / startup / reserve methods | 8 admissions per entrypoint; first 7 jobs distinct |
| Helper / structural / invalid-Lean negative controls | 5 / 7 / 2, all detected |
| Actual newcomer prefix, distinct from forall-n theorem | 128 steps |

The source-level review is PASS_CONDITIONAL_SCHEDULER_MODEL_AND_BOUND_SOURCE_CHECKS with no open slice blockers. The proof derives rank descent from append and minimum selection, preserves the order of remaining batch candidates, and proves at most N-1 successful competing admissions. Fixed finite identity/tie-order epoch, retained append history, exclusive scheduling, continuous target admissibility, successful dependency operations and available future capacity remain explicit premises. No full JavaScript refinement, filesystem/lease proof, wall-clock SLA or business completion is claimed.

The review closed ambient Lean path isolation, theorem exclusion and before/after source-hash checks. See [independent execution](../evidence/scheduler-proof-integration-20261201/verification.json), [semantic review](../evidence/scheduler-proof-integration-20261201/review.json), and [model/premises](../../formal/scheduler/README.md).

The independently authored CI source review passed; see [CI source review](../evidence/scheduler-proof-integration-20261201/ci-source-review.json). Actual Linux CI and final PR readiness are recorded against the exact published head in PR715 Checks and its review record; they are not inferred from the local result.
