---
spec_id: AGENT_CORE_WORKFLOW_EXECUTION_ESCALATION_RECEIPT_V1
status: accepted
accepted_by: Root under the repository owner's delegated read-only recovery authority
accepted_date: 2026-12-28
accepted_at: "2026-12-28T08:52:44Z"
accepted_reviewed_head: 92e33c0cfb0ff4c28c8dd23d6ccefe5794f7c8be
accepted_proposal_spec_sha256: 5e80bb89301aef3f95b01e3e931c70f78819ac02aa7fb59891eb816549b2486a
independent_review_result: ACCEPT
independent_review_blockers: NONE
acceptance_delta_class: lifecycle_provenance_only
semantic_delta_from_reviewed_head: none
acceptance_authority_basis: >-
  Delegated engineering scope for cross-restart execution recovery.
  Original authority is limited to an existing caller's exact self-read.
  The service checks both commands internally. Only the current Owner's
  separate detail can supply protected fields. No new grants or production
  action. A non-author reviewed the corrected twelve-field contract.
  The earlier thirteen-field proposal was rejected. The acceptance
  transaction is effective only on main after independent final review.
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
production_apply_authority: none
authority_action: NEW
repository: mayf3/dsh-agent-core
authoring_base: a5529058c43c1142e7a3013410090d43fd1537c2
scope: [native-execution-escalation-receipt-consumption]
governed_by:
  - AGENT_CORE_PRODUCT_ARCHITECTURE_V1
  - AGENT_CORE_WORKFLOW_EXECUTION_CONTROL_V5
  - AGENT_CORE_WORKFLOW_PRE_ADMISSION_RECOVERY_V2
  - AGENT_CORE_EXACT_PRINCIPAL_AGENT_RESOLUTION_V2
  - AGENT_CORE_WORKFLOW_OWNER_OBLIGATION_WORKFLOWS_V2
  - AGENT_CORE_WORKFLOW_OWNER_FOLLOWUP_V1
external_authorities:
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_EXECUTION_CONTROL_V3
    revision: a143f3ad6579faeac088062db326adee6ba0f2bb
    relation: interoperates_with
  - repository: mayf3/svc-workflow
    authority_id: SVC_WORKFLOW_OWNER_FOLLOWUP_V1
    revision: a143f3ad6579faeac088062db326adee6ba0f2bb
    relation: constrained_by
supersedes: []
superseded_by: null
owners: [mayf3]
---

# Recover an exact execution escalation receipt

## 1. Goal

Recover proof of an already admitted attempt-limit Owner handoff after interruption, without issuing another escalation, wake or business attempt.

## 2. Scope and non-goals

One internal native Broker read and its consumption by the existing ordinary reconciler. No new Agent tool, state, grant, workload, delegated route, event-only discovery, timer escalation, refusal path, resume permit or change in generation accounting.

## 3. Authority and dependencies

Product Architecture V1 and Decisions D-008/D-009 retain caller, session and scheduling boundaries. Execution Control V5 `CTR-WEC1-005` owns the original command, wake and confirmation. Pre-Admission Recovery V2 `CTR-EKRWAE-002` stays read-only. Svc Owner Followup V1 `CTR-OF-001` restricts the inner command and cohort to current-Owner detail. Core Owner Followup V1 `CTR-OF-006` keeps its existing scope. Owner obligations and Principal resolution remain independently authoritative. This NEW / BRIEF / CONTROLLED proposal requires independent review, authorized acceptance and merge into main before the Contracts can authorize implementation in that base. The matching Svc read requires separate acceptance of `SVC_WORKFLOW_EXECUTION_ESCALATION_RECEIPT_V1`. Bind both accepted revisions and verify wire compatibility before paired implementation. No deployment authority.

## 4. Current State

`STATE-CWER-001` — Source-only at the authoring base on 2026-12-28 at 08:26 UTC, the live handoff continuation is process-local. Basis is `OBS-CWER-001`.

## 5. Observations

`OBS-CWER-001` — At those coordinates, source inspection of `packages/workflow-execution/src/terminal-attempt-operations.js` showed an in-memory transfer map. `packages/broker/src/transport/command-key.js` derives the complete exhaustion command's key from trusted client and activation coordinates.

## 6. Claims and assumptions

