---
spec_id: AGENT_CORE_WORKFLOW_EXIT_RECEIPT_V1
status: accepted
accepted_by: Root in the delegated technical maintainer role under CTR-SOD-003(C)
accepted_date: 2026-12-28
accepted_at: "2026-12-28T10:24:25Z"
accepted_reviewed_head: dd054e046e97c0a39791b0749227b8b2a850941e
accepted_proposal_spec_sha256: 43c5ff0133a88a68baca7ed8d2aa21f42b7cad9eeee8bd84b661619565980668
independent_review_result: ACCEPT
independent_review_blockers: NONE
independent_review_sha256: dd31c5f852fd8da6eba2e1b5c17fe1ed8e8f64b86a51fa181e39b1c4002ac594
acceptance_delta_class: lifecycle_provenance_only
semantic_delta_from_reviewed_head: none
acceptance_authority_basis: >-
  The existing delegation covers bounded reliability, isolation and
  attribution work. Scope is a continuation of an exact original child
  observation by the same trusted Router package. No elevation, recovery
  grant, signal authority, retroactive recovery or production operation.
  Non-author review rejected the initial historical D-006 reference and
  accepted the corrected D-008 proposal. Implementation requires merge to
  the authority branch following independent final-head review.
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: NEW
repository: mayf3/dsh-agent-core
authoring_base: 99552c85cf228771a758c8337528f9d3cec3b698
scope: [prospective-native-workflow-exit-receipt]
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_WORKSPACE_SESSION_MODEL_V3
  - AGENT_PROCESS_LIFECYCLE_HARDENING_V4
  - AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5
  - AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2
  - AGENT_CORE_WORKFLOW_STALE_REENTRY_V2
  - AGENT_CORE_TRUSTED_NATIVE_TOOL_POLICY_V1
  - DSH_NATIVE_ARM64_RUNTIME_V1
external_authorities: []
supersedes: []
superseded_by: null
owners: [mayf3]
---

# Preserve exact child exit across a Workflow crash

## 1. Goal

Allow a new Visit to reach its original assigned Agent after the previous Visit advanced during a crash. Preserve the unknown outcome of the interrupted native turn. Do not repeat its command.

## 2. Scope and non-goals

Prospective, admitted Workflow deliveries under the existing Router on one trusted native Darwin arm64 runtime. Only a pre-registered observer of the original child and its Router can preserve the existing `child_real_exit` fact. No operating authority, signals, PID adoption, HR exception, grant, alternate writer, new ingress, operator recovery, business judgment, retry policy or external effect reconciliation. No change to the policy on unarmed work.

## 3. Authority and dependencies

This is the separately accepted supervisor receipt extension contemplated by Process Lifecycle V4 §13. C-013, C-015 through C-020 and C-023 through C-026 still apply. The original owner observes the exact generation through its own pre-bound kernel subscription. This is distinct from reconstructing ownership after a crash. The whole-host proof in HR_RESTART_LOST_FENCE_TRUSTED_RECOVERY_SPEC_V2, administration, chat isolation and V4-C027 through C031 are unchanged. Current Decision D-008 retains one Agent process, Workspace and native Session ownership. The observer runs no Agent and makes no routing decision. The Workflow ledger owns Visit retirement. The Router store alone owns turn settlement. The trusted runtime wires them privately. Release must independently satisfy the accepted native closure and installation controls.

## 4. Current State

`STATE-WXR-001` — Source at the authoring base, 2026-12-28 10:16 UTC. A new Router can see an inactive slot and a closed Visit while the old Agent remains fenced. See `OBS-WXR-001`.

## 5. Observations

`OBS-WXR-001` — At that revision, the process exit callback in `packages/agent-router/src/process/spawn.js` has the parsed outcome and the exact child. A dead parent cannot run that callback. In `reconciliation/startup-recovery.js`, records without durable exit retain the missing ownership block. The periodic health path in `index.js` can invoke `operator-exact-generation-recovery.js` on an unresolved record. Its cleanup primitive in `reconciliation/state-machine.js` requires settlement first. These are source observations only.

## 6. Claims and assumptions

`CLM-WXR-001` — SUPPORTED by `EVD-WXR-001`. Joint business and execution observations need independent origins. The same closed Visit can coexist with a live or dead old execution. Even two confirmed exits do not distinguish a parsed terminal from no terminal. No contrary evidence known within this failure model.

