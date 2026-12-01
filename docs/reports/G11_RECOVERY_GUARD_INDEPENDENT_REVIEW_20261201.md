# Independent review — exact-generation recovery guard

## Frozen review coordinates

- Reviewer: `/root/scheduler_code`; author: `/root/core_recovery`. The reviewer did not author the affected code.
- Review target: `511f362b96e45237c611928a47b9558c9126bfc3`.
- Patch-carrier base: `21696607eab1d1f22db6261c711533f021e34255`.
- Mode: REVIEW / AFFECTED_CONTRACT / DELTA / DURABLE.
- Mandate: root requested independent static review and evidence verification of the bounded G11 guard; no author-worktree change, installed-code change, runtime recovery, process restart, or PostgreSQL operation.
- Authority: accepted `AGENT_PROCESS_LIFECYCLE_HARDENING_V4` C-015/C-016/C-017/C-019/C-023/C-024/C-025 and `HR_RESTART_LOST_FENCE_TRUSTED_RECOVERY_SPEC_V2`; local recovery rules. This review does not create product authority.

## Initial result: one blocking adjacent regression

`G11-REVIEW-001` — **CONCRETE_REGRESSION**, affecting source-patch publish readiness (`NO`). This is a statically derived reachable sequence, not a claim of an executed production incident.

**Source.** C-025 requires exact real exit, durable settlement, exact registry cleanup, then durable fence release and admission reopening. C-017 preserves winning outcome/output. The new proof gate is necessary and must remain.

**Counterexample against the frozen target and installed dependent source.**

1. A real unknown execution reaches `performUnknownRecovery`; `process/event-correlation.js:409–419` commits shutdown, changes the registry slot to REAP, then starts graceful shutdown. `process/shutdown.js:126–149` enters DRAINING and awaits shutdown response/real exit. DRAINING does not freeze parser intake.
2. Before real child exit, exact terminal plus idle arrives. `event-correlation.js:185–195` calls `settleLate`, then `finishExecution`, then `releaseFence`. The settlement moves a `shutdown_committed` reap claim to `settled` (`reconciliation/state-machine.js:354–355`) but has no real exit observation yet. `finishExecution` deletes the handle from `this.executions` (`event-correlation.js:238–252`).
3. The new `hasSettledTerminationProof` correctly refuses fence clearing because that committed REAP lacks `exitObservedAt`. However `releaseFence` ignores the false return and deletes the process-local fence (`event-correlation.js:287–293`).
4. When real child exit subsequently arrives, `process/spawn.js:146–205` snapshots only `this.executions`, then records exit/cleanup for that list. The removed handle is absent, so its durable real-exit and registry-cleanup facts are never recorded. The registry can reach EMPTY and the child EXITED while this durable fence remains active.
5. `process-registry.js:224–229` still correctly refuses new admission, and the operator's new evidence gate also correctly refuses the record without real-exit proof. This sequence can therefore strand the responsibility after the actual child has exited.

**Impact.** The stricter guard exposes a missing dependent callback handoff: successful real exit no longer completes cleanup in this window. The issue is confined to the changed guard's directly dependent path; Svc/mainline Core repairs and unrelated work remain independent.

**Minimum closure.** Preserve responsibility and parsed evidence for the exact REAP handle through the actual exit/registry callback; a false durable-clear result must not remove its local fence. Real exit must complete that handle's exit/cleanup path while preserving parsed terminal/output precedence. Do not replace real exit with idle, remove the durable gate, replay old work, or affect another handle. Add one bounded fake-child + real durable-store regression for this precise time sequence. The existing automatic-recovery test for late evidence after claim but before shutdown commit does not cover this after-commit window.

**Bounded repair interpretation.** C-023 addresses normal late evidence; C-024 defines the pre-commit cancellation point; C-025 orders post-commit real exit before durable settlement and cleanup. Retaining the matcher and parsed evidence after the private REAP-committed handoff, then settling through the existing real-exit callback, fits this sequence. No cited clause requires immediate durable late settlement in the after-commit window. This is an existing-contract repair, not a new evidence kind or settlement authority.

