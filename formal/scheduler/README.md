# Scheduler admission ordering: bounded proof slice

## Mandate, route and stop boundary

This slice qualifies Core PR715 at parent `85d754c4184e5d1de362a5110ac646665e203e1b`; product code is unchanged. On 2026-12-01 the Owner asked to continue repairing formal-proof gaps and root delegated this slice. The isolated branch is `codex/workflow-core-admission-proof-20261201`; writes are confined to `formal/scheduler/`. There is no production mutation, real dispatch, service restart, deployment or push.

Route: **REUSE / BRIEF / DURABLE / IMPLEMENTATION**, authority accepted in the parent. Applicable authorities are `SCHEDULER_TIMEOUT_OUTCOME_V3` C-021, C-022, C-026, C-027, C-033, C-037 and `SCHEDULER_SELF_HEALING_FROM_FEISHU_V1` C-SH-001..002. The Architecture retains occurrence ownership in Scheduler. AGENTS, local governance and spec-governance PREFLIGHT were read. No contract, eligibility policy, priority API, second ledger or central governance rule changes.

Current gap: the repair had tests and a conditional argument but no compiled derivation of rank decrease from append. Done when: Lean 4.19.0 compilation, all-safe-declaration axiom audit, actual source conformance/binding and negative controls pass, and an independent reviewer receives the fixed content and receipt. Expansion trigger: a needed change to product semantics, authority or production; stop this slice rather than introduce it. Merge remains subject to the owning PR review; operation is outside scope.

## Reproduce

Python standard library, Node.js 22 or newer and Lean **4.19.0** with bundled standard library are sufficient. No Lake download, npm install or network is needed. From the repository root (the script also works by absolute path from another directory):

```sh
python3 formal/scheduler/verify.py \
  --lean /path/to/lean-4.19.0/bin/lean \
  --node /path/to/node \
  --out /tmp/scheduler-admission-proof-result
```

`--out` must be new or empty. The command compiles, audits every safe compiled slice declaration, checks source pins and executable-token wiring, compares the actual JavaScript helper with Lean-generated vectors, runs extracted production methods with isolated seams, and rejects negative mutations. It emits `verification.json`, exact commands/exit codes, source/log hashes, audit/conformance results and the newcomer prefix. Any failed gate exits nonzero.

Ambient `LEAN_SRC_PATH` and `LEAN_SYSROOT` are cleared; `LEAN_PATH` points only to the fresh build directory. Bound input hashes are rechecked at the end, including this README and the slice toolchain pin. Earlier nonempty result directories are never overwritten.

## The proved model

`History.snoc` is a chronological occurrence append. Natural-number identities are unique stable definition ordinals during an epoch. The model's latest key is zero for never-admitted jobs and otherwise the latest matching array index plus one. The helper's keys are `-1` and the index; the shared shift preserves the lexicographic comparator.

| Theorem(s) | Result derived from definitions |
| --- | --- |
| `scan_is_latest`, `length_is_array_length`, `never_admitted_iff_zero` | Chronological overwrite scanning equals the recursive latest key; zero means no matching admission. Duplicates and unrelated historical identities are allowed. |
| `signed_comparator_equivalent` | `index+1 / 0` ordering equals the helper's signed `index / -1` ordering, with definition-order ties. |
| `admitted_moves_behind`, `ahead_after_append` | A competitor's append moves it behind the waiting target. A job is ahead afterwards iff it is not that competitor and was ahead before; no new competitor becomes ahead. |
| `batch_remaining_order_unchanged` | Appending processed jobs leaves every pair of unprocessed jobs in the same relative order. This covers one pre-sorted snapshot per pass. |
| `oldest_correct` | The implemented pure selector returns a member no later than every candidate; minimum selection is proved. |
| `rank_strictly_decreases` | Appending an ahead competitor strictly decreases waiting rank, derived from append semantics and membership. |
| `zero_rank_selected_target` | If the target remains a candidate, minimum selection at rank zero selects it. |
| `competing_admissions_bounded_by_rank`, `at_most_N_minus_one_competing_admissions` | A valid competing-success trace has length at most initial rank, hence at most `N-1` for a population containing the target. |
| `newcomer_selected_forever`, `newcomer_waiting_rank_one`, `newcomer_replenishes_rank` | A concrete growing population selects a fresh newcomer at every natural-numbered round; rank falls 1→0 on append and returns to 1 when the next newcomer joins. |

`WaitingTrace` carries a fixed population, a target still in the remaining eligible/admissible candidate set, actual minimum selection and one append for each successful competitor. **Rank decrease is not a trace premise.** The proof derives it from `oldest_correct` and the append lemmas. Refusals and deduplicated attempts are not new admissions; business completion is separate. A durable append committed before a later evidence-write failure still advances age: admission is not identified with a successful function return or Agent turn.

## Running-system premises and limits

