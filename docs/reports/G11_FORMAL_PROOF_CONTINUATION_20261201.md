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


## Scope update from actual entrypoint binding

The authorization section above is the initial preflight snapshot. Binding the real caller revealed that a duplicate Router service property selected the private registry cleanup helper instead of the guarded operator. Under the user's existing direct-repair authorization, this round additionally repairs that existing service entry and its authenticated HTTP consumer. It does not create new recovery authority or operate production.

Runtime source commit 2cb8810759ee90a9988d8fdae68ff26d504cef62 removes the shadow and adapts the strict two-field request, trusted audit principal, JSON-safe existing response shape and existing error categories. Root independently reviewed both source deltas, the actual service/HTTP fixtures, and the consumer tests. The baseline cleared only the in-memory REAP slot; its durable fence remained active and no replacement was observed. The reports preserve that precise consequence. Clearing one valid old fence followed by another fence's or disabled-Agent's startup refusal remains a refusal, not complete recovery.

The old wire shape is grounded in the existing registry implementation, HTTP forwarding and consumer tests. No separate accepted exact-generation HTTP schema was found; none has been fabricated. The complete installed Router/API files differ from this historical carrier. Their relevant recovery blocks were compared, and both full preimage diffs are retained in the entrypoint report.

## Completed independent proof and runtime verification

- Proof source: 3f94830e0cd39f7993d3252daf99ddeb819649d3 (23 files under formal/recovery).
- Author evidence: 49f351326c08a9fc2c737b8adf555b69476b437d.
- Runtime source: 2cb8810759ee90a9988d8fdae68ff26d504cef62.
- Clean integration head actually executed: 0f1e8365e0138f227e485efe598d48c0792e797b.
- Root output: /private/tmp/g11-proof-root-review-20261201-q3q6qltc/evidence.
- Root receipt SHA256: 3bf404d8a17af01d0eff53443c0f4b75e6abbe6aaf33e7bc1a220dfe4614be33.
- Root complete CLI exit: 0. Git was clean at both start and end, with the same HEAD. The exact command, tool identities and every subprocess exit/log digest are preserved in the receipt.

The final unified version compiled all six Lean modules with Lean 4.19.0, one worker and warnings as errors in a fresh source/olean snapshot. It inventoried 461 safe declarations and 633 compiler-generated runtime auxiliaries; every safe declaration is a root in the full union transitive axiom closure. Only propext, Quot.sound and Classical.choice occur. There is no theorem exclusion or custom safe axiom. Root additionally enumerated all 59 handwritten named theorems and checked that each appears in the safe compiled inventory. Generated helpers are not presented as additional independent product claims.

The actual implementation checks passed 23 whole function/entry blocks, 2,352 guard combinations with 16,466 assertions, 13 operator cases and 12 lifecycle scenarios. Real published service, authenticated loopback HTTP and direct API consumer regressions passed 21/21, with zero failures, cancellations or skips. Eight semantic mutants failed for their intended behavior. Source/audit checker self-tests passed 22 checks, and the tightened public-shadow acceptance predicate passed four additional checks.

The final run bound 160 source/context/dependency/tool inputs and 77 actually loaded file modules. All original and snapshot inputs stayed unchanged. Unknown outside-snapshot file loads are rejected. Relative to the author's full candidate, exactly the three reviewed checker files differ; the final root run executes those strengthened files together with all proofs and runtime checks. The remaining 157 inputs match the candidate.

Fixtures use fake Agent/DSH children and temporary state; Lean, Python, npm and Node verification processes do run. A zero real-child count describes the application execution fixture, not absence of operating-system processes used by the verifier. No production process, fence, responsibility data, service or installed source was changed.

## Independent review chain and retained failed predicates

/root/lean_alignment independently reviewed all five mathematical modules and current V4 clauses; the file hashes were identical when rebound to this source commit. /root/scheduler_code independently reviewed the verifier, compiled-root union audit, snapshot/dependency and loaded-file checks, then recomputed candidate logs/input hashes. Root independently reviewed runtime wiring, fixtures, source binding and the final clean execution. Their exact review records are retained alongside the root receipt.

The verifier reviewer found one real blocker: a public-shadow negative gate could mistake a setup error for a semantic failure. The final gate now requires the exact live-REAP ERR_ASSERTION, expected LIVE_GENERATION_OWNERSHIP, and typed same-test diagnostic facts rawCleared=true, REAP to EMPTY, durable fence active. ENOENT, missing diagnostics and wrong states are rejected by the self-test. The blocker is closed.

The author's original full candidate remains accurately labeled dirtyAtStart=true and uses the earlier gate. Its old three checker files, raw logs and separate narrow delta receipt are preserved. It is not relabeled as the final clean run. The independent root receipt above is the complete execution of the final consolidated verifier. Raw TAP logs retain reporter whitespace so their recorded hashes remain valid.

## Reproducible dependencies and CI

The canonical fixture lock is formal/recovery/dependencies/package.json plus package-lock.json. It contains exact Schemastery 3.18.1, Cosmokit 1.8.2, Standard Schema Spec 1.1.0 and Croner 10.0.1 with official npm tarball URLs and SHA512 integrity. Standard Schema is part of the complete declared closure even when not loaded as runtime code. Isolated npm ci with scripts disabled and the real package imports succeeded; the final root run uses that complete installation, not production node_modules or stubs.

The new CI copies those same two lockfiles into a fresh RUNNER_TEMP directory, uses empty user/global npm configurations, installs from the official registry with ignore-scripts, and passes the explicit dependency-root to the same verifier. The workflow and pinned Lean archive installer passed independent source review. The automatic trigger is only codex/workflow-g11-recovery-guard-20261201; manual dispatch also exists. Permissions are read-only, checkout credentials are not persisted, Actions/Lean/Node are pinned, and no production workflow is present. No required branch protection was configured.

Linux execution is a separate observable result in GitHub Actions for the published standalone commit. See the final delivery's run link and the branch's Formal proofs check; local results are not represented as Linux results. CI preserves receipts and logs as an artifact.

## Exact conclusions and remaining premises

The central reachable invariants and rank-free recovery safety are derived from the transition definitions, not assumed as final conclusions. Non-REAP trusted terminal/idle evidence remains valid without requiring child exit. Committed REAP retains unresolved matcher/local/durable fences before real exit; parsed outcome takes precedence at exit; registry cleanup failure retains the fence; a winning settlement and output identity remain unchanged.

The model assumes authentic exact correlation/owned-child evidence, trusted eligibility and registry-CAS observations, store identity integrity, and successful atomic record transitions. It does not prove operating-system or tool-tree termination, crash-durable filesystem behavior, general JavaScript refinement, HTTP-auth security or end-to-end unattended liveness. Output is an abstract identity rather than a byte/UTF-8 bound. The frame's effective visibility projection is fixed; V4's separate trusted new-lineage cut and administrative-abandonment policies are not silently removed or newly proved.

The historical carrier's unrelated first-Agent initialization, durable reload and administrative-abandonment baseline differences remain documented. This branch is a bounded patch/proof delivery and must not be treated as a release-equivalent current-main or installed whole application. There is no new authority to manufacture termination evidence or clear production UNKNOWN records.

Independent evidence: docs/evidence/recovery-proof-integration-20261201/.
