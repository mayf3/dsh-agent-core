# Scheduler admission fairness — independent review, 2026-12-01

## Decision and coordinates

**PASS for the stated finite, eventually stable competing-job population.**
No blocking defect was found in the bounded ordering change. This review does
not establish production readiness, dynamic-arrival starvation freedom,
successful business completion, a wall-clock SLA, or a Lean refinement of JS.

```text
SPEC_GOVERNANCE_MODE = REVIEW
REVIEW_KIND = AFFECTED_CONTRACT
REVIEW_TARGET_HEAD = 5d54bee50eccd07ced12718b1a12cb968593a5ba
BASE_HEAD = 71d02e3c0d907d7b08f37fbefdb721b480bfab1b
CURRENT_BASE_HEAD_AT_REVIEW = 71d02e3c0d907d7b08f37fbefdb721b480bfab1b
REVIEWER_ID = ChatGPT /root/lean_alignment
AUTHOR_ID = ChatGPT /root/core_recovery
AUTHOR_INDEPENDENCE = PASS
ASSURANCE_LEVEL = DURABLE
REVIEW_SCOPE = DELTA
SCOPE_REASON = Bounded least-recent-admission selection repair and directly dependent persistence/eligibility paths.
AUTHORITY_REVIEW = PASS
PRIMITIVE_BOUNDARY_REVIEW = PASS
CONTRACT_REVIEW = PASS
EVIDENCE_REVIEWABILITY = PASS
MANDATE_SCOPE_REVIEW = PASS
BASE_IMPACT = NONE
BLOCKERS = 0
SPEC_GAPS = 0 for this bounded implementation repair
MERGE_READY = YES for the reviewed bounded source delta
OPERATION_ALLOWED = NOT_APPLICABLE
```

The Owner authorized direct audit repairs; root delegated an independent review
and a separate persistent review record. The reviewer did not author the
ordering change. This record is not an acceptance action, a Product Contract,
or a deployment/recovery mandate. It is recorded in an isolated worktree based
on the reviewed head, without editing the author's active checkout.

## Conditional mathematical argument

Fix a waiting job J and a time after which the competing job identities form
a fixed finite set of size N. Its relative definition order remains stable.
Let `last(K)` be the index of K's latest durable occurrence, or -1 if K has
never been admitted. Sort by `(last(K), definition_order(K))`, exactly as the
new helper does. Let B be the set of competing jobs before J in that order.
Initially, `|B| <= N - 1`.

Assume J stays enabled and due, has a runnable agent, no active fence or
nonterminal occurrence, and the same candidate remains acceptable at locked
reserve. The engine keeps polling with its valid exclusive admission lease;
scans and required dependency/store operations complete; usable slots recur.
Every scheduling admission uses the ordered scan, and the retained occurrence
array keeps its authoritative append order across writes and restarts.

If a competitor K is successfully admitted before J, the reserve appends K's
record at the ledger tail. K's new index is greater than J's fixed previous
index; this also holds when J is never admitted and its index is -1. K is
therefore behind J on subsequent scans and cannot overtake J again while J
waits. The current precomputed scan contains each job at most once, so it
cannot immediately reuse K in the same scan. Thus each successful competing
admission while J waits removes one member of B and introduces none.

After at most N - 1 such admissions there is no competitor ahead of J. At the
next usable admission opportunity, a completed scan reaches J and its locked
reserve succeeds under the assumptions. In a sequence of available successful
admission opportunities, J appears by opportunity N. Disabled, fenced,
not-yet-due, rejected or deduplicated competitors may be skipped; they cannot
consume a successful admission indefinitely under these assumptions.

This is a bound on competing successful admission events, not elapsed seconds
or timer ticks. A completed business effect is a separate event. An admitted
occurrence that later becomes UNKNOWN still contributed its durable admission
age; its existing fence must be resolved by the accepted recovery policy.

Finite capacity alone is insufficient. Continuing polls alone is insufficient.
The target must remain admissible through the reserve recheck, dependencies
must return, and capacity must actually become usable. Clock jumps, changed
nominal slots or schedule revisions can invalidate the continuous-admissibility
premise even when a UI still describes the job as enabled.

## Source-to-assumption mapping

