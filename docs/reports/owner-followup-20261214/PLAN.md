# Core 第一阶段 Owner 跟进计划

## 范围和执行授权

用户在 2026-12-14 要求成对修复 Svc 与 Core，限定隔离验收，明确排除生产配置、部署及线上四案干预。授权原件由任务持有人保管，文本 SHA-256 为 `f4ea7fff1458a43f91a72cf2220058102b3b25f38fde7b53ae2ee40ba8f64013`。本阶段 Root 指派独立 Core 规格作者在 `mayf3/dsh-agent-core` 的隔离分支 `codex/owner-recovery-stage1-20261214` 撰写提案，限本目录两份记录及 [规格](../../specs/AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1.md)，一次本地提交。作者无权自审接受、改行为、推送、合并、访问真实执行环境或改动其他仓库。

## PREFLIGHT

[结构化记录](preflight.json) 固定起草基线与依赖缺口。Core 起草时主干及工作树为 `7a778a2ee8a24c5e09cba26d4b95b3a0e8076e87`，无待评审候选或基线差异。治理锁 `2.0.0-rc.3@c1fad8976e50e96adb27a4c7e2dd4f97bf2e899e`，本地采纳为 accepted。查阅 `AGENTS.md`、共享及本地规则、PREFLIGHT 与 AUTHOR，产品与外部依赖见规格第 3 节。主授权为空。WEC V5 处理首唤与恢复，PPR V2 处理准入前失败，GCR V2 处理子治理回流。它们均未裁决已送达后仍开放的原案如何受限处置。初始固定键相同并不保证目标相同，此项反例可直接核查规格第 5 节源码。无生产事实推断。现有受理、决策、接单、独立复测与原业务提交分别由原账本、Svc 和业务权威持有，继续复用，不创建第二案源、历史回填或持久映射桥。

`NEW / AUTHORITY_AUTHORING / EXEC_PLAN / CONTROLLED`。执行授权及文档写面有效。实施依赖为 `LOAD_BEARING`，当前实施、合并、操作均为 `NO`。起草完成后进入独立审查。只有两端授权进入各自实施基线，才对新的实施任务 `RE_PREFLIGHT`。单独审查意见、测试通过、提案或未合并分支都不触发实施。

## 受控执行和停止条件

1. 核对基线、隔离分支与空暂存区，核查两端源码，起草契约、失败条件及验收。禁止读取凭据、生产单据正文、会话或私人日志，不记录私人标识、路径、令牌或业务负载。仅保留公共对象坐标、合成场景与哈希。
2. 在仓库根执行 `python3.11 -IB .agents/tools/validate_governance_route.py docs/reports/owner-followup-20261214/preflight.json`、`python3.11 -IB .agents/tools/verify_governance.py --target . --require-accepted` 和 `git diff --cached --check`。复核前言、依赖状态、13 节、契约与验收双向覆盖、限定文件清单。仅按路径暂存上述三份文档，记录提交与规格摘要。校验失败只更正本轮文档，禁止跳过门禁或覆盖他人工作。
3. 发现授权冲突、基线影响、写面漂移、敏感信息或需扩大范围时停止相关动作并交还 Root。成功条件为固定三文档提交供独立语义审查。退回时修订后按影响重审。撤回限放弃候选或独立反向文档提交，禁止重置共享树。
4. 后续由非作者独立审查，仓库所有者或获明确授权的维护者单独接受并记录审查头、接受头及合入头。实施前核定两端精确主干和接受规格、宿主授权与独立证据源。隔离验收使用真实 Svc、临时 PostgreSQL、Core 路由与 Broker，执行规格第 10 节，分列阻塞复测、恢复准入、提交、业务完成和人工参与。阶段外的生产应用、旧进程调整、自开发或自升级均另议。

## AUTHOR 交接

`AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1` 为 proposed，主约束为 `AGENT_CORE_PRODUCT_ARCHITECTURE_V1`，外部权威见规格前言。仅在正式接受并生效后以 `contracts` 授权源码。必须先合文档。无部分替代、未决规范项或待作者代为裁决的 Owner 决策。共八项契约，全部有验收映射。校验通过后交 `REVIEW`，不宣称独立通过或业务验收。
