# G11 exact-generation recovery: a verified, bounded slice

## Scope and authority

This package verifies the recovery guard, REAP settlement/cleanup sequence, and their actual public entry wiring. Its original carrier is `397bb4025bed96f7dda69b077422fd86d5fe9c00`; the three guarded runtime modules are the reviewed `b32c66870b9b04d5bce343ea5d250090361616d1` changes. The public Router service and Product API adapter repair is `2cb8810759ee90a9988d8fdae68ff26d504cef62`. This package changes no installed application, production record, process, scheduler or governance file.

Preflight: REUSE / IMPLEMENTATION / BRIEF / DURABLE, accepted authority in base YES, authorized isolated verification surface YES, implementation allowed YES, production operation NOT_APPLICABLE. The user authorized continuation of proof repairs. Existing carrier governance applies; no later main-branch governance is imported.

The current governing authority is `docs/specs/AGENT_PROCESS_LIFECYCLE_HARDENING_V4.md` r0, accepted with implementation authority `contracts`. Its inherited C-015/C-016/C-017/C-019/C-023/C-024/C-025 govern this slice. V3 is superseded. V4-C027–031 permit a separately proven new-lineage cut while retaining an old unknown fence; they do not relax old-fence termination requirements. Current product decision D-008 / workspace-session model V3 and the architecture's cooperative shared-host qualification are also bound as context.

Three different kinds of evidence are kept separate:

1. Lean kernel checks the transition-system theorems.
2. Complete-function structural checks, actual production prototype/callback execution, and semantic negative controls bind a bounded set of JavaScript behaviors to the model.
3. File hashes and before/after checks identify the reviewed inputs and detect drift. Hashes are not semantic proofs.

This is not whole-application JavaScript refinement or a production deployment certificate.

## Definitions and proved properties

`Recovery/Model.lean` defines the record projection and its transitions. Let R mean that termination is child-real-exit or the REAP phase is shutdown-committed, exit-observed, or settled. Let P mean settled, recognized termination evidence, and (not R or a valid observed exit). Generic cleanup is permitted exactly when P holds and, if R or recovery is blocked, the latest registry-cleanup action succeeded.

All six recognized termination categories are represented: exact terminal/idle, exact started/idle, exact queued removal, child real exit, cancellation acknowledgement, and verified restart quiescence. Non-REAP evidence is not incorrectly made dependent on child exit. Privileged startup-quiescence production and its separate atomic settlement path are outside the modeled transition trace.

| Lean result | What it establishes |
|---|---|
| `cleanup_requires_termination` | An active durable fence can be cleared only with the defined settled termination proof. |
| `reap_cleanup_requires_real_exit_and_registry` | REAP/child-exit cleanup additionally requires a valid observed exit and latest successful registry cleanup. |
| `operator_without_proof_is_identity`, exact-snapshot/live-owner/nonunique lemmas | Failed operator guard conditions do not mutate the modeled execution record. Audit logging is outside this projection. |
| `reachable_reap_retains_responsibility` | In a mounted reachable process, committed REAP without observed exit retains matcher, durable fence, local fence, and unresolved result. |
| `reachable_settles_at_most_once` | The logical count of winning settlements is at most one, by induction over every defined event. |
| `step_preserves_winner`, `run_preserves_winner` | Any already-winning outcome and output remain unchanged under a step or arbitrary finite trace. |
| `parsed_outcome_beats_exit_fallback` | The parsed terminal snapshot present at real exit takes priority over termination-only fallback. |
| `missing_parsed_outcome_never_fabricates_success` | Without parsed outcome, real exit produces termination without business outcome. |
| `trusted_exit_cleans`, `registry_failure_keeps_fence` | Cleanup follows from the actual defined trusted-exit transition when registry cleanup succeeds; failure retains the fence. |
| `precommit_idle_settles_without_child_exit` | Trusted terminal/idle before REAP commit can settle and clean up without killing the resident child. |
| `other_generation_unchanged`, `other_handle_unchanged` | Pointwise exact-subject updates preserve other generations/handles. |
| `other_effective_blocker_retained` | Under a fixed effective visibility projection, another already-visible blocker remains. |

The central invariants are derived, not assumed: `wins = (settled ? 1 : 0)`, and `committed && !exitObserved` implies a retained unresolved matcher and both fences. Trusted callback occurrence and observed registry-CAS success are conditions for progress; successful cleanup is the conclusion of executing the transition, not an input assumption.

## Premises and limits

The model starts from an unknown execution in a mounted process, or a restart-lost record without a live matcher. Operator guard lemmas also quantify over arbitrary record projections, including settled records awaiting cleanup. A restart is not modeled as preserving an old private matcher/ownership flag.

The environment must supply authentic, exact correlation evidence and an authentic callback from the owned child. The idle event's trusted flag represents the existing receipt/session/turn/order/continuity/one-active-turn checks; the eligibility flag represents readiness, exact matcher/fence and generation ownership. None of these flags is a user authorization to manufacture evidence. Whole-function checks and executable fixtures exercise the actual producer/wiring paths, but do not formally prove the OS, RPC transport, identity minting or all JavaScript parsing.

The record transition is atomic in the model. Successful durable writes, store identity integrity, exact registry-CAS behavior, and absence of a process crash within that synchronous section are environmental boundaries. The pure conformance adapter is explicitly in-memory; real store/public-entry fixtures provide additional executable evidence, not a theorem of crash durability or filesystem correctness.