## Independently checked evidence and positive findings

- Frozen operator SHA256: `e541b921485c472ea66b9b46087038704405a23d1e8e2b5540b547c37a2e782b`.
- Frozen state-machine SHA256: `f12c451241727bb4151dbc2e35444225bc33eb6f8f508c96a5a88e4a1a5944ef`.
- Compared installed `packages/agent-router/src` with the isolated installed-source copy: 48 JavaScript source files identical; only the two declared guard files differ.
- Read the 13/13 installed-copy guard results and all nine new test definitions. Verified exact identity checks, absence of an `await` between successful ownership/proof reads and synchronous cleanup, UNKNOWN retention, explicit missing-proof rejection, settled-fence inclusion, other-fence admission rejection, and duplicate recovery refusal.
- Read the existing automatic-recovery result: 18/18 passed. These observations remain valid for their executed cases; they do not cover the new blocking after-commit time sequence.
- Read no-replay results: 2/3 after the patch, with the same abandonment-projection failure present in the unpatched installed copy. This is not relabeled as a new guard regression or as a full PASS.

## Required correction to the original defect claim

For the unproven restart-lost fixtures, original installed code attempted `markFenceCleared` once, but `persistDurable` rejected the projection with `DURABLE_PROJECTION_INVALID`; `mutateRecord` restored the preimage. Both memory and durable bytes were unchanged and spawn count was zero. The new operator rejects before that call with `TERMINATION_PROOF_UNAVAILABLE`.

The review therefore does **not** claim a demonstrated successful unauthorized production fence release in the original installed implementation. Its generic projection validator/rollback are existing protections. The new proof gate adds earlier explicit refusal and stronger store-level evidence checks. Tests use synthetic records and simulated process seams, not live production recovery.

## Boundaries and next action

The historical Git base is a narrow patch carrier, not a verified whole installed-application identity or a replacement release. Four existing reload failures in the historical package and the unchanged installed abandonment-projection mismatch remain outside any full-package PASS claim. Installation and live business acceptance are not evaluated.

Initial `BLOCKERS=1`; `SPEC_GAPS=0`; `SOURCE_PATCH_PUBLISH_READY=NO`; `WHOLE_APP_RELEASE_READY=NO`; `OPERATION_ALLOWED=NOT_APPLICABLE`. Parent confirmed the adjacent sequence is blocking and authorized only the minimum dependent repair. Next: author fixes this sequence while retaining the proof gate; reviewer checks the affected delta and bound RED/GREEN evidence. No broad rescan or new production operation is needed.


## Final affected-delta recheck — blocker closed

- Final reviewed implementation: **`b32c66870b9b04d5bce343ea5d250090361616d1`**, parent `511f362b96e45237c611928a47b9558c9126bfc3`; author worktree clean.
- Review method: independently read the bounded delta, test definition and RED/GREEN logs; revalidated source/test/log/coverage hashes. No additional test run, live process, production recovery, or installed-code change was performed by this reviewer.
- `G11-REVIEW-001`: **CLOSED** at the final reviewed implementation. The initial finding and its exact sequence above remain as history.

### Closure and accepted behavior

The only additional production-code change is two small hunks in `packages/agent-router/src/process/event-correlation.js`:

1. `trySettleExecution` now retains the matcher and parsed terminal/output once `recoveryReapCommittedHandle` names that exact handle. This private field is set synchronously only after the durable shutdown commit and exact registry REAP CAS. The existing real-exit callback therefore still receives the handle and keeps parsed outcome precedence. Normal late evidence before commit retains its existing behavior.
2. `releaseFence` now keeps the local fence when the authoritative store refuses clearing. It may remove a stale local copy after a false return only if the exact durable snapshot is already cleared. A thrown persistence error still exits before local deletion.