Assume a trusted single-writer local store that the Agent cannot modify, intact runtime and kernel, regular local filesystem, authenticated existing native pipes and a direct child without a delegated execution tree. There is no promise for host failure, lost disk writes, simultaneous loss of the observer, untrusted writers or arbitrary external effects. Unproved premises MUST refuse this path.

## 7. Evidence relations

`EVD-WXR-001` — `OBS-WXR-001` SUPPORTS `CLM-WXR-001`. The durable record lacks both original process ownership and the parser's transient state. The observation is reproducible on the specified source and does not establish which executable is installed.

## 8. Decisions

`DEC-WXR-001` — Under the existing non-expanding reliability delegation, use one narrow, one-shot continuation of the original Router's observation. Require an independent positive Visit settlement before consuming it. Reject a timeout, a PID census, a guessed success, an ad hoc cleanup or a new request under another identity. Preserve the two existing authoritative stores and the current attempted-work policy. Do not give the observer its own control API or general recovery authority.

## 9. Contracts

### CTR-WXR-001 — Establish observation before a prompt

Only the trusted composition for a native `managed_tx` Workflow delivery may arm. Require the active exact AgentProcess, its direct child object, ownership token and original PID, same generation, live READY entry and intact prompt boundary. Use the same sealed runtime executable and locked native component. No environment-selected code, elevated identity, inherited credentials or Agent-supplied path. Select no record by PID.

For a new turn the original Router may reserve one exclusive, empty, private local slot next to its own persistent store. Under its existing authority an unprivileged, bounded part of the same Router build may inherit only the slot descriptor and single-use control channels. It MUST attach kernel exit notifications to the original Router and child before prompt transport. Recheck the direct parent relationship across registration. Require positive registration acknowledgment before arming. Recheck live ownership and prompt admission before writing. Require a subsequent native receipt for the exact prompt on that same child's original pipes. No prompt already in flight may be armed. Registration failure may only leave the ordinary V4 path without the new proof. A failure of the authoritative pre-write store update MUST prevent the write.

Bind the reservation durably before any prompt byte, in the same store preimage as the write-attempt marker. Bind the store identity, runtime epoch, Agent, generation, unique handle, session, caller request, prompt identity, instance and Visit, original file identity and a fresh unpredictable single-use value. Use a closed optional reservation, with a commitment to the value. The record must never contain the value, PID, process object, ownership token or text. A bare reservation proves neither delivery nor exit.

### CTR-WXR-002 — Preserve parser precedence and the original death facts

The original owner MUST make publication permanently unusable before accepting a possible terminal into correlation, including buffered replay. If cancellation cannot be established, it MUST NOT correlate through this boundary. A received terminal can never lose to this receipt. Ordinary authoritative exit and cleanup retain V4 order. After cancellation the observer cannot recreate a usable slot.

Only two positive, unambiguous exit events on the original registered kernel objects permit publication to the inherited slot. The original writer and exact child must both have exited. On timeout, observer failure, missing acknowledgment, cancellation, short or conflicting data, loss of either observation or unsupported platform there is no usable receipt. An observer cannot read or write the authoritative stores, accept a target after startup, issue signals, establish outcome, deliver a prompt or perform cleanup. The sole payload is the original one-use value. The receipt is evidence only. Creation, waiting, descriptors, concurrent observers, record bytes and retained files MUST have hard bounds. Missing capacity is visible and cannot replace pending evidence. Reclaim only owned, consumed or abandoned staging slots without concurrent publication or unauthorized deletion. Regular private files, exact length, owner, mode, link count, directory and original file identity are required. No symlink following.

### CTR-WXR-003 — Join after Visit retirement and commit exactly once

Use the normal enabled, unpaused reconciliation pass, including when no new work is due. There is no new scheduler. Before opening business ingress ordinary V4 restoration MUST install every old fence. Only the original, validated Workflow ledger's fresh full replay may supply a unique delivered attempt with `SETTLED`, `reconciled` and `business_commitment_observed`. Require exact instance, Visit, attempt/request, Agent, session, native message and handle. Both Router indexes must select one matching record. Workflow retirement never supplies process termination. Neither fact establishes success of the old turn.