`output : Nat` is an opaque output-snapshot identity. The proof preserves that identity; it does not prove UTF-8 correctness, byte truncation, or the runtime's output bound. Pre-settlement parsed observations may change. Only a winning settlement is immutable; real exit selects the parsed snapshot then present. `wins` is a logical history count, not the length of a potentially trimmed 32-entry audit log.

Frame theorems update one exact `{agent,generation,handle,epoch}` subject and hold the effective visibility function fixed. They do not prove administrative abandonment, new-lineage cut generation, future dispatch isolation, or the admission projection itself. Raw UNKNOWN records are not an unconditional global admission block. The ordinary effective admission gate is still consulted after operator cleanup; another visible fence may reject startup even after the selected old fence is cleared.

No unconditional unattended liveness, wall-clock deadline, business success, OS/process-tree/tool termination, whole-application refinement, or deployment readiness follows from this slice.

## Code binding and executable checks

`checks/binding.py` and `checks/http_binding.py` extract complete selected functions and the complete public service/server callback blocks. They check ordering, early returns, the absence of an async gap on the successful proof-to-cleanup path, actual child-exit callback wiring, generation/ownership CAS, ordinary effective admission, strict HTTP recovery keys, trusted audit context, JSON-safe return projection and error mapping. They lex selected source constructs, not the full ECMAScript language; executable checks complement this limited structural analysis.

The pure driver imports the actual production Store/AgentProcess prototypes. It compares the Lean oracle's 2,352 guard states and 12 lifecycle scenarios with those methods, checks invalid timestamp classes and last-cleanup ordering, exercises 13 operator cases, and emits a fake child's event through the real `attachChild` callback. Its selected transaction/query adapter and shutdown seam are synthetic; no real child or business tool is started.

Eight isolated semantic controls must fail for their intended behavior: remove operator proof, remove store proof, remove generation matching, remove committed-matcher retention, ignore local-fence refusal, replace parsed-outcome priority, remove settle-once, and reintroduce public service property shadowing. These controls bypass hash/structural rejection and execute behavior. Import/setup failure does not count as a successful negative control.

The real public fixtures run all 21 checks: six published Router service cases, five authenticated HTTP cases, and ten existing Product API consumer/error-mapping cases. They use actual application construction/store/process code, controlled fake children, temporary data and loopback HTTP only. Authentication implementation itself is not Lean-formalized.

## Reproduce and audit

Use Lean 4.19.0, Python 3, Node, and the canonical fixture dependency lock. Install only this small isolated lock; the verifier never installs packages, starts production, or reads production responsibility data.

```sh
G11_DEPS_DIR="$(mktemp -d)"
cp formal/recovery/dependencies/package.json formal/recovery/dependencies/package-lock.json "$G11_DEPS_DIR/"
npm --prefix "$G11_DEPS_DIR" ci --ignore-scripts --no-audit --no-fund
python3 formal/recovery/verify.py --lean lean --node node \
  --dependency-root "$G11_DEPS_DIR/node_modules" --out /absolute/new/verification-output
```

The exact lock contains schemastery 3.18.1, cosmokit 1.8.2, standard-schema/spec 1.1.0 and croner 10.0.1. Both Mac and Linux reproduction use this same published dependency closure. The earlier installed sealed three-package runtime is not substituted for the canonical lock. A missing dependency is a setup failure.

The verifier accepts absolute tool paths or PATH names, records the physical compiler identity, sanitizes Lean source/search overrides, and creates new source, dependency and olean directories. It compiles and audits with `-j1 -DwarningAsError=true`. Its explicit import inventory permits only the six slice modules and their named standard-library dependencies. Proof source rejects escape constructs, custom axioms, placeholders, native decision, custom meta-programming and kernel options; the separately reviewed audit meta-program is validation tooling.

The compiled audit inventories every declaration by its defining module. A shared visited set computes the union of transitive axiom dependencies rooted at **every safe compiled declaration**, including every theorem and generated safe helper. Only `propext`, `Quot.sound`, and `Classical.choice` are allowed. Compiler-generated unsafe/partial runtime auxiliaries are separately inventoried; no theorem is exempted. This is one complete union-closure audit, not a claim that an exact minimal axiom list was recomputed independently for each declaration.

All proof, checker, context, runtime, test, locked dependency and executable inputs are hashed before and after. V8 records actually loaded file modules; any file outside the isolated snapshot is rejected, as is any unbound file inside it. Built-in Node modules are not external file inputs. Git head and dirty status are recorded. The output includes command argv/cwd/exit codes, logs, extracted functions, declaration inventory, loaded-file hashes, oracle, negative-control results and a machine-readable receipt. The source/audit gate self-test also rejects forbidden constructs and duplicate union/count records.

## Delivery boundary and historical evidence

The inherited guard and public-entry reports remain in `docs/reports/EXACT_GENERATION_RECOVERY_GUARD_20261201.md`, its JSON receipts, the REAP cleanup receipt, and `EXACT_GENERATION_PUBLIC_ENTRYPOINT_20261201.{md,json}`. They preserve old RED/new GREEN evidence and installation-byte qualifications.

The historical carrier still has known unrelated whole-package baseline defects: first-Agent issuance initialization and durable reload incompatibilities, plus an administrative-abandonment raw-fence expectation mismatch. Focused fixtures disclose their setup and do not turn those failures into whole-package PASS. The original three patched modules had separately checked installation preimages; the public entry additions are bounded, reviewed deltas, not evidence that the full carrier matches the running installed application. No production recovery has been enabled, no old UNKNOWN has been fabricated as complete, and no installed fence has been cleared by this verification work.
