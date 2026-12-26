# Owner Follow-Up Disposition & Gate Formal Model (`formal/owner_followup`)

Pinned Lean 4.19.0 model and compiled-environment axiom audit for `OWNER_FOLLOWUP` (`CTR-OF-007`, `CTR-OF-008`) bound to `packages/production-runtime/src/workflow/owner-assistance-followup-disposition.js`.

## Proved Safety Properties (`DispositionGate.lean`)

1. **Cohort Isolation (`MANAGED` / `LEGACY` / `UNKNOWN`)**: `LEGACY` and `UNKNOWN` never pass managed `classify`, managed `custody`, or `escalate_to_human` (zero birth backfill).
2. **Bounded `MANAGED` Auto-Escalation**: `evaluateAutoEscalate` succeeds only when all 11 preconditions hold (`MANAGED`, `OWNER_PENDING`, access, no gap, before deadline, routed, `PERSONAL_DECISION`, non-forbidden trigger, valid disposition ref, valid question draft, active designated recipient).
3. **Forbidden Triggers Never Escalate**: Timer, unclaimed work, model limit or lost history alone never authorize personal-decision escalation.
4. **Universal Replay & Retest Safety Gates**: Any replay blocker (`evicted`, `missing`, `effectUnknown`, `unreconciled`, `effectExists`) or unverified `CTR-OF-008` retest blocks `pre_resolve` across all cohorts.
5. **Managed Technical Custody Gate**: `MANAGED` `pre_resolve` requires `TECHNICAL` classification, valid disposition reference, `ACCEPTED` custody, no replay blockers and verified retest; `WAITING` custody always blocks.
6. **Human Readback Stage Separation & Zero Generic Governance**: Write ACK alone never proves `HUMAN_REQUIRED`, delivery, answer, resolution or completion; no gate path creates a new generic governance system.

## Write-time admission and return path (`DecisionAdmission.lean`)

`prepare_exact` proves both directions for a restricted Owner write. The
existing gate must pass, no earlier write or exclusive route can be pending,
and a new service lookup for this write must match workflow, visit, case,
Owner, request command, state version and the proposed revision and draft
digest. A service evidence locator is necessary. Only Svc can verify its
independent source and create the question. `observe` tracks request status
separately. An unknown result or acknowledgement alone requires a read. If
the submission is withheld or refused, a verified existing responsibility is
retained, including prior operation, missing facts, deadline and next check.
A missing or mismatched responsibility cannot stand in for a handoff.

Equality tokens assume faithful decoding of authenticated reads. A snapshot
is built from current detail and routing together. A responsibility is only
supplied after authority and handoff validation. These are model assumptions
to check separately against the runner and Svc. The proofs do not establish
HTTP behavior, future handoff progress, delivery, signature or completion.

## Final write boundary (CTR-OF-006)

A valid proposal alone does not start a command. The single-use permission in
`DecisionAdmission.lean` checks the case deadline and original round end
after persisting intent and again after the last authority lookup. Both
samples must be strictly before both limits. Cancellation closes unused
permission even when the host later becomes ready. Once the writer starts,
an uncertain result can only lead to reconciliation by the original key.
These statements assume the checks bracket the actual invocation and do not
prove that the runtime takes the samples at those points.

## Executable comparison

The verifier requires Node.js 26 (the existing formal CI version). It runs a
14-row comparison of Lean decisions against the actual restricted round and
its temporary durable acceptance store. The synthetic host supplies independent
detail, routing and inbox responses, including routing changes between reads,
a refusal and a response received without a matching service read. In
`decisions.json`, each `owner_decision_rows` value records four bits in
order. The bits represent escalation submitted, human request verified, write still uncertain,
and matching Owner reconciliation located. This finite comparison covers the
listed scenarios. End-to-end delivery requires separate acceptance.

## Verification

```bash
python3 formal/owner_followup/verify.py --lean lean --out /tmp/core-owner-followup-evidence
python3 formal/owner_followup/compare_decisions.py --lean lean --out /tmp/core-owner-followup-evidence
```
