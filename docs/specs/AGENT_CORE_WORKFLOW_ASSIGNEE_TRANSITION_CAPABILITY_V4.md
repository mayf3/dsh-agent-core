---
spec_id: AGENT_CORE_WORKFLOW_ASSIGNEE_TRANSITION_CAPABILITY_V4
title: Workflow instance commands and stable dispatch identity
status: accepted
accepted_by: mayf3
accepted_date: 2026-12-31
accepted_reviewed_head: 587482511b943a14830a72e5460cf699b96d54fa
accepted_reviewed_sha256: 66d61357c11ff78def7d4ce8052a0e20952145331659d99f800b407a3e3743f9
acceptance_review_verdict: PASS
acceptance_authority: "Owner acceptance of PR #793 after independent review"
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
repo: mayf3/dsh-agent-core
date: 2026-12-31
candidate_base: 6f19154062c6e1065ac863a77b75aa4afe49448e
scope: [workflow-instance-execution, managed-routing, trusted-command-identity]
governed_by: [AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V2, AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5]
external_authorities: []
supersedes: [AGENT_CORE_WORKFLOW_ASSIGNEE_TRANSITION_CAPABILITY_V3]
superseded_by: null
owners: [mayf3]
---

# Workflow instance commands

## 1. Goal

A second invocation for the same dispatched command must address the same service receipt, including after a lost response, restart or legal change of execution attempt.

## 2. Scope and non-goals

One instance-execution tool with four operations. No new model parameters, public protocol, grants, business ledger, automatic retry, scheduler or production permission. Command deduplication covers a single service principal and source Visit. It does not certify downstream external effects, cross-Visit deduplication or business delivery.

## 3. Authority and dependencies

This is a standalone whole successor. It replaces the invocation boundary of predecessor DEC-003 and the dispatched CAS resubmission guidance of DEC-004 and CTR-008. The prohibition on automatic retries remains in force. The product architecture retains the process-external identity boundary. Execution Control V5 owns attempts. Owner Obligation Workflows V2 owns managed routing and durable business effects. The service owns receipt matching, admission, CAS, events and enforcement. Existing error tables, schemas and operation inventory are frozen at the candidate base.

## 4. Current State

STATE-ACT-001. At the candidate base the service transport can derive keys, but ordinary instance writes use a new key for each call. This is a source observation only.

## 5. Observations

OBS-ACT-001. On 2026-12-31, inspection of `packages/broker/src/{capabilities/workflow/execute,transport/command-key,transport/http}.js` at the candidate base showed four POSTs using the boolean flag. Only the in-call authentication retry retains that key for these operations.

OBS-ACT-002. At that base `packages/workflow-execution/src/{ledger-plan,ledger-events,attempt-identity}.js` records the dispatch triple and validates its continuity on re-entry. The attempt ID changes with generation.

## 6. Claims and assumptions

CLM-ACT-001. Reusing an attempt identifier or generating a fresh random key cannot identify the same command across attempts. Stable addressing depends on an unchanged trusted client-to-principal mapping and service enforcement of same-key replay and different-request conflict.

## 7. Evidence relations

EVD-ACT-001. OBS-ACT-001 and OBS-ACT-002 SUPPORT STATE-ACT-001 and CLM-ACT-001 by inspection at the exact source coordinates above. They do not establish paired installation or actual service effects.

## 8. Decisions

DEC-ACT-001. The broker owns command identity. A dispatched invocation is a reference to a ledger-issued command position. A caller cannot obtain a second position by changing arguments. A positively unbound call outside workflow execution retains per-call identity. An unknown or inconsistent dispatch cannot be treated as unbound.

DEC-ACT-002. Keep one tool, server authorization and the existing managed effect protocol. A dispatch key never replaces a managed effect identity.

## 9. Contracts

### CTR-ACT-001 — Capability and authorization

`workflow_execute` MUST remain the only generic instance write tool. Keep its closed operation-specific arguments, structural diagnostics, selector, approved registry requirements, service target, `workflow.execute` scope, bearer identity, POST paths, body allowlists and response/error mapping. Never forward caller-supplied identity, key, sequence, authorization, visit or receipt authority. Validate before writes. Preserve separate authoring, read and assistance capabilities. No fallback alias, physical delete, model-selected endpoint or privilege expansion.

* `create_instance` takes domain and published definition version IDs, initial context, metadata and the existing optional external reference, URL and execution class. Preserve omission and business default. Only the service resolves the initial assignee and enforces class admission.
* `transition` takes the exact workflow and transition definition IDs, expected state version and optional submission. Preserve the optional managed context rules below. Require fresh detail for the current source and exact edge. Executability hints are advisory and never forwarded. The service alone checks actual assignee, edge, payload, source and CAS. A Domain Owner cannot submit as a different assignee.
* `cancel_instance` and `archive_instance` take only instance ID and reason. Preserve server-side owner/coordinator authorization. Cancel an active instance and verify by readback before archival. Terminal or cancelled instances can be archived directly. Already archived requires no operation. A transition never substitutes for cancellation.

### CTR-ACT-002 — Trusted routing

