# Scheduler admission fairness repair — 2026-12-01

## Mandate and route

- Repository: mayf3/dsh-agent-core
- Base: 71d02e3c0d907d7b08f37fbefdb721b480bfab1b
- Branch: codex/workflow-core-reliability-20261201
- Authorization: Owner asked ChatGPT to directly fix and optimize the workflow audit findings; root delegated this bounded scheduler repair on 2026-12-01.
- Scope: prevent fixed definition-order starvation under a finite competing job set; preserve existing eligibility, occurrence identity, deadline, UNKNOWN, fence, latest-slot and catch-up policies.
- Effects: isolated source/tests/documentation and commit only. No production store/config changes, live dispatch, recovery settlement, service restart, or deployment.
- Route: REUSE / BRIEF / DURABLE / IMPLEMENTATION. Existing accepted Contracts remain the eligibility and persistence authority; inter-job candidate ordering was an implementation detail, not a frozen priority API.
- Authorities in base: SCHEDULER_TIMEOUT_OUTCOME_V3 C-001..003, C-007..012, C-017, C-021..030, C-033; SCHEDULER_SELF_HEALING_FROM_FEISHU_V1 C-SH-001..002; D-009.
- Product architecture: Scheduler retains occurrence ownership; no second Session engine, queue, or durable authority.
- Done when: actual Scheduler + JobStore regressions prove tail progress under saturation, restart continuity, and unchanged locked disable/revision/fence gates; focused existing scheduler regressions pass; independent review receives the exact commit.
- Expansion trigger: an accepted ordering contract conflict or changed occurrence/store semantics. Neither is needed by this repair.
- Merge readiness: pending independent review. Production activation: outside this task.

## Observed defect

At the base, Scheduler._tickOnce and startup catch-up walk persisted jobs in fixed order and stop admitting once concurrency is full. Sufficient recurring front jobs can occupy every available sweep and indefinitely postpone a tail job that remains eligible. A finite test with all jobs due again between sweeps exposes the defect without external services.

## Implementation decision

Order candidates by the position of each job's most recent durable occurrence in the existing occurrence array. Never-admitted jobs precede admitted jobs; ties retain definition order. A fresh admission appends its occurrence under the existing store lock, moving that job behind the still-waiting jobs on the next selection. Use the same ordering at startup. No new persistent cursor, scheduling field, priority API, or queue is introduced.

This uses the existing append order, not wall-clock timestamps (which can tie or move backwards). Definition edits/disable/reenable do not erase a job's prior admissions. Ordering is a pre-scan only: reserve still rechecks exact revision, enabled state, fence, uniqueness and due policy inside the lock.

## Bounded reasoning and assumptions

For a finite, stable set of N jobs, a continuously eligible job J can be passed by at most N-1 other successful admissions before it is oldest: each admitted competitor moves behind J in durable append order. Multiple slots consume a prefix of this order. Restart rebuilds the same rank from the same store.

This is an implementation argument, not a Lean proof or wall-time SLA. It requires continuing polls, available capacity, finite successful dependency/lock operations, a finite competing set and preserved occurrence history. Infinite new jobs, unavailable dependencies, disabled/revised/stale slots, unresolved UNKNOWN, host sleep and failed admissions remain governed by existing policy. The repair does not promise every historical slot executes.

## Verification

Tests use temporary JobStore files and a controlled invoker; no real Router/Agent/network delivery.

| Evaluation | Result | Purpose |
| --- | --- | --- |
| New fairness cases on unchanged base | 0 / 5 passed, exit 1 (expected RED) | Demonstrate the original starvation and its consequences |
| Identical cases with repaired selection | 5 / 5 passed, exit 0 | Saturation, tail progress, restart, concurrent disable/revision, UNKNOWN fencing |
| Focused existing scheduler regressions including those cases | 130 / 130 passed, exit 0 | Store/restart faults, latest-slot accounting, stale revisions, timeout reconciliation, terminal proof gates |

Exact source hashes, test file list, log paths and log hashes are in `SCHEDULER_ADMISSION_FAIRNESS_20261201.json`. Node v26.7.0 and croner 10.0.1 were used. The repository's tracked root node_modules symlink points to an unavailable temporary directory; an ignored package-local croner symlink reused the installed dependency read-only. No production code or data was modified.

## Ledger order and age semantics

C-026 explicitly requires admission append under the store lock. `src/occurrence-reservation.js` appends with `latest.occurrences.push(record)`. `src/store/store-migration.js` clones/maps occurrences without reordering, and `src/store/import-openclaw.js` preserves the existing occurrence array while replacing definitions. No current production scheduler path sorts or prunes this authoritative array. `src/store.js` retention trims only the separate runs.jsonl evidence log. Definition deletion preserves historical occurrence evidence. The repair therefore relies on a documented array append contract, not JSON object-key order. Any future authoritative occurrence compaction must preserve equivalent admission age or requalify this algorithm.

A never-admitted job remains oldest until an occurrence is actually appended. Rejected, stale, deduplicated or disabled candidates do not advance admission age. An admitted occurrence counts even if its later business result is UNKNOWN; the existing fence/in-flight gates exclude it until safely resolved. This is fairness of admission opportunity, not successful business completion, retry entitlement or historical-slot completeness. The N-1 argument assumes the existing single scheduler admission model with fresh durable state between sweeps; it does not establish distributed fairness for independently competing scheduler processes.

## Recovery entrypoint assessment (read-only)

At the base, production compose injects Router.resolveCallerCorrelation into Scheduler. Each tick performs trusted outcome reconciliation before new admissions; scheduler `src/occurrence.js` applies exact identity and terminal evidence gates. The optional independent timer in `packages/production-runtime/src/scheduler/auto-reconcile-runtime.js` uses the same deterministic readback and defaults off (`AGENT_CORE_FENCE_AUTO_RECONCILE=on` is required). These controls do not require an Agent conversation turn, but a timer cannot create missing process ownership or termination evidence.

Main Router startup constructs `consumeStartupQuiescence` without privileged startup nonce, binary hash, exclusive-window descriptor or challenge descriptor. Its root-custodied startup evidence verifier consequently does not authorize a plain restart to settle an unknown generation. Lost live ownership remains blocked with `runtime_restart_ownership_unavailable`; an EMPTY registry slot alone is insufficient proof of process termination.

The currently installed G11 runtime includes `operatorExactGenerationRecovery`, absent from this main base. This report does not endorse or exercise that installed entrypoint. Production rollout must preserve and separately review G11-specific behavior; replacing the installation wholesale with this main-based worktree would not be a safe deployment strategy.
