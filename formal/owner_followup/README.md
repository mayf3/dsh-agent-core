# Owner Follow-Up Disposition & Gate Formal Model (`formal/owner_followup`)

Pinned Lean 4.19.0 model and compiled-environment axiom audit for `OWNER_FOLLOWUP` (`CTR-OF-007`, `CTR-OF-008`) bound to `packages/production-runtime/src/workflow/owner-assistance-followup-disposition.js`.

## Proved Safety Properties (`DispositionGate.lean`)

1. **Cohort Isolation (`MANAGED` / `LEGACY` / `UNKNOWN`)**: `LEGACY` and `UNKNOWN` never pass managed `classify`, managed `custody`, or `escalate_to_human` (zero birth backfill).
2. **Bounded `MANAGED` Auto-Escalation**: `evaluateAutoEscalate` succeeds only when all 11 preconditions hold (`MANAGED`, `OWNER_PENDING`, access, no gap, before deadline, routed, `PERSONAL_DECISION`, non-forbidden trigger, valid disposition ref, valid question draft, active designated recipient).
3. **Forbidden Triggers Never Escalate**: Timer, unclaimed work, model limit or lost history alone never authorize personal-decision escalation.
4. **Universal Replay & Retest Safety Gates**: Any replay blocker (`evicted`, `missing`, `effectUnknown`, `unreconciled`, `effectExists`) or unverified `CTR-OF-008` retest blocks `pre_resolve` across all cohorts.
5. **Managed Technical Custody Gate**: `MANAGED` `pre_resolve` requires `TECHNICAL` classification, valid disposition reference, `ACCEPTED` custody, no replay blockers and verified retest; `WAITING` custody always blocks.
6. **Human Readback Stage Separation & Zero Generic Governance**: Write ACK alone never proves `HUMAN_REQUIRED`, delivery, answer, resolution or completion; no gate path creates a new generic governance system.

## Verification

```bash
python3 formal/owner_followup/verify.py --lean lean --out /tmp/core-owner-followup-evidence
```