`CLM-CWER-001` — SUPPORTED by `EVD-CWER-001`. A missing local confirmation cannot distinguish a lost reply from an unrelated version change. No contrary evidence known. Scope is the inspected path.

## 7. Evidence relations

`EVD-CWER-001` — `OBS-CWER-001` SUPPORTS `CLM-CWER-001` at the same revision, time and environment. The map lifetime and key inputs explain the gap without establishing deployed behavior.

## 8. Decisions

`DEC-CWER-001` — The repository owner selects the caller's exact service receipt to recognize an existing handoff. The service outbox retains delivery responsibility after process loss.

## 9. Contracts

### CTR-CWER-001 — Trusted read

Only the original native poller through Broker MAY perform this lookup. Broker MUST derive the header exactly as the original machine command, lowercase SHA-256 hex of the UTF-8 compact JSON array `["workflow.execution.exhausted.v1",clientId,workflowInstanceId,nodeVisitId,dispatchIntentId,attemptCount]`, in that order. Use the actual bound credential and original canonical coordinates. Never accept a caller-supplied key, client, Principal, URL or target. No raw credentials, payloads or identifying request URLs in diagnostics. Core MUST enforce this wire contract.

`GET /internal/v1/workflow-instances/{workflowInstanceId}/execution-escalation-receipt` carries exactly four query fields once each, `nodeVisitId`, `dispatchIntentId`, `attemptCount`, `lastAttemptId`, and exactly one original `Idempotency-Key` header. No body, caller selector or key in the URL. The reason is fixed to `ATTEMPTS_EXHAUSTED`. IDs are canonical lowercase hyphenated UUIDs except the opaque `lastAttemptId` (`wfeat-` plus 24 lowercase hexadecimal digits) and `idempotencyKey` (64 lowercase hexadecimal digits). Counts are positive safe integers, canonical decimal on input. Versions and sequences are positive safe integers. All numeric result fields are JSON integers. Identity comes from the authenticated direct machine Principal. The caller needs `workflow.execute` and an enabled `GLOBAL_SCHEDULER_READ` binding.

HTTP 200 has exactly one member `evidence`. Its value is null or one closed object with **all** fields below. The first six equal the exact request coordinates and header. The remaining fields come from the committed issuance and its linked request.

```text
idempotencyKey workflowInstanceId nodeVisitId dispatchIntentId attemptCount lastAttemptId
reason assistanceCaseId ownerPrincipalId requestedByPrincipalId
workflowStateVersion eventSequence
```

The original request actor is `requestedByPrincipalId`. Under `SVC_WORKFLOW_OWNER_FOLLOWUP_V1#CTR-OF-001`, this twelve-field projection MUST omit both `requestCommandId` and `decisionCohort` for every caller. Only separately authorized current-Owner case detail can attest them. The issuance Owner is `ownerPrincipalId`. The two numeric coordinates describe the single opening event, with `eventSequence = workflowStateVersion`. No additional, repeated, missing or nullable members. No other response confers evidence. Responses MUST be non-cacheable (`Cache-Control: no-store` on 200).

### CTR-CWER-002 — Discovery and failure

Only the enabled ordinary WEC pass MAY investigate missing confirmation at the effective final generation for an original ended-without-submission, exhausted stale or settlement-read-debt source. It MUST reprove V5 eligibility, original complete attempt identity, trusted delivery baseline, unconsumed handoff, unchanged generation and budget, original assignee, policy and live activation. For read debt require the original settlement evidence and successful authorized still-current read. The case-open version must equal the original dispatch baseline plus one. That version permits a read candidate only. Open cases can disappear from due. The read MUST NOT require the hidden row to reappear or relax pre-command due checks. A settlement readback timer MUST NOT issue, notify or confirm.

Recovery MUST use a finite positive per-pass budget, fair selection and bounded backoff on later ordinary passes. Missing or changed authority, malformed, mismatched or null evidence, unknown effects, unsupported versions, timeouts and denial MUST preserve uncertainty without another POST, new attempt, confirmation or rushed retry. No new debt state. Existing escalation and read responsibilities remain. Discovery never authorizes command replay, direct database access, borrowing another identity or guessing from an inbox, ACK or version.

### CTR-CWER-003 — Confirm an existing admission only

