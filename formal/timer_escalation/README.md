# HR Escalation Fence: Stage 1.5 Lean 4 proof slice

This directory contains the Stage 1.5 formal fence required by
`docs/specs/AGENT_CORE_TIMER_ESCALATION_V1.md` Section 4 for contracts
`CTR-WTE-001` through `CTR-WTE-006`. It is a bounded finite-state model of the
Core-side acceptance, recovery, readback, fast-feedback, polling and
notification boundaries. No JavaScript or TypeScript runtime code is modified.

## Reproduce

Lean **4.19.0** (stdlib only, no Lake/network) and Python 3 are sufficient.
From the repository root (the script also works by absolute path from any
directory):

```sh
python3 formal/timer_escalation/verify.py \
  --lean /path/to/lean-4.19.0/bin/lean \
  --out /tmp/wte-core-formal-out
```

`--out` must be new or empty; existing evidence is never overwritten. The
script rejects forbidden proof-escape/source-declaration tokens after stripping
comments and strings, compiles `HrEscalationFence.lean` with
`-DwarningAsError=true`, generates a module-owned declaration audit in the
output directory, verifies that only Lean's three standard logical axioms are
transitively used, runs three model-rejection negative controls and emits
`verification.json` with commands, exit codes, input hashes and audit results.
Ambient `LEAN_SRC_PATH` and `LEAN_SYSROOT` are cleared and `LEAN_PATH` points
only to the fresh build directory.

## Model and contract coverage

`HrEscalationFence.lean` is in namespace `DshAgentCore.HrEscalationFence` and
contains 57 theorems (exact names are pinned in `model-manifest.json` and
audited declaration-by-declaration):

| Contract | Model focus | Primary theorems |
| --- | --- | --- |
| `CTR-WTE-001` | `POST` only, token/scope/Svc-principal/clientId auth, closed `HR_ESCALATION` phase and fields, no extra query, exact canonical requestId, positive generation; rejected requests never touch store/spawn state. | `accepted_request_passes_closed_payload_fence`, `method_rejection_405_zero_persistence`, `authentication_failure_401_403_zero_persistence`, `forbidden_403_zero_persistence`, `malformed_payload_rejection_400_zero_persistence` |
| `CTR-WTE-002` | Durable append before `200`; same-key/same-payload replay reuses the record without a new task; same-key/different-payload `409` without overwrite; storage failure `503` without ACK; task spawns unique; restart recovery resumes pending records once and never re-dispatches dispatched/completed records. | `accepted_request_has_durable_record`, `reachable_ok_response_has_stored_record`, `non_acceptance_zero_persistence`, `same_key_same_payload_reuses_without_duplicate_task`, `same_key_different_payload_conflict_no_overwrite`, `storage_failure_returns_503_without_ack`, `task_spawn_at_most_once`, `dispatched_or_completed_never_resumed`, `restart_recovery_resumes_pending_once` |
| `CTR-WTE-003` | Deterministic idempotency key binding instance/visit/target/error; bounded retries; immediate stop on Svc `409`; stopped states have no further attempt. | `idempotency_key_deterministic`, `idempotency_key_binds_fields`, `idempotency_key_injective`, `feedback_attempts_bounded`, `conflict_stops_immediately`, `feedback_step_preserves_key`, `feedback_at_limit_stops`, `conflict_after_retry_terminates` |
| `CTR-WTE-004` | Recovered/terminal instance or `readbackGeneration > wakeGeneration` readback enters read-only `stopNoop` with zero Broker/Svc writes and no outgoing action; fresh active readback can proceed. | `stale_readback_zero_side_effects`, `terminal_readback_stops_noop`, `newer_generation_readback_stops_noop`, `stopNoop_no_step`, `fresh_active_readback_can_execute` |
| `CTR-WTE-005` | HR scheduler registration cannot include `hrFullScanPoll`. | `hr_full_scan_poll_never_registered`, `registryInv_reachable` |
| `CTR-WTE-006` | `feishu.reply` delivery updates only notification state; it never changes or overrides Svc authoritative state or records resolution. | `feishu_delivery_preserves_svc_authority`, `feishu_delivered_not_resolution`, `feishu_delivery_never_overrides_readback`, `svc_readback_sets_authority` |

## Audit, negative controls and limits

`verify.py` writes and runs an audit against every safe compiled declaration
owned by the `HrEscalationFence` module, including generated/private names.
Only `propext`, `Quot.sound` and `Classical.choice` are permitted; source-owned
axioms, `sorry`/`admit`, `native_decide`, user `unsafe`/`partial`, `run_tac`,
`run_elab`, `implemented_by` and skipped kernel checking are rejected.
Compiler-generated unsafe/partial helpers are inventoried separately and are
never proof evidence.

Three Lean negative controls mutate the model in the output directory and must
fail compilation with proof errors: accepting an ACK without storing the
durable record, entering `STOP_NOOP` while writing to Broker, and marking a
case resolved on Feishu delivery.

This slice proves properties of a finite transition model and source/audit
discipline. It does not prove JavaScript semantic refinement, real filesystem
`fsync`/atomic-rename behavior, loopback HTTP, PG storage, OS crash behavior,
Broker/Svc/Feishu transports, wall-clock SLA or Phase 1-3 production rollout.