All line references below refer to the reviewed commit above.

| Needed property | Actual source / accepted contract | Assessment |
| --- | --- | --- |
| Stable total candidate order | `packages/scheduler/src/admission-order.js:10–18` | Latest ledger index with explicit definition-order tie break; no timestamp ordering |
| Fresh state between ordinary scans | `scheduler.js:248–266` | Load, then trusted reconciliation, then ordered candidate scan |
| One occurrence of each job per scan; capacity check before reserve | `scheduler.js:266–325` | One candidate per job; capacity break; failed/deduped candidates continue |
| Same ordering after restart | `scheduler.js:140–155,400–426` | Lease / upgrade / load / recovery precede sorted startup catch-up |
| Serialized reserve and actual admissibility | `occurrence-reservation.js:15–88` | Latest document is read under mutation lock; revision, enabled, fence, nonterminal, due and runnable checks precede append |
| Admission raises ledger age | `occurrence-reservation.js:88` | `latest.occurrences.push(record)`; accepted SCHEDULER_TIMEOUT_OUTCOME_V3 C-026, lines 309–312, explicitly requires append under the lock |
| History survives ordinary migration | `store/store-migration.js:121–139` | V2 history is cloned/mapped without reordering |
| Definition import preserves history | `store/import-openclaw.js:344–348` | Existing occurrence array retained while definitions are replaced |
| Single live admission engine | `scheduler.js:134–197` | Engine lease checked before admission; lost/unverifiable lease halts admission |
| Existing failure isolation and safety gates | SCHEDULER_SELF_HEALING_FROM_FEISHU_V1 C-SH-001 / C-SH-002; reserve and tick paths | Ordering does not grant retries or weaken UNKNOWN, revision, fence or failure classification |

The accepted occurrence contract authorizes source implementation
(`implementation_authority: contracts`). No frozen inter-job priority contract
was found in the affected authority. This repair changes candidate order while
retaining the accepted occurrence identity, latest-slot, retry, catch-up,
atomicity and fence rules. Future compaction/reordering of authoritative
occurrences must preserve equivalent age or requalify the argument.

## Dynamic-arrival counterexample and scope

“Finite at every instant” is weaker than the required population assumption.
Using the actual new helper, start with a previously admitted `target`. On each
round keep only `target` plus one never-admitted new job, select the first job,
append its occurrence, and retire that new definition before adding the next.
The active population is always two, yet every newcomer has index -1 and sorts
before the target's old nonnegative index.

The reviewer executed six rounds against the actual helper and observed:

```text
selected = new-0, new-1, new-2, new-3, new-4, new-5
active_job_count = 2
target_reselected = false
```

The construction extends indefinitely. Therefore arbitrary ongoing creation of
fresh job identities is outside this repair's starvation-freedom claim. The
author's report already explicitly excludes infinite new jobs. This is a
documented limit, not a blocker against its finite stable-set scope. If the
desired product obligation later includes starvation freedom under unbounded
arrivals, the selection design and its authority/verification must explicitly
cover that stronger obligation.

## Executed review evidence

The reviewer independently compared all three `tested_sources` SHA-256 values
in the author's receipt to the reviewed source files: all matched. The five
new real Scheduler + JobStore tests were then executed independently:

```bash
node --test packages/scheduler/test/admission-fairness.test.js
```

Result: **5 tests, 5 pass, 0 fail, exit 0**, using the review shell's Node
v25.6.1. Fixtures use temporary stores and a controlled invoker; they cover
saturation, restart continuity, concurrent disable, concurrent revision and
UNKNOWN fencing. No live Router/network/Agent was invoked. The author separately
records 130 passing affected regressions under Node v26.7.0; this reviewer did
not rerun those 130 or mislabel that result as independently executed.

The dynamic-arrival example used the actual helper in a separate in-memory
Node process. It neither wrote a production store nor modified job definitions
in a live service. The pure experiment demonstrates the precise excluded
assumption, not a production starvation observation.

No new Lean file was introduced. The mathematical argument and code mapping
are explicit review evidence; a kernel-checked theorem about an isolated model
would still require a separate refinement argument for these JS/store paths.
The svc-workflow Wake Lean models cover different functions and cannot serve
as proof of this scheduler repair.