| Premise | Evidence and limit |
| --- | --- |
| Exclusive automatic scheduler; nonoverlapping passes | Both entrypoints check the engine lease and tick serializes passes. OS lease correctness and arbitrary external writers are not proved here. |
| Preserved append order and fresh state between passes | C-022/C-026 require retained history and atomic append. Binding checks tick load before selection and reserve append before publication. Filesystem durability is outside the proof. |
| Unique identities, fixed population and fixed definition tie order during the epoch | The model uses stable ordinals. For eventual stability at T, apply the bound only to the suffix starting at T, using its then-current history. No bound is claimed for the churn prefix. Arbitrary reordering of never-admitted definitions invalidates current-rank descent. |
| Target continuously eligible and admissible through locked reserve | Disabled, revised, not-due, fenced, nonterminal, unrunnable or rejected targets are outside that waiting interval. If the target's attempt fails, later admissions cannot be counted as passing an admissible target under this theorem. |
| Polls and necessary reads, locks, commits and dependency operations continue to complete | Pure history has no sleep, crash, filesystem or network duration. A count bound cannot produce future polls or successful operations. |
| Positive capacity eventually reaches the automatic selector | Permanent saturation, never-finishing work or other front doors consuming all capacity are not fixed by ordering. Manual/other admission front doors are outside this two-entrypoint slice. |

Restoring the same history and definition order reconstructs the same age; restart does not inherently reset it. This does not prove progress under arbitrary failures, sleep, history replacement or continuous mutation. No wall-clock SLA, cron coverage, timeout resolution, business completion or unrestricted distributed fairness is proved.

## Implementation binding and observations

`binding.json` pins four real source files: helper, Scheduler, occurrence reservation and occurrence-engine attachment. `binding.py` checks executable tokens for the scan/comparator, tick/startup selection, tick freshness, capacity-before-reserve, dedup-before-dispatch and append inside mutation before publication. Comments cannot provide anchors. Source hashes require requalification on drift; **hash equality is not semantic refinement**.

`Conformance.lean` emits all 1,279 histories of length 0..4 for 0..4 current jobs and one unrelated historical identity. The real imported JavaScript helper is compared 2,558 times with different identity labels, including names whose alphabetical order differs from definition order. Checks cover actual helper order, first selection, ranks and frozen input preservation. A separate companion index scan checks Lean key vectors; the helper exposes order only, and its internal scan is source-bound separately. Timestamps deliberately tie or go backwards.

The exact extracted tick/startup/reservation method bodies run with controlled in-memory dependency seams. Each entrypoint admits seven distinct jobs before a front job repeats with two slots; reservation replay/refusal leaves history length unchanged. No real lease, file store, Router or Agent is exercised. These observations do not prove those dependency implementations.

The actual helper also executes 128 steps of the newcomer construction. This is a finite observed prefix; the forall-natural-number statement is the Lean theorem. The distinction is retained in the receipt.

Negative controls: five executable helper mutations (recent-first, reversed ties, never-run-last, first-occurrence-wins, wall-clock keys); seven structural mutations (both disconnected entrypoints, missing refresh, candidate reversal, prepend, disconnected reserve and comment spoofing); two invalid Lean changes (constant admission age and the false `N-2` bound). Structural negatives disable pins so a hash mismatch is not their detector. Lean negatives must fail a proof, not merely an import or missing-file check.

This is a mathematical proof slice plus bounded executable conformance and source qualification. It is not a verified JavaScript interpreter/compiler refinement or a proof of the entire scheduler and all product requirements.

## Axioms and saved evidence

`Audit.lean` enumerates declarations by compiled module ownership, including generated/private names outside the public namespace. Every safe declaration's transitive axioms are printed and checked against only Lean's standard `propext`, `Quot.sound` and `Classical.choice`. Source-owned axioms, proof holes, `native_decide`, user unsafe/partial declarations and skipped kernel checking are rejected. Compiler-generated unsafe/partial implementation helpers are listed separately and never used as proof evidence. The exclusion branch explicitly rejects a theorem. A hand-picked theorem list does not replace module-wide coverage.

`evidence/` carries the complete-result receipt and selected audit/conformance/negative logs. Full outputs are at the receipt paths and reproducible through the CLI. The receipt binds exact content hashes; its observed Git HEAD is the pre-commit parent, not a claim that the parent contained these new files. Review uses the final committed content set.

### Source requalification at ec4ff1733

The parent of 9499f390e matches the previous occurrence.js pin. The only
change in that file handles an absent delivery mode in deliverOccurrence.
The reservation import and method attachment are unchanged. Re-extracting
the helper, tick, startup and reservation slices from both revisions gives
identical results. The updated binding is limited to admission ordering.
Delivery behavior remains outside this proof and has a separate
deliver-occurrence-null-safe regression. The earlier evidence directory
records the original run. Re-run the command above for this revision.