The durable termination and registry-cleanup gates are unchanged. No idle event is relabeled as real exit, no new evidence kind/settlement authority is introduced, and no old prompt or tool operation is replayed. The final event-correlation SHA256 is `854cd7f7e900535b765a97d790ce34b8f5fcdb7812462f0b0181cf6430c8babd`. Its preimage in the Git carrier and installed source was independently verified equal: `47693d4d79af4e0643078e4f178bd341457b8418c07892d1a65d846f07af58bc`. The tested installed-copy file and final Git file are byte-identical.

### Executed evidence verified by the reviewer

The new regression drives the existing real AgentProcess/parser/durable-store code with a fake child. It injects exact terminal+idle after committed REAP and before the child-exit callback. Its final source SHA256 is `121a4e996da720e805b3b7c80c6156736e18a4a1c3d9138df58860b41bf1fdc6`.

| Bound run | Result | Independently observed diagnostic |
|---|---|---|
| Prior guard / new window test | 0/1, intentional RED | Local fence missing; one settlement before exit; durable fence still active after exit; exit fact absent. |
| Fixed window test | 1/1 GREEN | Local/durable fence retained before exit; zero early settlements; real-exit callback records exit then clears; late_completed retained. |
| Fixed affected automatic suite | **19/19**, no failures/skips | Existing 18 automatic cases plus this window pass. |

The new test also asserts winning output retention, exactly one settlement, one original prompt, zero kill signals, ordered exit→settlement→registry cleanup→fence cleanup, and preserved outcome/clear state after durable-store reopen. This is isolated mechanism evidence, not a live production-exit or business-acceptance claim.

The original 13/13 operator/store guard evidence remains bound to unchanged guard files and unchanged directly used dependencies; it is not counted as freshly rerun. The previous 18/18 automatic result is now supplemented by the final 19/19 affected run. Unchanged historical reload and abandonment-projection failures remain limitations, not new PASS results.

Verified the final delta receipt `EXACT_GENERATION_RECOVERY_REAP_CLEANUP_20261201.json` (SHA256 `4534255c72f77f15e296a187cdbd2cb5b32f2d58831cd20aa38b164e00995f87`): all 38 observed loaded source modules match their tested installed-copy hashes, all 38 installed preimage hashes still match readback, all four test-definition hashes match, all three run-log hashes match, and both V8 coverage hashes match. The two original production guard hashes are unchanged. Initial evidence verification also matched all 44 loaded-source readbacks, seven run logs and four coverage files from the original guard receipt.

Relevant run-log SHA256 values:

- RED: `adfd92abe751f1fd4d2af0841202f5a4ef1be3b3b1998d43a8725fa3daee1f9b`.
- GREEN: `a7672b88eae447b26871ffe928a00d3f6fe3b774ed7917318d85ec5f187562a5`.
- Affected 19-case regression: `c1381dc5765affcac884d2881750c321746447b9c717b7056cf68e77b2f16d21`.

### Final bounded disposition

`AUTHOR_INDEPENDENCE=PASS`; `AUTHORITY_REVIEW=PASS`; `CONTRACT_REVIEW=PASS`; `ACCEPTANCE_COVERAGE_REVIEW=PASS` for the bounded repaired surface; `EVIDENCE_REVIEWABILITY=PASS`; `REVIEW_SCOPE=DELTA`; `OPEN_BLOCKERS=0`; `SPEC_GAPS=0`; `SOURCE_PATCH_BRANCH_PUBLICATION_REVIEW=PASS`.

`MAIN_MERGE_READY=NOT_APPLICABLE`; `WHOLE_APPLICATION_RELEASE_READY=NO`; `PRODUCTION_OPERATION_ALLOWED=NOT_APPLICABLE`. The outcome supports publishing the independent source-patch branch for review/reuse. It does not authorize deployment, live fence edits, production recovery, replacing the installed application from this historical carrier, or merging the carrier wholesale into main. No further review expansion is required for this bounded delta.
