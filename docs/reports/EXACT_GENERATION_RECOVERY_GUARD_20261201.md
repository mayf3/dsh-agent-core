# Exact generation recovery evidence guard — 2026-12-01

## Mandate and coordinates

Owner authorized direct repair of the unattended workflow audit findings. The root reviewer delegated this bounded Core repair: refuse fence release without exact durable termination, retain UNKNOWN business history, test on isolated state, and provide a reviewable source commit. Production recovery, fence edits, process restart, actual ensureRunning, and deployment are excluded.

- Base: `21696607eab1d1f22db6261c711533f021e34255` in the production-dsh-agent-core Git repository.
- Branch: `codex/workflow-g11-recovery-guard-20261201`.
- Isolated worktree: `/Users/yanfenma/.codex/worktrees/workflow-g11-recovery-guard-20261201/dsh-agent-core`.
- Installed code observation: `/Users/yanfenma/.local/libexec/agent-core/app-g11-s4-b3-f9849097`.
- Scope: operator entrypoint, the reconciliation store's fence cleanup gate, and the directly dependent committed-REAP cleanup handoff; no new recovery authority, termination collector, or business replay path.
- Route: REUSE / BRIEF / DURABLE / IMPLEMENTATION. Mandatory review remains independent. Installation and live business acceptance are outside this evidence.
- Authority: accepted `AGENT_PROCESS_LIFECYCLE_HARDENING_V4` C-015, C-016, C-017, C-019, C-025; accepted `HR_RESTART_LOST_FENCE_TRUSTED_RECOVERY_SPEC_V2`; local recovery-first rule requiring proof before reopening.
- Done when: missing evidence never reaches mutation or ensureRunning, core refuses operator bypass, real durable termination plus cleanup can clear while preserving UNKNOWN, focused regressions pass, and independent review gets exact coordinates.

## Provenance and observed defect

The installed `operator-exact-generation-recovery.js` and `reconciliation/state-machine.js` are byte-for-byte identical to the base. Their SHA-256 values are respectively `bf13987ec0bf1f49a58914d53ba9add47c17722ab4dc27355b5c1ffc430534da` and `8d09acb8e7811782445a5cca4d36041c2fc174433aa7e408f6fc2abef0588c5d`. The bypass originated in `8ef526ea4471dab7e6dc21e3a43f88af80314217`; the selected base broadened its interpretation to historical generations.

Other installed dependencies differ from this Git base. No whole-installation commit identity is established, and the installation directory suffix is not treated as provenance. Tests against copied installed source must bind the actual loaded dependency hashes separately. This source branch is a narrow patch carrier; it is not a candidate for replacing the installed application wholesale or a large historical merge into current main.

The operator treated an EMPTY/non-owning current slot as termination proof for a historical unknown execution. It called markFenceCleared with an operator flag, bypassing the state-machine's blocked guard. Conversely, its unresolved-only lookup omitted already-settled records that still needed safe registry/fence cleanup.

The installed store has an additional generic durable projection validator and rollback in mutateRecord. A blocked+cleared projection can therefore be rejected there even though the higher layers attempted it. Tests must distinguish an attempted unsafe mutation from an actual successful production fence release. No production entrypoint has been invoked to test this issue.

## Intended repair and boundaries

Use the existing authoritative reconciliation snapshot to require settled, recognized termination evidence for the exact handle, Agent and generation. A child-exit/reap route additionally needs durable real-exit observation. A current non-owning registry slot can then support registry cleanup; it cannot substitute for missing termination. The core cleanup method applies the same evidence gate regardless of an operator flag and requires registry cleanup for an exit/reap or blocked cleanup record.

The operator may finish the cleanup of a settled active fence, but does not settle a missing business result, replay the old prompt, invent exit evidence, or fabricate success/failure. Ordinary ensureRunning remains the final admission gate after safe cleanup.

## Verification

All stores are newly created temporary fixtures. Installed-source verification copies code only and loads no production responsibility data, configuration, credentials, or runtime entrypoint. Fake ensureRunning records calls and applies the existing fence admission condition; it never starts a process.

| Evaluation | Result | Qualified meaning |
| --- | --- | --- |
| Nine new guard cases on original installed source copy | 0 / 9, expected RED | Original entry/core gates do not meet the explicit evidence contract |
| Identical nine cases plus four entrypoint cases after the two-file patch | 13 / 13, GREEN | Missing proof, exact ownership, successful cleanup, multiple fences and retries |
| Existing automatic recovery lifecycle tests against patched installed source | 18 / 18 | Normal late-idle, no resident-child kill, REAP and settlement paths remain usable |
| Existing no-replay tests against installed source, before and after patch | 2 / 3 in both | UNKNOWN/restart and unauthenticated quiescence cases pass; the same pre-existing abandonment projection assertion fails |
| Historical Git whole-package run after patch | 9 / 13 | Four restart fixtures still encounter existing historical storage incompatibility; this is not an all-green package qualification |