Core MUST verify every returned coordinate including key, reason, count, last attempt and both version numbers. Resolve the original Owner Principal to the exact enabled Agent using existing authority. Require that same binding throughout. Three fresh `workflow_assistance_read.detail` reads as that Owner MUST each attest the same original case, `requestedByPrincipalId`, current Visit and opening version, exact execution-policy payload and no closure, gap or contradictory binding. Only the first authorized Owner detail for that case establishes the nonempty canonical UUID `requestCommandId` and explicit `decisionCohort` (`MANAGED`, `LEGACY` or `UNKNOWN`). Require both fields on all three reads with identical values. Never infer either value. Reject either field on the outer receipt. Check first before reversing the requester to the poller, again after that resolution and a fresh original-assignee Visit check just before Router lookup, and again after admission proof and a fresh Visit check before local confirmation. Reject missing proof or authority change at its boundary. These observations cannot make remote admission and local confirmation atomic.

Cold recovery MUST only inspect Router correlation for the original `inter_agent` wake `wfassist-<assistanceCaseId>` to that target and session. Only affirmative Router admission evidence qualifies. The exact caller correlation and the record for its handle MUST agree on the stable request, handle and turn identity, target, session, generation and pending or settled state. Require the durable native acceptance receipt for that prompt, including a nonempty returned message ID. A reserved handle, a prompt ID allocated before write, an attempted write, or the state label alone proves no admission. Missing, evicted, `never_existed`, reserved-only, ambiguous, unadmitted or contradictory evidence MUST defer. Explicit negative evidence such as `not_admitted`, rejected admission or incompatible outcome, snapshot or settlement fields MUST veto confirmation even with a matching handle and message ID. Cold recovery MUST NEVER send an Owner wake. Svc retains its existing durable delivery role. The original same-process issuer retains all V5 duties. Append `escalation_requested` at most once after proven admission and a fresh same-attempt, same-generation revision check under lock. Existing confirmations survive repeated restart. No read or wake constitutes resolution, resume, submission or business completion.

## 10. Acceptance

### ACC-CWER-001 — Exact reconstruction

- Contracts: `CTR-CWER-001`, `CTR-CWER-002`, `CTR-CWER-003`
- Method: interrupt after Svc commit before reply, before wake and after admission. Restart more than once with the case absent from due. Cover all eligible sources and Svc outbox delivery before and after restart.
- Environment: pinned offline native reconciler, Broker, Router, local service and isolated PostgreSQL with synthetic identities and inert targets.
- Required evidence: redacted ordered reads, credential-bound key comparison, dispatch and Router correlations, cold ledger and service counts bound to tested heads.
- Expected result: one original command, same case, three ordered Owner checks per successful recovery, one proven Owner admission, one durable confirmation and zero new business attempts or cold sends.
- Failure condition: missed stable eligible confirmation under recurring healthy passes, duplicate effect, changed identity or premature confirmation.

### ACC-CWER-002 — Counterexamples

- Contracts: `CTR-CWER-001`, `CTR-CWER-002`, `CTR-CWER-003`
- Method: independently vary key, actor, body, cohort, target, case, Visit and revision. Inject either Owner-only field on the outer receipt and omit or change either field on each subsequent detail. Revoke Owner during lookup and after admission. Exercise null, old service, malformed reply, unknown and absent correlation, reservation without acceptance, explicit non-admission, conflicting snapshots under one handle, under-cap, paused, delegated and readback-only paths. Include a failing sibling.
- Environment: isolated production entry points with controlled replies, clock and durable state.
- Required evidence: exact heads, fault order, bounded selection and delays, effect counts and WAL comparisons.
- Expected result: no recovery beyond a failed boundary. Retained uncertainty cannot authorize redelivery. A continuously eligible healthy sibling receives its turn.
- Failure condition: any bypass, second POST, cold send, misattributed admission, starvation under stable finite load, erased duty or business credit.

## 11. Alternatives and disposition

`ALT-CWER-001` — A list or version omits original command identity. Replaying a missing command may create a new case. An absent Router key may reflect eviction.

## 12. Migration, compatibility, and rollback

No WAL rewrite or legacy inference. Old or partial evidence remains unverified. Removing this read restores prior discovery limits. Retain existing confirmations, outbox ownership and unresolved responsibilities without replay.

## 13. Open questions

No unresolved normative choices. Accepted on the reviewed scope above. Implementation requires both accepted main revisions.