Resolve the actual Router turn, agent and execution provenance outside model input. Preserve the guarded managed create path, declared slot, registry descriptor, source and target proofs, fresh CAS and original service effect lookup. Preserve the exact managed review admission, same-caller read, declared read-only relation and effect operations, prior-success proof and assistance routes. Missing or contradictory authority fails closed. Only a verified managed intake for the same instance may forward an optional full resulting context object into a declared prerequisite gate. Omission preserves the old request, explicit null and non-object values fail. Never synthesize context. The service validates bindings and producer atomically. No new tool, event or ledger for managed effects. Generic key derivation MUST NOT reroute or retry a guarded effect.

### CTR-ACT-003 — Ledger positions

For each new original dispatch the existing execution ledger MUST allocate one command position per generic operation in the durable first plan, before delivery. Allocate positive ordinals in the immutable order create, transition, cancel, archive. Each position binds the source instance, source Visit and dispatch intent, including for creation where the target does not yet exist. Replay and lawful re-entry inherit exactly that allocation. Never increment an ordinal on a retry. A different argument, target, payload or chosen edge cannot mint another position. Multiple independent operations of the same kind require distinct trusted assignments or the existing governed effect mechanism.

Use the live trusted turn and a fresh ledger projection to validate the source attempt, owner binding and coordinates. Unknown, stale, malformed, unsupported, contradictory, incomplete or unallocated dispatched identity MUST stop before sending, with no random fallback. Keep old records readable. No upgrade of unresolved old attempts into newly keyed writes. Do not admit a new command under a changed service client or reassigned principal for an existing allocation. Deployment MUST keep this mapping stable until all such actions are reconciled. Preserve existing source and assignment send restrictions.

### CTR-ACT-004 — Sending and recovery

For generic dispatched writes the trusted transport MUST derive a lowercase SHA-256 key over the compact UTF-8 JSON array of `workflow.execute.v1`, authenticated client ID, lowercase source instance UUID, lowercase source Visit UUID, lowercase dispatch intent UUID and the ledger ordinal as a number. Do not use generation, attempt count, invocation, time, randomness, body, CAS or model input. Resolve the exact operation and service binding before applying a position. Use the same key on the existing internal 401 retry. Unrelated tools and proven non-workflow calls retain their prior behavior.

A matching replay returns the original success or deterministic failure. Preserve the existing declared sanitized errors, same-key different-request conflict, processing response and downstream request ID. Never auto-retry a CAS failure, timeout or unknown result. Do not change keys to evade a rejection. A changed submission after a deterministic rejection in the same position conflicts. A new generation or an Owner resolution alone never authorizes a replacement position. New distinct work requires a new trusted assignment and known disposition of the original. The model-facing guidance MUST distinguish the two cases after a version conflict. Re-read the authoritative detail in both cases. For a dispatched command do not resubmit using a changed version or payload in the same position. Reconcile the old outcome and require a distinct authorized assignment before any replacement. For a proven non-workflow call the existing caller may explicitly resubmit with the fresh version after checking the current edge and eligibility. Never tell a caller to create a new assignment to escape a refusal. Preserve successful responses verbatim including resulting revision. No extra submission or audit store. A command receipt alone establishes neither external completion nor acceptance.

## 10. Acceptance

| ID | Contracts | Method | Environment | Required evidence | Expected result | Failure condition |
|---|---|---|---|---|---|---|
| ACC-ACT-001 | CTR-ACT-001, CTR-ACT-002 | Existing capability, managed routing, error and identity regression tests | Isolated broker | Wire method, paths, body, scopes, decisions | Unchanged DTO and gates, no new tools | Any bypass, widening or fallback |
| ACC-ACT-002 | CTR-ACT-003 | Replay real plans, restart, re-enter, change source, attempt or ordinal, supply fabricated fields | Execution ledger and production composition tests | Plan and trusted position results | Stable across generations, distinct across Visits and operations, invalid sources send nothing | Missing slot accepted, forged sequence or random fallback |
| ACC-ACT-003 | CTR-ACT-003, CTR-ACT-004 | Overlap two deliveries, drop first reply, change body, refresh authentication and retry each operation explicitly | Real broker and receipt-enforcing test peer | Keys, send counts, outcomes and effect counts | One accepted effect per position, conflicts preserved, legacy non-workflow behavior isolated | Duplicate effect, silent payload substitution, new key on uncertainty or hidden retries |
| ACC-ACT-004 | CTR-ACT-001, CTR-ACT-004 | Reject the first write deterministically, replay identical arguments, then change CAS and payload in a later generation and inspect the tool guidance | Broker with service receipt semantics | Original denial, replayed denial, changed-request conflict and exact key comparisons | First denial is retained, no replacement key or effect, only an unbound caller may explicitly resubmit at a new version | Unconditional resubmission advice, hidden retry, different dispatched key or accepted changed request |

## 11. Alternatives and disposition

Per-call random keys lose the receipt on an explicit retry. Body-derived keys permit a second command after input drift. Attempt-based keys split on redispatch. None is admissible as the dispatched identity.

## 12. Migration, compatibility, and rollback

Activation requires acceptance on the implementation base. Keep the boolean public manifest flag and derive privately. Do not convert old unknown outcomes. Preserve prior canary, grant, independent review and installation gates. Before rollout or rollback, drain writes and reconcile affected in-flight positions. Never replay a keyed Visit through an older random-key writer. If this cannot be proved, stop the affected writes and retain original receipts for reconciliation. No mixed writers, bulk replay, ledger rewrite, service change or automatic rollout.

## 13. Open questions

None for this bounded command protocol.