The current Router alone MUST validate the exact reservation and exit observation against the restored V4 preimage. Require a retired epoch, a unique interrupted active fence with positive admission and written native receipt, `outcome_unknown` originating at restart after prompt write, a blocked missing-ownership record, no prior outcome, terminal evidence, settlement, REAP, shutdown, cancellation, abandonment or conflicting live ownership. A different record or an overlapping slot cannot be cleared. Recheck synchronously at the commit boundary. Ignore proposals from public callers. Changes during a wait, pause, read failure, malformed or stale input, or ambiguous linkage forbid release. A later stable enabled pass may reconsider only newly usable evidence.

One existing store CAS MUST retain the original initial unknown and atomically record `terminated_without_outcome`, `child_real_exit`, the exact registry cleanup, cleared fence and bounded audit for that handle. A failed durable write leaves the old preimage blocked, without a notification. A repeated observation or restart cannot repeat the settlement, release another fence, upgrade a result, retry a command or generate a prompt. A new Visit goes through all original admissions. Other blockers remain effective. The old request and its historical outcome remain queryable under normal retention. Only a distinct admissible request can proceed.

### CTR-WXR-004 — No blind cleanup loop

Unresolved restart loss with no new trusted evidence MUST remain visible with its cause and recovery responsibility. The health watch must not periodically try an operator clear on it, resubmit, spawn or rewrite unchanged fault state. Retain bounded threshold handling and the existing governance escalation boundary. Repeated observation does not replenish any budget. The operator entry may not treat an empty slot as proof. No new background worker polls for receipt files. The ordinary pass must give each eligible outstanding record a bounded fair opportunity, conditional on a stable runtime, accessible stores, available dependencies and recurring enabled passes. Make no claim of progress under perpetual failure.

## 10. Acceptance

### ACC-WXR-001 — Observation and precedence

- Contracts: `CTR-WXR-001`, `CTR-WXR-002`
- Method: formalize the distinguishable traces before refactoring. Exercise the actual bound native child, interrupt both sides in both orders, lose the observer, withhold registration, alter the slot and race terminal correlation.
- Environment: isolated Darwin arm64 with attributable kernel binding, private temporary store, independent verifier and no live target.
- Required evidence: original pre-write registration, positive receipt, terminal veto, both kernel events or explicit absence, bounded resource cleanup and fault mutations.
- Expected result: only the exact double loss without earlier terminal acceptance can publish a usable observation. Standard V4 still handles normal completion.
- Failure condition: an unattached observer, wrong generation, partial file, substitution, timeout, replacement PID or a parsed terminal can authorize a release.

### ACC-WXR-002 — Composition and progress

- Contracts: `CTR-WXR-001`, `CTR-WXR-002`, `CTR-WXR-003`, `CTR-WXR-004`
- Method: replay actual Router and Workflow stores through the normal engine. Observe loss before the original submit response, ordinary retirement, a new Visit for the same Agent and another cold open. Inject bad links, missing exits, pause, active slot, unknown business result, repeated unchanged observations and store failure.
- Environment: isolated native stack and real constrained PostgreSQL. Separate controlled fault cases from actual model submissions.
- Required evidence: ordered versions, original bytes, exact attempts, restoration preimages and postimages, admitted and rejected requests, settlement and stage counts, unmodified older records and independent implementation review.
- Expected result: one retirement plus one trusted observation permits a future Visit. A missing premise preserves the old block. No repeated operator cleanup. Original request is never reissued.
- Failure condition: synthetic release, unearned progress, wrong history, unbounded blind retry, collateral effect, or claiming business acceptance from process admission.

## 11. Alternatives and disposition

An empty registry and old PID are not death notifications. A parent-only callback cannot outlive its process. A wider operator declaration, an unrelated Agent or changing the traffic plane would change the safety problem. A second orchestration service would duplicate existing authority. All are rejected.

## 12. Migration, compatibility and rollback

Additive optional evidence only. A version without this producer or reader leaves the turn subject to ordinary V4. Older stores without reservations and all historical unarmed cases remain ineligible. No backfill, wholesale recovery or proof inferred from upgrade. Older readers must safely ignore the reservation and understand durable `child_real_exit` settlement. Never roll back authoritative history. Independent release controls must pin the exact code, native component and private storage boundary. This document grants no deployment or live recovery.

## 13. Open questions and result

No open product-policy decision. No partial supersession. The proposal is ineffective until independent exact-head review, delegated acceptance, independent final-head review and merge to the authority branch.