The original installed copy attempted markFenceCleared once for restart-lost + EMPTY and restart-lost + newer-generation cases, but the generic validator returned DURABLE_PROJECTION_INVALID. mutateRecord rolled back; every fixture durable byte and the memory snapshot remained unchanged, readiness stayed true, and ensureRunning was never invoked. This is measured defense in depth, not evidence of a successful production bypass.

After the patch, the same cases reject with TERMINATION_PROOF_UNAVAILABLE before markFenceCleared, with the same zero state change and zero ensureRunning. A direct operator flag returns false before attempting an invalid projection. A settled child-exit label without durable exit observation is also refused. Real durable exit plus registry cleanup can complete the exact old fence while retaining initialOutcome=outcome_unknown and lateOutcome=terminated_without_outcome.

The multiple-fence case proves that cleaning generation 23 leaves generation 24's UNKNOWN snapshot unchanged. The ordinary ensureRunning admission gate then refuses; the operator does not return recovered or audit spawned. Repeating generation 23 after its fence is cleared performs no new cleanup, no new ensureRunning, and no termination rewrite.

The unchanged no-replay mismatch is at unknown-fence-no-replay.test.js:113: the historical test expects raw activeFenceForAgent to retain an abandoned handle, while the installed projection omits it. It was reproduced in a separate original installed-code copy and is outside this patch. An exploratory combined suite including unrelated capacity-pressure tests exceeded 65 seconds; it is not counted as PASS.

The historical Git base also omits evictedRanges from its first-Agent issuance initializer. The recovery fixture explicitly seeds a complete existing-Agent issuance table in both environments; the same base still fails durable reopen before the affected recovery assertions. The installed-source copy passes all nine new cases with real temporary persistence. This limitation is why the branch is a patch carrier rather than an application release candidate.

Exact commands, source/test/log hashes, original installed hashes, and V8-observed loaded dependency hashes are retained in EXACT_GENERATION_RECOVERY_GUARD_20261201.json. These hashes bind the executed paths; they do not establish the identity or correctness of the entire installed package. Independent review and any production release remain separate.


## Independent review delta: post-commit REAP cleanup

The initial guard commit is `511f362b96e45237c611928a47b9558c9126bfc3`. Independent review found a concrete adjacent liveness regression that its 18 existing automatic cases did not cover: after durable REAP commit but before real child exit, exact terminal + idle settled the outcome and deleted the execution matcher. The new core gate correctly refused fence cleanup without real exit, but releaseFence ignored false and deleted the local fence. The later real-exit callback only enumerated retained executions and missed that handle, leaving its durable fence active indefinitely.

The same installed-source copy reproduced this window: one new real-parser/fake-child/durable-store case was RED. Before exit the local fence was absent and settlement had already occurred; after real exit, exitObservedAt was still null and the durable fence remained active. This is a newly measured blocker closure, not a reinterpretation of the earlier 18/18 result.

The minimal follow-up changes only `packages/agent-router/src/process/event-correlation.js`. Its carrier, installed and copied preimages were independently compared byte-for-byte (SHA-256 `47693d4d79af4e0643078e4f178bd341457b8418c07892d1a65d846f07af58bc`) before applying the same delta. Once the existing private REAP-committed handle is set, the matcher retains parsed terminal/output until the existing real-exit callback performs C-025 final settlement and cleanup. C-017 parsed-outcome priority is preserved: real exit produces late_completed with the existing output, rather than inventing a termination-only result. Late evidence before shutdown commit still cancels REAP through the existing path. releaseFence now keeps its local fence when the core refuses cleanup, while allowing removal of an already-cleared fence idempotently.

No previously settled business outcome is rewritten. This repair keeps the post-commit execution unresolved until the existing real-exit settlement owner can complete its prescribed order. The operator and core evidence gates remain byte-identical to the initial guard commit.

Verification: the exact new window is GREEN (1/1); the directly affected existing automatic recovery cases plus the new case are 19/19. Before real exit, local/durable fences remain present and no final settlement occurs. After real exit, the callback durably records exit, preserves late_completed and its output, records registry cleanup, clears only the exact fence, and survives durable reopen. There is one settlement, one prompt, and zero forced signals in the fixture. No unrelated suite was expanded.

`EXACT_GENERATION_RECOVERY_REAP_CLEANUP_20261201.json` binds the new preimage, patched source, test definitions, executed log hashes, and observed loaded modules. The original guard receipt is retained unchanged as historical evidence. The earlier whole-package and installed abandonment-projection limitations still apply.
